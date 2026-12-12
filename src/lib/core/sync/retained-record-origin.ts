import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { deepFreeze, HEX64, utf8 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { MetaVault } from '../keys/meta-seal';
import { planOutboxV2 } from '../store/outbox-migration';
import { outboxKeyOf, type DeletedRow, type EventRow, type OutboxRow, type Store } from '../store/store';
import { captureEpochFanoutRows } from './epoch-fanout-retry';
import { withRetainedOriginScope } from './retained-origin-scope';
import { decodeRecordFanoutIntent, decodeRecordFanoutProof, recordFanoutProofName, type RecordFanoutTuple } from './record-fanout-evidence';
import { assertRecordSender, RecordFanoutError, RECORD_OUTER_MAX_BYTES, wireBytes, wireDigest } from './record-wrap';

export interface RetainedRecordOriginDeps {
  store: Pick<Store, 'meta'>;
  vault: MetaVault;
  device: DeviceKey;
  signal?: AbortSignal;
  check(): void;
}
export interface RetainedRecordRows { row: EventRow; queue: OutboxRow | undefined; barriers: readonly DeletedRow[] }
/** Authenticated local creation under its original basis; never current publication authority. */
export interface RetainedRecordOrigin {
  kind: 'local-record-origin'; tuple: RecordFanoutTuple; sourceDigest: string;
  senderBinding: string; recipientBinding: string | null; wrapId: string; wire: string;
}
const MAX_SEALED_CHARS = 5503; // m1: plus base64(12-byte nonce + 4096 plaintext bytes +16-byte tag).
function invalid(): never { throw new RecordFanoutError('invalid-local-state'); }
const hex64 = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HEX64.test(value);

/** Private read-only boundary. Null means no addressable local record proof.
 * The owner supplies raw Store/actual MetaVault and its independently pinned guard.
 * The actual reads retire before this result; no current recipient/readiness or publication grant follows. */
export async function readRetainedRecordOrigin(deps: RetainedRecordOriginDeps, held: RetainedRecordRows): Promise<RetainedRecordOrigin | null> {
  return withRetainedOriginScope(deps, async (scope, current) => {
    current();
    const device = deps.device; current(); const pubkey = device.pubkey; current(); const heldSecret = device.secretKey; current();
    if (!(heldSecret instanceof Uint8Array) || heldSecret.length !== 32) invalid();
    const secret = Uint8Array.prototype.slice.call(heldSecret) as Uint8Array;
    const releaseSecret = scope.defer(() => { secret.fill(0); });
    const salt = utf8('fathom-record-fanout-v1'), info = utf8('device-local-intent-and-proof-names');
    let key: Uint8Array;
    try {
      current(); assertRecordSender({ pubkey, secretKey: secret }); current();
      key = hkdf(sha256, secret, salt, info, 32); scope.defer(() => { key.fill(0); }); current();
    } finally { secret.fill(0); releaseSecret(); salt.fill(0); info.fill(0); }
    const store = deps.store; current(); const vault = deps.vault; current();
    const row = held.row; current(); const queue = held.queue; current(); const rawBarriers = held.barriers; current();
    const owned = captureEpochFanoutRows({ events: [row], parked: [], outbox: queue ? [queue] : [], blobHashes: [] }, current);
    const captured = owned.events[0]!, capturedQueue = owned.outbox[0];
    if (!hex64(captured.id) || !Array.isArray(rawBarriers) || rawBarriers.length > 16384) invalid();
    const eventBarriers = new Set<string>(), count = rawBarriers.length;
    for (let index = 0; index < count; index++) {
      const barrier = rawBarriers[index]!; current(); const type = barrier.type; current(); const id = barrier.id; current();
      if ((type !== 'event' && type !== 'blob') || !hex64(id)) invalid();
      if (type === 'event') eventBarriers.add(id);
    }
    if (rawBarriers.length !== count) invalid();
    const stored = async (name: string): Promise<string | null> => {
      const method = store.meta; current(); const value = await scope.wait(() => method.call(store, name)); current();
      if (value !== null && (typeof value !== 'string' || value.length > MAX_SEALED_CHARS)) invalid();
      return value;
    };
    const open = (name: string, ciphertext: string): string => {
      const method = vault.open; current(); const plain = method.call(vault, name, ciphertext); current(); return plain;
    };
    const proofName = recordFanoutProofName(key, captured.id); current();
    const sealedProof = await stored(proofName); if (sealedProof === null) return null;
    const proof = decodeRecordFanoutProof(open(proofName, sealedProof), key, proofName); current();
    const sealedIntent = await stored(proof.intentName); if (sealedIntent === null) invalid();
    const intent = decodeRecordFanoutIntent(open(proof.intentName, sealedIntent), key, proof.intentName); current();
    if (proof.tuple[5] !== pubkey || JSON.stringify(intent.tuple) !== JSON.stringify(proof.tuple)
      || intent.wrapId !== captured.id || proof.wrapId !== captured.id || intent.proofName !== proofName || intent.sourceDigest !== proof.sourceDigest
      || !capturedQueue || capturedQueue.id !== outboxKeyOf({ type: 'event', ref: captured.id }) || capturedQueue.type !== 'event' || capturedQueue.ref !== captured.id
      || captured.kind !== 1059 || captured.authored !== false || (captured.imported !== undefined && captured.imported !== false) || captured.v !== null || captured.c !== null
      || typeof captured.wire !== 'string' || captured.wire.length > RECORD_OUTER_MAX_BYTES || wireBytes(captured.wire) > RECORD_OUTER_MAX_BYTES) invalid();
    try { planOutboxV2('2', [capturedQueue]); } catch { invalid(); }
    const guarded = [captured.id, proof.tuple[3], proof.senderBinding, ...(proof.recipientBinding === null ? [] : [proof.recipientBinding])];
    if (guarded.some(id => eventBarriers.has(id))) invalid();
    const event = verifySignedEvent(parseWire(captured.wire)); current();
    if (!event || event.id !== captured.id || event.pubkey !== captured.author || event.kind !== 1059 || wireJson(event) !== captured.wire
      || JSON.stringify(event.tags) !== JSON.stringify([['p', proof.tuple[7]]]) || wireDigest(captured.wire) !== proof.wireDigest) invalid();
    current();
    return deepFreeze({ kind: 'local-record-origin', tuple: proof.tuple, sourceDigest: proof.sourceDigest,
      senderBinding: proof.senderBinding, recipientBinding: proof.recipientBinding, wrapId: captured.id, wire: captured.wire });
  });
}
