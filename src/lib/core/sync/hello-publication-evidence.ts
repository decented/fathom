import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../bytes';
import { HELLO_PUBLICATION_MARKER_META_PREFIX, HELLO_PUBLICATION_PROOF_META_PREFIX } from '../keys/meta-seal';
import { RecordFanoutError, wireBytes } from './record-wrap';

/**
 * Local origin of a `devices` hello this device stored (spec 06 §5 (d), M4 task 11b): written in the same commit as the wrap and its queue row by
 * `ensureDevicesHellos`, sealed with the meta vault under an opaque device-keyed name, so the publish lane can tell it from any other stored 1059. A marker per
 * listed device (the wrap's id) makes storing idempotent. Creation evidence only; the publish lane re-proves current authority before every dispatch
 * (hello-publication.ts).
 */
/** ['devices-hello', 1, familyId, member, sender device, recipient (the managing guardian's identity), added device], or (M4 task 11c) a copy of one accepted
 * record version for a guardian who is joining: ['guardian-chain', 1, familyId, managing guardian (this person), sender device, recipient (the joining
 * guardian's identity), record event id] (guardian-chain.ts). */
export type HelloTuple = ['devices-hello' | 'guardian-chain' | 'child-concern', 1, string, string, string, string, string];
/** `senderBinding`: this device's binding when it stored the hello. */
export interface HelloProof { v: 1; tuple: HelloTuple; wrapId: string; wireDigest: string; senderBinding: string }
const FIELDS = ['v', 'tuple', 'wrapId', 'wireDigest', 'senderBinding'];
const MAX_CHARS = 4096;
/** Sealed value bound: m1: plus base64(12-byte nonce + 4096 plaintext bytes + 16-byte tag). */
export const HELLO_PROOF_MAX_SEALED_CHARS = 5503;
function invalid(): never { throw new RecordFanoutError('invalid-local-state'); }
const hex64 = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HEX64.test(value);

/** The device-local naming key (its own domain). The caller zeroes it. */
export function helloNamingKey(secretKey: Uint8Array): Uint8Array {
  return hkdf(sha256, secretKey, utf8('fathom-hello-publication-v1'), utf8('device-local-proof-names'), 32);
}
function named(key: Uint8Array, prefix: string, value: unknown[]): string {
  const bytes = utf8(JSON.stringify(value));
  const mac = hmac(sha256, key, bytes);
  try { return prefix + toHex(mac); } finally { bytes.fill(0); mac.fill(0); }
}
export const helloProofName = (key: Uint8Array, wrapId: string): string => named(key, HELLO_PUBLICATION_PROOF_META_PREFIX, ['proof-name', 'devices-hello', 1, wrapId]);
/** One marker per (joining guardian, record version) for the chain copies (guardian-chain.ts). */
export const chainMarkerName = (key: Uint8Array, guardian: string, recordId: string): string => named(key, HELLO_PUBLICATION_MARKER_META_PREFIX, ['marker-name', 'guardian-chain', 1, guardian, recordId]);
/** One marker per (member, added device): its value is the stored hello's wrap id. */
export const helloMarkerName = (key: Uint8Array, member: string, add: string): string => named(key, HELLO_PUBLICATION_MARKER_META_PREFIX, ['marker-name', 'devices-hello', 1, member, add]);

/** Schema check of plaintext the caller's meta vault already authenticated under `name`. */
export function decodeHelloProof(plain: string, key: Uint8Array, name: string): HelloProof {
  if (typeof plain !== 'string' || plain.length > MAX_CHARS || wireBytes(plain) > MAX_CHARS) invalid();
  let value: unknown;
  try { value = JSON.parse(plain); } catch { invalid(); }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(value, field))) invalid();
  const proof = value as Record<string, unknown>, tuple = proof['tuple'];
  if (proof['v'] !== 1 || !Array.isArray(tuple) || tuple.length !== 7 || tuple[0] !== 'devices-hello' && tuple[0] !== 'guardian-chain' && tuple[0] !== 'child-concern' || tuple[1] !== 1
    || typeof tuple[2] !== 'string' || !HEX32.test(tuple[2]) || ![3, 4, 5].every(index => hex64(tuple[index]))
    || !(tuple[0] === 'child-concern' ? typeof tuple[6] === 'string' && HEX32.test(tuple[6]) : hex64(tuple[6]))
    || !hex64(proof['wrapId']) || !hex64(proof['wireDigest']) || !hex64(proof['senderBinding'])
    || name !== helloProofName(key, proof['wrapId'] as string)) invalid();
  return proof as unknown as HelloProof;
}
