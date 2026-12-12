import { createHash } from 'node:crypto';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { describe, expect, it } from 'vitest';
import vectors from '../../../../test/fixtures/device-setup/check-words.json';
import { fromHex } from '../bytes';
import { deviceCheckWords } from './device-check-words';

describe('canonical four device check words', () => {
  it('pins the complete 2048-word BIP39 English vocabulary used by the independent oracle', () => {
    expect(wordlist).toHaveLength(2048); expect(new Set(wordlist).size).toBe(2048);
    expect(createHash('sha256').update(wordlist.join('\n') + '\n').digest('hex')).toBe(vectors.wordlistSha256);
  });
  it.each(vectors.vectors)('matches independently computed SHA256/bit-order words for $code / $device', vector => {
    const code = fromHex(vector.code, 16), before = new Uint8Array(code);
    const words = deviceCheckWords(code, vector.device);
    expect(words).toEqual(vector.words); expect(words).toHaveLength(4); expect(Object.isFrozen(words)).toBe(true);
    expect(code).toEqual(before);
  });
  it('keeps code and device changes visible and never uses a mutable vocabulary shared with another consumer', () => {
    const a = vectors.vectors[0]!, b = vectors.vectors[1]!, c = vectors.vectors[2]!, code = fromHex(a.code, 16);
    const before = wordlist[599]!;
    try {
      wordlist[599] = 'changed by another module';
      expect(deviceCheckWords(code, a.device)).toEqual(a.words);
      expect(deviceCheckWords(code, b.device)).toEqual(b.words);
      expect(deviceCheckWords(fromHex(c.code, 16), c.device)).toEqual(c.words);
      expect(a.words).not.toEqual(b.words); expect(a.words).not.toEqual(c.words);
    } finally { wordlist[599] = before; }
  });
  it.each([0, 15, 17, 32])('refuses a %s-byte code without changing it', length => {
    const code = new Uint8Array(length).fill(7), before = new Uint8Array(code);
    expect(() => deviceCheckWords(code, vectors.vectors[0]!.device)).toThrow('invalid input'); expect(code).toEqual(before);
  });
  it.each(['', 'ab'.repeat(31), 'AB'.repeat(32), 'ab'.repeat(32) + '\n', 'ab'.repeat(32) + '\r', 'gg'.repeat(32)])('refuses noncanonical device identifier %j', device => {
    expect(() => deviceCheckWords(new Uint8Array(16), device)).toThrow('invalid input');
  });
});
