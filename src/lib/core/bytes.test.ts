import { describe, expect, it } from 'vitest';
import { concat, equalBytes, fromBase64, fromHex, fromUtf8, toBase64, toHex, utf8 } from './bytes';

describe('hex', () => {
  it('round-trips lowercase hex', () => {
    expect(toHex(fromHex('00ff10'))).toBe('00ff10');
  });
  it('rejects uppercase, odd length and wrong size', () => {
    expect(() => fromHex('00FF')).toThrow(/lowercase hex/);
    expect(() => fromHex('abc')).toThrow(/lowercase hex/);
    expect(() => fromHex('00ff', 3)).toThrow(/3 bytes/);
  });
});

describe('base64', () => {
  it('round-trips arbitrary bytes, including large ones', () => {
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(equalBytes(fromBase64(toBase64(big)), big)).toBe(true);
    expect(toBase64(utf8('hi'))).toBe('aGk=');
  });
  it('writes the same text as btoa over the whole byte string, across the chunk boundaries and for a quarter-megabyte row', () => {
    for (const length of [0, 1, 0x1fff, 0x2000, 0x2001, 0x4000, 0x4001, 196_609, 262_144]) {
      const bytes = new Uint8Array(length).map((_, i) => (i * 31 + 7) % 256);
      let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
      expect(toBase64(bytes), `length ${length}`).toBe(btoa(binary));
      expect(equalBytes(fromBase64(toBase64(bytes)), bytes), `length ${length}`).toBe(true);
    }
  });
  it('rejects malformed base64', () => {
    expect(() => fromBase64('a$b=')).toThrow(/base64/);
    expect(() => fromBase64('abc')).toThrow(/base64/);
  });
  it('rejects non-canonical padding bits: two strings never decode to one value (M3)', () => {
    expect(equalBytes(fromBase64('aGk='), utf8('hi'))).toBe(true);
    expect(() => fromBase64('aGl=')).toThrow(/base64/); // the ledger's example: same bytes as aGk=, but the last 2 bits are not zero
    expect(() => fromBase64('aGl=')).toThrow(Error);
  });
  it('each padding length: none, one and two "=" accept only the canonical string', () => {
    // no padding: every bit is data
    expect(toHex(fromBase64('aGlp'))).toBe('686969');
    // one "=": the last character carries 2 spare bits, which must be zero (only A, E, I, M, Q, U, Y, c, g, k, o, s, w, 0, 4, 8 end a canonical two-byte group)
    expect(toHex(fromBase64('aGk='))).toBe('6869');
    for (const last of ['l', 'm', 'n', 'B', '9', '/']) expect(() => fromBase64(`aG${last}=`), last).toThrow(/base64/);
    // two "=": the last data character carries 4 spare bits, which must be zero (A, Q, g, w)
    expect(toHex(fromBase64('aQ=='))).toBe('69');
    for (const last of ['R', 'S', 'h', 'x', 'z', '9', '/']) expect(() => fromBase64(`a${last}==`), last).toThrow(/base64/);
    // the empty string is the empty value
    expect(fromBase64('')).toEqual(new Uint8Array(0));
  });
  it('over every one- and two-byte group, a string is accepted exactly when it is what toBase64 writes', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let accepted = 0;
    for (const a of alphabet) for (const b of alphabet) {
      for (const text of [`${a}${b}==`, ...[...alphabet].map((c) => `${a}${b}${c}=`)]) {
        let bytes: Uint8Array | null = null;
        try { bytes = fromBase64(text); } catch { /* rejected */ }
        if (bytes !== null) { accepted++; expect(toBase64(bytes), text).toBe(text); }
      }
    }
    expect(accepted).toBe(256 + 65536); // one string for each of the 256 one-byte and 65,536 two-byte values
  });
  it('round-trips random bytes of every length: whatever toBase64 writes still decodes', () => {
    for (let len = 0; len <= 300; len++) {
      for (let round = 0; round < 4; round++) {
        const bytes = new Uint8Array(len);
        crypto.getRandomValues(bytes);
        const text = toBase64(bytes);
        expect(equalBytes(fromBase64(text), bytes), `length ${len}`).toBe(true);
      }
    }
  });
});

describe('utf8 and concat', () => {
  it('decodes strictly', () => {
    expect(fromUtf8(utf8('Ünïcödé'))).toBe('Ünïcödé');
    expect(() => fromUtf8(Uint8Array.of(0xff))).toThrow();
  });
  it('concatenates', () => {
    expect(toHex(concat(Uint8Array.of(1), Uint8Array.of(2, 3)))).toBe('010203');
  });
});
