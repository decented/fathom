import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { HEX64, toHex, utf8 } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { parseFamilyRecord } from '../family/record';
import type { OpeningScope } from '../opening';
import type { Clock, Rng } from '../ports';
import type { RecordFanoutRefusal } from './record-fanout-types';
import { EVENT_PUBLISH_MAX_BYTES } from './publish-limit';

export const RECORD_SOURCE_MAX_BYTES = 1024 * 1024;
/** A record envelope is published, so it is bounded by the one publish limit (a larger one fails at staging, `envelope-too-large`). */
export const RECORD_OUTER_MAX_BYTES = EVENT_PUBLISH_MAX_BYTES;
export const RECORD_CHUNK_MAX_BYTES = RECORD_OUTER_MAX_BYTES;
const JITTER_SECONDS = 2 * 24 * 60 * 60;

export class RecordFanoutError extends Error {
  constructor(readonly reason: RecordFanoutRefusal) { super(reason); }
}

/** A binding proves the public key, so its held signing key must actually be that key. */
export function assertRecordSender(device: DeviceKey): void {
  try {
    if (getPublicKey(device.secretKey) === device.pubkey) return;
  } catch { /* malformed held key is the same local-state refusal */ }
  throw new RecordFanoutError('invalid-local-state');
}

export function wireDigest(value: string): string {
  const bytes = utf8(value); let digest: Uint8Array | undefined;
  try { digest = sha256(bytes); return toHex(digest); }
  finally { bytes.fill(0); digest?.fill(0); }
}
export function wireBytes(value: string): number {
  const bytes = utf8(value);
  try { return bytes.length; } finally { bytes.fill(0); }
}

/** Cheap lower bound first, then the exact UTF8 canonical wire bound, before costly verification/parsing. */
export function recordSourceWire(record: VerifiedEvent): string {
  let minimum = record.content.length + record.tags.length * 2;
  if (minimum > RECORD_SOURCE_MAX_BYTES) throw new RecordFanoutError('record-too-large');
  for (const tag of record.tags) {
    minimum += tag.length * 2;
    for (const value of tag) { minimum += value.length; if (minimum > RECORD_SOURCE_MAX_BYTES) throw new RecordFanoutError('record-too-large'); }
  }
  const wire = wireJson(record);
  if (wireBytes(wire) > RECORD_SOURCE_MAX_BYTES) throw new RecordFanoutError('record-too-large');
  return wire;
}

/** Private purpose-specific builder: original identity record inside device seal, then ephemeral wrap.
 * Wipes buffers owned here, not the dependency's internal crypto allocations or JavaScript strings.
 */
export function buildRecordWrap(args: { record: VerifiedEvent; device: DeviceKey; recipient: string; rng: Rng; clock: Clock; scope: OpeningScope }): { event: VerifiedEvent; wire: string; bytes: number } {
  const { record, device, recipient, rng, clock, scope } = args;
  assertRecordSender(device);
  const original = recordSourceWire(record);
  if (!HEX64.test(recipient) || !verifySignedEvent(record) || !parseFamilyRecord(record)) throw new RecordFanoutError('record-unavailable');
  const owned: { bytes: Uint8Array; release: () => void }[] = [];
  const own = (bytes: Uint8Array): Uint8Array => {
    const release = scope.defer(() => { bytes.fill(0); }); owned.push({ bytes, release }); scope.check(); return bytes;
  };
  const draw = (size: number): Uint8Array => {
    const bytes = rng.bytes(size);
    if (!(bytes instanceof Uint8Array)) throw Error('invalid record envelope randomness');
    own(bytes);
    if (bytes.length !== size) throw Error('invalid record envelope randomness');
    return bytes;
  };
  const jitter = (): number => {
    const now = clock.nowSeconds();
    if (!Number.isSafeInteger(now) || now < 0) throw Error('invalid record envelope time');
    const bytes = draw(4), n = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    return Math.max(0, now - n % JITTER_SECONDS);
  };
  try {
    scope.check();
    const conversation = own(nip44.getConversationKey(device.secretKey, recipient));
    const seal = finalizeEvent({ kind: 13, created_at: jitter(), tags: [], content: nip44.encrypt(original, conversation, draw(32)) }, device.secretKey);
    if (seal.pubkey !== device.pubkey) throw new RecordFanoutError('invalid-local-state');
    let ephemeral: Uint8Array | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = draw(32);
      try { getPublicKey(candidate); ephemeral = candidate; break; }
      catch { candidate.fill(0); }
    }
    if (!ephemeral) throw Error('invalid record envelope ephemeral key');
    const outerConversation = own(nip44.getConversationKey(ephemeral, recipient));
    const outer = finalizeEvent({ kind: 1059, created_at: jitter(), tags: [['p', recipient]], content: nip44.encrypt(wireJson(seal), outerConversation, draw(32)) }, ephemeral);
    scope.check();
    const event = verifySignedEvent(outer);
    if (!event) throw Error('invalid created record envelope');
    const wire = wireJson(event), bytes = wireBytes(wire);
    if (bytes > RECORD_OUTER_MAX_BYTES) throw new RecordFanoutError('envelope-too-large');
    return { event, wire, bytes };
  } finally {
    for (const value of owned) { value.bytes.fill(0); value.release(); }
  }
}
