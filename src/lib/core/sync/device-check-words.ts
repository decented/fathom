import { sha256 } from '@noble/hashes/sha2.js';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { concat, fromHex, HEX64, utf8 } from '../bytes';

// Copy the canonical list so another consumer cannot change an already loaded ceremony's vocabulary.
const WORDS = Object.freeze(Array.from(wordlist));

/** Private camera ceremony primitive (02 §3). The owner supplies an actual code/device, never confirmation words. */
export function deviceCheckWords(code: Uint8Array, device: string): readonly [string, string, string, string] {
  if (!(code instanceof Uint8Array) || code.length !== 16 || typeof device !== 'string' || device.length !== 64 || !HEX64.test(device)) {
    throw new Error('device check: invalid input');
  }
  const owned = new Uint8Array(code), prefix = utf8('fathom:device-check:v1:'), pubkey = fromHex(device, 32);
  let message: Uint8Array | null = null, hash: Uint8Array | null = null;
  try {
    message = concat(prefix, owned, pubkey); hash = sha256(message);
    return Object.freeze([
      WORDS[(hash[0]! << 3) | (hash[1]! >>> 5)]!,
      WORDS[((hash[1]! & 31) << 6) | (hash[2]! >>> 2)]!,
      WORDS[((hash[2]! & 3) << 9) | (hash[3]! << 1) | (hash[4]! >>> 7)]!,
      WORDS[((hash[4]! & 127) << 4) | (hash[5]! >>> 4)]!,
    ] as const);
  } finally { owned.fill(0); prefix.fill(0); pubkey.fill(0); message?.fill(0); hash?.fill(0); }
}
