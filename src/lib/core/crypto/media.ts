import { sha256 } from '@noble/hashes/sha2.js';
import { decryptBlob, encryptBlob } from 'dominion-protocol';
import { fromHex, HEX64, toHex } from '../bytes';
import type { Rng } from '../ports';

export interface EncryptedMedia {
  ciphertext: Uint8Array;
  keyHex: string;
  sha256Hex: string;
}

export function encryptMedia(plain: Uint8Array, rng: Rng): EncryptedMedia {
  const key = rng.bytes(32);
  const ciphertext = encryptBlob(plain, key);
  return { ciphertext, keyHex: toHex(key), sha256Hex: toHex(sha256(ciphertext)) };
}

export function decryptMedia(ciphertext: Uint8Array, keyHex: string, expectedSha256Hex: string): Uint8Array {
  if (!HEX64.test(keyHex)) throw new Error('media: bad key');
  if (toHex(sha256(ciphertext)) !== expectedSha256Hex) throw new Error('media: hash mismatch');
  return decryptBlob(ciphertext, fromHex(keyHex, 32));
}
