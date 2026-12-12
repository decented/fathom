import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { toHex } from '../bytes';
import { insecureSeededRng } from '../ports';
import { decryptMedia, encryptMedia } from './media';

describe('media', () => {
  const photo = new Uint8Array(50_000).map((_, i) => (i * 7) % 256);

  it('round-trips and addresses by ciphertext hash', () => {
    const m = encryptMedia(photo, insecureSeededRng('m'));
    expect(m.keyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(m.sha256Hex).toBe(toHex(sha256(m.ciphertext)));
    expect(m.ciphertext.length).toBe(photo.length + 28);
    expect(decryptMedia(m.ciphertext, m.keyHex, m.sha256Hex)).toEqual(photo);
  });

  it('refuses a blob whose hash does not match before decrypting', () => {
    const m = encryptMedia(photo, insecureSeededRng('m2'));
    const tampered = m.ciphertext.slice();
    tampered[40] = tampered[40]! ^ 1;
    expect(() => decryptMedia(tampered, m.keyHex, m.sha256Hex)).toThrow(/hash/);
  });

  it('fails with the wrong key', () => {
    const m = encryptMedia(photo, insecureSeededRng('m3'));
    expect(() => decryptMedia(m.ciphertext, '00'.repeat(32), m.sha256Hex)).toThrow();
  });
});
