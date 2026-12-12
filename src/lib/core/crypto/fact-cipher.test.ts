import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { concat, fromBase64, fromUtf8, toBase64, utf8 } from '../bytes';
import { epochId, tierKey } from '../keys/vault';
import { insecureSeededRng } from '../ports';
import {
  decryptFactContent,
  decryptWithFactKey,
  deriveFactKey,
  encryptFactContent,
  type FactCipherContext,
  FactDecryptError,
  FactFormatError,
  readFactHeader,
} from './fact-cipher';

const ROOT = '11'.repeat(32);
const TIER = '22'.repeat(16);
const EPOCH = epochId(1, ROOT);
const DEVICE = '33'.repeat(32);
const CTX: FactCipherContext = { kind: 4460, tierId: TIER, epochId: EPOCH, devicePubkey: DEVICE };
const KEY = tierKey(ROOT, EPOCH, TIER);
const PLAIN = '{"v":1,"l":"1","type":"entry","item":"' + '44'.repeat(16) + '","op":"create","set":{"text":"Built a bridge"}}';

describe('fact cipher', () => {
  it('matches an independent derivation with raw noble calls', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('vector-1'));
    const raw = fromBase64(content);
    expect(raw[0]).toBe(1);
    const L = raw[1]!;
    expect(new TextDecoder().decode(raw.subarray(2, 2 + L))).toBe(EPOCH);
    const salt = raw.subarray(2 + L, 2 + L + 16);
    const nonce = raw.subarray(2 + L + 16, 2 + L + 28);
    const commit = raw.subarray(2 + L + 28, 2 + L + 60);
    const ct = raw.subarray(2 + L + 60);
    const factKey = hkdf(sha256, KEY, salt, utf8('fathom-fact-v1'), 32);
    expect(commit).toEqual(sha256(concat(utf8('fathom-fact-commit-v1'), factKey)));
    expect(ct.length).toBe(utf8(PLAIN).length + 16);
    const aad = utf8(`fathom:v1|4460|${TIER}|${EPOCH}|${DEVICE}`);
    expect(fromUtf8(gcm(factKey, nonce, aad).decrypt(ct))).toBe(PLAIN);
  });

  it('round-trips with the tier key and with the per-fact key alone', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('rt'));
    expect(decryptFactContent(content, KEY, CTX)).toBe(PLAIN);
    const { salt } = readFactHeader(content);
    expect(decryptWithFactKey(content, deriveFactKey(KEY, salt), CTX)).toBe(PLAIN);
  });

  it('a per-fact key opens only its own fact', () => {
    const a = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('a'));
    const b = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('b'));
    const keyA = deriveFactKey(KEY, readFactHeader(a).salt);
    expect(() => decryptWithFactKey(b, keyA, CTX)).toThrow(FactDecryptError);
    expect(() => decryptWithFactKey(b, keyA, CTX)).toThrow(/key commitment/);
  });

  it('fails when any part of the bound context changes', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('ctx'));
    expect(() => decryptFactContent(content, KEY, { ...CTX, kind: 4461 })).toThrow(/authentication failed/);
    expect(() => decryptFactContent(content, KEY, { ...CTX, devicePubkey: '55'.repeat(32) })).toThrow(/authentication failed/);
    const otherTier = '66'.repeat(16);
    expect(() => decryptFactContent(content, tierKey(ROOT, EPOCH, otherTier), { ...CTX, tierId: otherTier })).toThrow(FactDecryptError);
  });

  it('refuses a context epoch that differs from the header', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('ep'));
    expect(() => decryptFactContent(content, KEY, { ...CTX, epochId: epochId(2, ROOT) })).toThrow(FactFormatError);
  });

  it('fails on altered commitment bytes even with the right key', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('commit'));
    const raw = fromBase64(content);
    raw[2 + raw[1]! + 28] = raw[2 + raw[1]! + 28]! ^ 1;
    const tampered = toBase64(raw);
    expect(() => decryptFactContent(tampered, KEY, CTX)).toThrow(FactDecryptError);
    expect(() => decryptFactContent(tampered, KEY, CTX)).toThrow(/key commitment/);
  });

  it('fails authentication on altered ciphertext', () => {
    const raw = fromBase64(encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('ct')));
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    expect(() => decryptFactContent(toBase64(raw), KEY, CTX)).toThrow(/authentication failed/);
  });

  it('reports a decrypt error for plaintext that is not valid UTF-8', () => {
    const rng = insecureSeededRng('utf8');
    const salt = rng.bytes(16);
    const nonce = rng.bytes(12);
    const factKey = deriveFactKey(KEY, salt);
    const aad = utf8(`fathom:v1|4460|${TIER}|${EPOCH}|${DEVICE}`);
    const ct = gcm(factKey, nonce, aad).encrypt(Uint8Array.of(0xff, 0xfe));
    const commit = sha256(concat(utf8('fathom-fact-commit-v1'), factKey));
    const epoch = utf8(EPOCH);
    const content = toBase64(concat(Uint8Array.of(1, epoch.length), epoch, salt, nonce, commit, ct));
    expect(() => decryptFactContent(content, KEY, CTX)).toThrow(FactDecryptError);
    expect(() => decryptFactContent(content, KEY, CTX)).toThrow(/UTF-8/);
  });

  it('rejects malformed headers', () => {
    const good = fromBase64(encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('h')));
    const L = good[1]!;
    const with_ = (edit: (raw: Uint8Array) => Uint8Array): string => toBase64(edit(good.slice()));

    expect(() => readFactHeader('AA==')).toThrow(FactFormatError);
    expect(() => readFactHeader('')).toThrow(/too short/);
    expect(() => readFactHeader('!!!not base64!!!')).toThrow(FactFormatError);
    expect(() => readFactHeader('!!!not base64!!!')).toThrow(/not base64/);
    expect(() => readFactHeader(with_((r) => ((r[0] = 2), r)))).toThrow(/version/);
    expect(() => readFactHeader(with_((r) => ((r[1] = 0), r)))).toThrow(/bad epoch length/);
    expect(() => readFactHeader(with_((r) => ((r[1] = 65), r)))).toThrow(/bad epoch length/);
    // shorter than header + commitment + tag
    expect(() => readFactHeader(with_((r) => r.subarray(0, 2 + L + 16 + 12 + 32 + 15)))).toThrow(/too short/);
    // exactly header + commitment + tag (empty plaintext) is long enough to parse
    expect(readFactHeader(with_((r) => r.subarray(0, 2 + L + 16 + 12 + 32 + 16))).ciphertext.length).toBe(16);
    // epoch bytes that are not a valid epoch id
    expect(() =>
      readFactHeader(
        with_((r) => {
          r.set(utf8('x'.repeat(L)), 2);
          return r;
        }),
      ),
    ).toThrow(/bad epoch id/);
    // epoch bytes that are not valid UTF-8
    expect(() =>
      readFactHeader(
        with_((r) => {
          r[2] = 0xff;
          return r;
        }),
      ),
    ).toThrow(/bad epoch id/);
  });

  it('treats caller-argument faults as plain errors, not format errors', () => {
    const rng = insecureSeededRng('args');
    const plain = (fn: () => unknown, re: RegExp): void => {
      expect(fn).toThrow(re);
      expect(fn).not.toThrow(FactFormatError);
    };
    plain(() => encryptFactContent(PLAIN, KEY, { ...CTX, kind: -1 }, rng), /kind/);
    plain(() => encryptFactContent(PLAIN, KEY, { ...CTX, tierId: 'zz' }, rng), /tier id/);
    plain(() => encryptFactContent(PLAIN, KEY, { ...CTX, epochId: 'nope' }, rng), /epoch id/);
    plain(() => encryptFactContent(PLAIN, KEY, { ...CTX, devicePubkey: 'zz' }, rng), /device pubkey/);
    plain(() => encryptFactContent(PLAIN, new Uint8Array(31), CTX, rng), /tier key/);
    plain(() => deriveFactKey(KEY, new Uint8Array(15)), /salt/);
  });

  it('frozen vector', () => {
    expect(encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('frozen-vector-v1'))).toMatchSnapshot();
  });
});
