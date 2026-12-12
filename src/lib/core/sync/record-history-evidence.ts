import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../bytes';
import { RECORD_HISTORY_MARKER_META_PREFIX, RECORD_HISTORY_PROOF_META_PREFIX } from '../keys/meta-seal';
import type { RecordFanoutRecipient } from './record-fanout-evidence';
import { RecordFanoutError, wireBytes } from './record-wrap';

/** Sealed creation evidence only. `recordId` authorizes the farewell; `sourceId` is its accepted ancestor carried inside this wrap. */
export interface RecordHistoryProof {
  v: 1; familyId: string; recordId: string; sourceId: string; person: string; senderDevice: string;
  recipient: string; role: RecordFanoutRecipient['role']; senderBinding: string; recipientBinding: string | null;
  wrapId: string; wireDigest: string;
}
const FIELDS = ['v', 'familyId', 'recordId', 'sourceId', 'person', 'senderDevice', 'recipient', 'role', 'senderBinding', 'recipientBinding', 'wrapId', 'wireDigest'];
export const HISTORY_PROOF_MAX_SEALED_CHARS = 5503;
/** m1: plus base64(12-byte nonce + JSON string of a 64-character id + 16-byte tag). */
export const HISTORY_MARKER_MAX_SEALED_CHARS = 131;
export function historyNamingKey(secret: Uint8Array): Uint8Array {
  return hkdf(sha256, secret, utf8('fathom-record-history-v1'), utf8('device-local-proof-names'), 32);
}
function named(key: Uint8Array, prefix: string, values: unknown[]): string {
  const bytes = utf8(JSON.stringify(values)), mac = hmac(sha256, key, bytes);
  try { return prefix + toHex(mac); } finally { bytes.fill(0); mac.fill(0); }
}
export const historyProofName = (key: Uint8Array, id: string): string => named(key, RECORD_HISTORY_PROOF_META_PREFIX, ['proof', 1, id]);
/** A new head or either binding gets a new marker. Retired origins cannot authorize a rebound actor. */
export const historyMarkerName = (key: Uint8Array, proof: Omit<RecordHistoryProof, 'wrapId' | 'wireDigest'>): string =>
  named(key, RECORD_HISTORY_MARKER_META_PREFIX, [1, proof.familyId, proof.recordId, proof.sourceId, proof.person, proof.senderDevice, proof.senderBinding, proof.role, proof.recipient, proof.recipientBinding]);
export function decodeHistoryProof(plain: string, key: Uint8Array, name: string): RecordHistoryProof {
  const invalid = (): never => { throw new RecordFanoutError('invalid-local-state'); };
  if (typeof plain !== 'string' || plain.length > 4096 || wireBytes(plain) > 4096) invalid();
  let value: unknown;
  try { value = JSON.parse(plain); } catch { invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(value, field))) invalid();
  const p = value as RecordHistoryProof;
  const hex = (x: unknown): x is string => typeof x === 'string' && x.length === 64 && HEX64.test(x);
  if (p.v !== 1 || typeof p.familyId !== 'string' || p.familyId.length !== 32 || !HEX32.test(p.familyId)
    || ![p.recordId, p.sourceId, p.person, p.senderDevice, p.recipient, p.senderBinding, p.wrapId, p.wireDigest].every(hex)
    || p.role !== 'device' && p.role !== 'guardian-identity' || (p.role === 'device' ? !hex(p.recipientBinding) : p.recipientBinding !== null)
    || name !== historyProofName(key, p.wrapId)) invalid();
  return p;
}
