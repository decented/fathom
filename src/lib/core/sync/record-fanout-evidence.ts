import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../bytes';
import { RECORD_FANOUT_INTENT_META_PREFIX, RECORD_FANOUT_PROOF_META_PREFIX } from '../keys/meta-seal';
import { wireBytes, RecordFanoutError } from './record-wrap';

/** Shared record retry schema/naming only. Plaintext must already have been
 * authenticated; neither these decoders nor creation evidence grant publication. */
/** `listed-device`: a guardian's device the accepted record lists whose binding this device can't read (`recordFanoutGuard`). */
export type RecordFanoutRole = 'guardian-identity' | 'device' | 'listed-device';
export type RecordFanoutTuple = ['family-record', 1, string, string, string, string, RecordFanoutRole, string];
export interface RecordFanoutRecipient { role: RecordFanoutRole; key: string; binding: string | null }
export interface RecordFanoutIntent { v: 1; tuple: RecordFanoutTuple; sourceDigest: string; wrapId: string; proofName: string }
export interface RecordFanoutProof { v: 1; stage: 'staged-no-dispatch'; tuple: RecordFanoutTuple; sourceDigest: string; wrapId: string; wireDigest: string; senderBinding: string; recipientBinding: string | null; intentName: string }
const METADATA_MAX_CHARS = 4096;
const intentFields = ['v', 'tuple', 'sourceDigest', 'wrapId', 'proofName'];
const proofFields = ['v', 'stage', 'tuple', 'sourceDigest', 'wrapId', 'wireDigest', 'senderBinding', 'recipientBinding', 'intentName'];
function invalid(): never { throw new RecordFanoutError('invalid-local-state'); }
const exactObject = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
const tupleOk = (value: unknown): value is RecordFanoutTuple => Array.isArray(value) && value.length === 8 && value[0] === 'family-record' && value[1] === 1
  && typeof value[2] === 'string' && value[2].length === 32 && HEX32.test(value[2]) && [3, 4, 5, 7].every((i) => typeof value[i] === 'string' && value[i].length === 64 && HEX64.test(value[i]))
  && (value[6] === 'guardian-identity' || value[6] === 'device' || value[6] === 'listed-device');
function parseMetadata(value: string, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'string' || value.length > METADATA_MAX_CHARS || wireBytes(value) > METADATA_MAX_CHARS) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { invalid(); }
  if (!exactObject(parsed, fields) || parsed.v !== 1 || !tupleOk(parsed.tuple)) invalid();
  return parsed;
}
function mac(key: Uint8Array, value: unknown): string {
  const bytes = utf8(JSON.stringify(value)); let result: Uint8Array | undefined;
  try { result = hmac(sha256, key, bytes); return toHex(result); } finally { bytes.fill(0); result?.fill(0); }
}
export const recordFanoutIntentName = (key: Uint8Array, tuple: RecordFanoutTuple): string => RECORD_FANOUT_INTENT_META_PREFIX + mac(key, ['intent-name', tuple]);
export const recordFanoutProofName = (key: Uint8Array, id: string): string => RECORD_FANOUT_PROOF_META_PREFIX + mac(key, ['proof-name', 'family-record', 1, id]);
export function decodeRecordFanoutProof(value: string, key: Uint8Array, name: string): RecordFanoutProof {
  const parsed = parseMetadata(value, proofFields);
  if (parsed.stage !== 'staged-no-dispatch' || typeof parsed.wrapId !== 'string' || parsed.wrapId.length !== 64 || !HEX64.test(parsed.wrapId)
    || typeof parsed.sourceDigest !== 'string' || parsed.sourceDigest.length !== 64 || !HEX64.test(parsed.sourceDigest) || typeof parsed.wireDigest !== 'string' || parsed.wireDigest.length !== 64 || !HEX64.test(parsed.wireDigest)
    || typeof parsed.senderBinding !== 'string' || parsed.senderBinding.length !== 64 || !HEX64.test(parsed.senderBinding)
    || (parsed.tuple as RecordFanoutTuple)[6] !== 'device' && parsed.recipientBinding !== null
    || (parsed.tuple as RecordFanoutTuple)[6] === 'device' && (typeof parsed.recipientBinding !== 'string' || parsed.recipientBinding.length !== 64 || !HEX64.test(parsed.recipientBinding))
    || parsed.intentName !== recordFanoutIntentName(key, parsed.tuple as RecordFanoutTuple) || name !== recordFanoutProofName(key, parsed.wrapId)) invalid();
  return parsed as unknown as RecordFanoutProof;
}

/** Schema validation of plaintext already authenticated by the caller's MetaVault.
 * This decoder alone makes no claim about local origin or publication permission. */
export function decodeRecordFanoutIntent(plain: string, key: Uint8Array, name: string): RecordFanoutIntent {
  const parsed = parseMetadata(plain, intentFields);
  if (typeof parsed.sourceDigest !== 'string' || parsed.sourceDigest.length !== 64 || !HEX64.test(parsed.sourceDigest)
    || typeof parsed.wrapId !== 'string' || parsed.wrapId.length !== 64 || !HEX64.test(parsed.wrapId)
    || name !== recordFanoutIntentName(key, parsed.tuple as RecordFanoutTuple)
    || parsed.proofName !== recordFanoutProofName(key, parsed.wrapId)) invalid();
  return parsed as unknown as RecordFanoutIntent;
}
