import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../bytes';
import { REROOT_PUBLICATION_PROOF_META_PREFIX } from '../keys/meta-seal';
import { RecordFanoutError, wireBytes } from './record-wrap';

/**
 * Local origin of the wraps a re-root stores (spec 04 §3, §4, §6; 06 §5 (c); M4 task 5): identity root locks, confirmed device root deliveries and "root" hellos.
 * Written in the same commit as the wrap and its queue row by `storeRerootLocks` / `storeRootHello`, sealed with the meta vault under an opaque device-keyed name,
 * so the publish lane can tell this device's own re-root wraps from any other stored 1059. A child-identity root lock gets none: it is never published (05 §5).
 * Creation evidence only; the publish lane re-proves current authority before every dispatch (reroot-publication.ts).
 */
export type RerootRole = 'owner-identity' | 'guardian-identity' | 'device' | 'root-hello';
/** ['re-root', 1, familyId, vaultId, rootFp, sender person, sender device, recipient role, recipient key] */
export type RerootTuple = ['re-root', 1, string, string, string, string, string, RerootRole, string];
/** `senderBinding` is null only for a root hello stored while this device was not bound live (its publication then checks the current binding). */
export interface RerootProof { v: 1; tuple: RerootTuple; wrapId: string; wireDigest: string; senderBinding: string | null; recipientBinding: string | null }
const FIELDS = ['v', 'tuple', 'wrapId', 'wireDigest', 'senderBinding', 'recipientBinding'];
const MAX_CHARS = 4096;
/** Sealed value bound: m1: plus base64(12-byte nonce + 4096 plaintext bytes + 16-byte tag). */
export const REROOT_PROOF_MAX_SEALED_CHARS = 5503;
const ROLES: readonly RerootRole[] = ['owner-identity', 'guardian-identity', 'device', 'root-hello'];
function invalid(): never { throw new RecordFanoutError('invalid-local-state'); }
const hex64 = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HEX64.test(value);

/** The device-local naming key (its own domain, separate from record and epoch fanout). The caller zeroes it. */
export function rerootNamingKey(secretKey: Uint8Array): Uint8Array {
  return hkdf(sha256, secretKey, utf8('fathom-reroot-publication-v1'), utf8('device-local-proof-names'), 32);
}
export function rerootProofName(key: Uint8Array, wrapId: string): string {
  const bytes = utf8(JSON.stringify(['proof-name', 're-root', 1, wrapId]));
  const mac = hmac(sha256, key, bytes);
  try { return REROOT_PUBLICATION_PROOF_META_PREFIX + toHex(mac); } finally { bytes.fill(0); mac.fill(0); }
}
export const transportRoleOf = (role: RerootRole): 'identity' | 'device' => role === 'device' ? 'device' : 'identity';

/** Schema check of plaintext the caller's meta vault already authenticated under `name`. */
export function decodeRerootProof(plain: string, key: Uint8Array, name: string): RerootProof {
  if (typeof plain !== 'string' || plain.length > MAX_CHARS || wireBytes(plain) > MAX_CHARS) invalid();
  let value: unknown;
  try { value = JSON.parse(plain); } catch { invalid(); }
  if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(value, field))) invalid();
  const proof = value as Record<string, unknown>, tuple = proof['tuple'];
  if (proof['v'] !== 1 || !Array.isArray(tuple) || tuple.length !== 9 || tuple[0] !== 're-root' || tuple[1] !== 1
    || typeof tuple[2] !== 'string' || !HEX32.test(tuple[2]) || typeof tuple[3] !== 'string' || !HEX32.test(tuple[3])
    || ![4, 5, 6, 8].every(index => hex64(tuple[index])) || !ROLES.includes(tuple[7] as RerootRole)
    || !hex64(proof['wrapId']) || !hex64(proof['wireDigest']) || !(hex64(proof['senderBinding']) || (tuple[7] === 'root-hello' && proof['senderBinding'] === null))
    || (tuple[7] === 'device' ? !hex64(proof['recipientBinding']) : proof['recipientBinding'] !== null)
    || name !== rerootProofName(key, proof['wrapId'] as string)) invalid();
  return proof as unknown as RerootProof;
}
