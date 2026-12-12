import { gcm } from '@noble/ciphers/aes.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { concat, toHex, utf8 } from '../bytes';
import { insecureSeededRng } from '../ports';
import { buildContainer, CHUNK_SIZE, decryptBody, encryptBody, parseContainer } from './format';

const rng = insecureSeededRng('export-format');
const key = rng.bytes(32);
const nonce8 = rng.bytes(8);
const HASH = sha256(utf8('header json'));
const TAG = 16;
const FULL = CHUNK_SIZE + TAG;

const plain = (n: number): Uint8Array => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
};
const sealChunk = (p: Uint8Array, index: number, last: boolean, k = key, hash = HASH): Uint8Array => {
  const nonce = new Uint8Array(12);
  nonce.set(nonce8);
  new DataView(nonce.buffer).setUint32(8, index);
  return gcm(k, nonce, concat(utf8('fathom-export-v1'), hash, Uint8Array.of(last ? 1 : 0))).encrypt(p);
};
const same = (a: Uint8Array | null, b: Uint8Array): boolean => a !== null && a.length === b.length && a.every((x, i) => x === b[i]);

describe('chunked body (spec 05 §9 Container)', () => {
  it('an empty body is one empty chunk: a lone tag, sealed as the last chunk', () => {
    const enc = encryptBody(new Uint8Array(0), key, nonce8, HASH);
    expect(enc.length).toBe(TAG);
    expect(same(enc, sealChunk(new Uint8Array(0), 0, true))).toBe(true);
    expect(decryptBody(enc, key, nonce8, HASH)?.length).toBe(0);
  });

  it('zero bytes of ciphertext are never a valid body', () => {
    expect(decryptBody(new Uint8Array(0), key, nonce8, HASH)).toBeNull();
    expect(decryptBody(new Uint8Array(TAG - 1), key, nonce8, HASH)).toBeNull();
  });

  const sizes: [string, number, number][] = [
    ['1 byte', 1, 1],
    ['1 MiB - 1', CHUNK_SIZE - 1, 1],
    ['exactly 1 MiB', CHUNK_SIZE, 1],
    ['1 MiB + 1', CHUNK_SIZE + 1, 2],
    ['exactly 2 MiB', 2 * CHUNK_SIZE, 2],
    ['2 MiB + 1', 2 * CHUNK_SIZE + 1, 3],
  ];
  for (const [name, n, chunks] of sizes) {
    it(`round-trips ${name} in ${chunks} chunk(s)`, () => {
      const p = plain(n);
      const enc = encryptBody(p, key, nonce8, HASH);
      expect(enc.length).toBe(n + chunks * TAG);
      expect(same(decryptBody(enc, key, nonce8, HASH), p)).toBe(true);
    });
  }

  it('a flipped byte in any chunk, including a tag, fails', () => {
    const enc = encryptBody(plain(2 * CHUNK_SIZE + 5), key, nonce8, HASH);
    for (const at of [0, 100, FULL - 1, FULL, FULL + 7, 2 * FULL - 1, 2 * FULL, enc.length - 1]) {
      const bad = enc.slice();
      bad[at] = bad[at]! ^ 1;
      expect(decryptBody(bad, key, nonce8, HASH), `byte ${at}`).toBeNull();
    }
  });

  it('dropping the last chunk fails, because the new final chunk was sealed as not-last', () => {
    expect(decryptBody(encryptBody(plain(2 * CHUNK_SIZE + 5), key, nonce8, HASH).subarray(0, 2 * FULL), key, nonce8, HASH)).toBeNull();
    expect(decryptBody(encryptBody(plain(CHUNK_SIZE + 5), key, nonce8, HASH).subarray(0, FULL), key, nonce8, HASH)).toBeNull();
    expect(decryptBody(encryptBody(plain(CHUNK_SIZE), key, nonce8, HASH).subarray(0, FULL - 1), key, nonce8, HASH)).toBeNull();
  });

  it('an extra chunk fails: the old last chunk was sealed as last', () => {
    const two = encryptBody(plain(CHUNK_SIZE + 5), key, nonce8, HASH);
    const three = encryptBody(plain(2 * CHUNK_SIZE + 5), key, nonce8, HASH);
    expect(decryptBody(concat(two, three.subarray(2 * FULL)), key, nonce8, HASH)).toBeNull();
    expect(decryptBody(concat(two, two), key, nonce8, HASH)).toBeNull();
  });

  it('a final empty chunk after data is refused, so one plaintext has one encoding', () => {
    const body = concat(sealChunk(plain(CHUNK_SIZE), 0, false), sealChunk(new Uint8Array(0), 1, true));
    expect(decryptBody(body, key, nonce8, HASH)).toBeNull();
  });

  it('the associated data is the prefix, the header hash, then the last flag', () => {
    const p = plain(10);
    expect(same(encryptBody(p, key, nonce8, HASH), sealChunk(p, 0, true))).toBe(true);
  });

  it('a body does not open under another header hash', () => {
    const enc = encryptBody(plain(2 * CHUNK_SIZE + 5), key, nonce8, HASH);
    expect(decryptBody(enc, key, nonce8, sha256(utf8('another header')))).toBeNull();
    expect(decryptBody(enc, key, nonce8, new Uint8Array(32))).toBeNull();
  });

  it('a reordered chunk, the wrong key and the wrong nonce fail', () => {
    const enc = encryptBody(plain(2 * CHUNK_SIZE), key, nonce8, HASH);
    expect(decryptBody(concat(enc.subarray(FULL), enc.subarray(0, FULL)), key, nonce8, HASH)).toBeNull();
    expect(decryptBody(enc, rng.bytes(32), nonce8, HASH)).toBeNull();
    expect(decryptBody(enc, key, rng.bytes(8), HASH)).toBeNull();
  });
});

const concatHeader = (json: Uint8Array): Uint8Array => {
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length);
  return concat(utf8('FATHOM1\n'), len, json);
};

describe('container header (spec 05 §9 file layout)', () => {
  const from = 'ab'.repeat(32);
  const header = { from, nonce: toHex(nonce8), keys: [{ p: 'cd'.repeat(32), k: 'wrapped' }] };

  it('lays out magic, a big-endian header length, the header JSON, then the body', () => {
    const body = Uint8Array.of(1, 2, 3);
    const file = buildContainer(header, body);
    expect(new TextDecoder().decode(file.subarray(0, 8))).toBe('FATHOM1\n');
    const json = utf8(JSON.stringify({ v: 1, ...header }));
    expect(new DataView(file.buffer).getUint32(8)).toBe(json.length);
    expect(same(file.subarray(12, 12 + json.length), json)).toBe(true);
    const parsed = parseContainer(file)!;
    expect(parsed.header).toEqual(header);
    expect(same(parsed.headerHash, sha256(json))).toBe(true);
    expect(same(file.subarray(parsed.bodyStart), body)).toBe(true);
  });

  it('rejects a bad magic, a short file, an oversized length, bad JSON, a wrong version and bad fields', () => {
    const good = buildContainer(header, new Uint8Array(0));
    const patched = (f: (b: Uint8Array) => void) => {
      const b = good.slice();
      f(b);
      return b;
    };
    expect(parseContainer(patched((b) => (b[0] = 0x58)))).toBeNull();
    expect(parseContainer(good.subarray(0, 11))).toBeNull();
    expect(parseContainer(patched((b) => new DataView(b.buffer).setUint32(8, 0xffffffff)))).toBeNull();
    expect(parseContainer(patched((b) => new DataView(b.buffer).setUint32(8, b.length)))).toBeNull();
    expect(parseContainer(patched((b) => (b[12] = 0x5b)))).toBeNull();
    const raw = (obj: unknown) => {
      const json = utf8(JSON.stringify(obj));
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, json.length);
      return concat(utf8('FATHOM1\n'), len, json);
    };
    expect(parseContainer(raw({ v: 2, ...header }))).toBeNull();
    expect(parseContainer(raw({ v: 1, ...header, nonce: 'abc' }))).toBeNull();
    expect(parseContainer(raw({ v: 1, ...header, from: 'XY' }))).toBeNull();
    expect(parseContainer(raw({ v: 1, ...header, keys: [{ p: 'nope', k: 'x' }] }))).toBeNull();
    expect(parseContainer(raw({ v: 1, ...header, keys: 'x' }))).toBeNull();
    expect(parseContainer(raw({ v: 1, ...header }))).not.toBeNull();
  });

  it('decodes the header as fatal UTF-8: a stray 0xFF in an ignored field refuses the file', () => {
    const json = JSON.stringify({ v: 1, ...header, x: 'QQ' });
    const bytes = utf8(json);
    const at = json.indexOf('QQ');
    expect(parseContainer(concatHeader(bytes))).not.toBeNull();
    bytes[at] = 0xff;
    expect(parseContainer(concatHeader(bytes))).toBeNull();
  });
});
