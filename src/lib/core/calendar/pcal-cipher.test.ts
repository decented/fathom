import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64 } from '../bytes';
import { openPcal, PcalDecryptError, PcalFormatError, pcalEpochId, readPcalHeader, sealPcal, type PcalCipherContext } from './pcal-cipher';

// Vector computed independently (Python `cryptography`: HKDF-SHA-256, AES-GCM, hashlib) from B.3's description, not from this module.
const READ = new Uint8Array(32).fill(0x11);
const SALT = new Uint8Array(16).fill(0x01);
const NONCE = new Uint8Array(12).fill(0x02);
const CTX: PcalCipherContext = { kind: 30871, pub: 'ab'.repeat(32), d: 'cd'.repeat(16), n: 1 };
const PLAIN = '{"v":1,"summary":"Swim","start":{"date":"2026-12-12"},"status":"confirmed","rev":1}';
const SEAL =
  'AQtlMS0wMmQ0NDlhMwEBAQEBAQEBAQEBAQEBAQECAgICAgICAgICAgJ4ux7gTQVjMMm/8tGN+dKXepVZ8jOGjcFlP+ajQ48gpdqsfN2F2otX/nAslYe3000/IFPFDIFGjKUMLg6zHmKXKmAxpxQ2osMmjRYIi5l37PuAnDqJgWbWGNIfPp43sWjis+YDmI14+Her+AhOy0MF2mAiw7u0Oe7C3UeK3qSz1AfYtQ==';

const fixedRng = () => {
  const queue = [SALT, NONCE];
  return { bytes: (n: number) => { const next = queue.shift()!; expect(next.length).toBe(n); return next.slice(); } };
};
const randomRng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };

describe('pcal cipher (spec 09 B.3)', () => {
  it('fixed keys, salt and nonce give the fixed seal, and it opens', () => {
    expect(pcalEpochId(1, READ)).toBe('e1-02d449a3');
    expect(sealPcal(PLAIN, READ, CTX, fixedRng())).toBe(SEAL);
    expect(openPcal(SEAL, READ, CTX)).toBe(PLAIN);
  });

  it('seals and opens with random salt and nonce, and the header carries the epoch', () => {
    const sealed = sealPcal('hello', READ, { ...CTX, n: 7 }, randomRng);
    const header = readPcalHeader(sealed);
    expect(header.n).toBe(7);
    expect(header.epochId).toBe(pcalEpochId(7, READ));
    expect(openPcal(sealed, READ, { ...CTX, n: 7 })).toBe('hello');
  });

  it('the AAD binds kind, pub, d and n: changing any one fails', () => {
    expect(() => openPcal(SEAL, READ, { ...CTX, kind: 30872 })).toThrow(PcalDecryptError);
    expect(() => openPcal(SEAL, READ, { ...CTX, pub: 'ac'.repeat(32) })).toThrow(PcalDecryptError);
    expect(() => openPcal(SEAL, READ, { ...CTX, d: 'ce'.repeat(16) })).toThrow(PcalDecryptError);
    // A different n is refused before any decryption: the header's n must equal the tag's.
    expect(() => openPcal(SEAL, READ, { ...CTX, n: 2 })).toThrow(PcalFormatError);
  });

  it('refuses a header n that differs from the tag n, even under the right key for the header', () => {
    const two = sealPcal('x', READ, { ...CTX, n: 2 }, randomRng);
    expect(() => openPcal(two, READ, { ...CTX, n: 1 })).toThrow(/epoch mismatch/);
  });

  it('refuses another read key, a flipped byte anywhere, and malformed bodies', () => {
    expect(() => openPcal(SEAL, new Uint8Array(32).fill(0x12), CTX)).toThrow(PcalDecryptError);
    const raw = fromBase64(SEAL);
    for (const at of [20, 30, 50, raw.length - 1]) {
      const bad = raw.slice();
      bad[at]! ^= 1;
      expect(() => openPcal(toBase64(bad), READ, CTX)).toThrow();
    }
    expect(() => readPcalHeader('not base64!')).toThrow(PcalFormatError);
    expect(() => readPcalHeader(toBase64(Uint8Array.of(2, 1)))).toThrow(PcalFormatError);
    const wrongVersion = raw.slice();
    wrongVersion[0] = 2;
    expect(() => openPcal(toBase64(wrongVersion), READ, CTX)).toThrow(/unknown version/);
  });

  it('checks its context', () => {
    expect(() => sealPcal('x', READ, { ...CTX, d: 'zz' }, randomRng)).toThrow();
    expect(() => sealPcal('x', READ, { ...CTX, n: 0 }, randomRng)).toThrow();
    expect(() => sealPcal('x', READ, { ...CTX, n: 1_000_000_000 }, randomRng)).toThrow();
    expect(() => sealPcal('x', new Uint8Array(31), CTX, randomRng)).toThrow();
  });
});
