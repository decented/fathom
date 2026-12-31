import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { removalNamedDevices, removedHere } from '../bindings/signer-only';
import { HEX64, utf8 } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { farewellRecord, parseFamilyRecord } from '../family/record';
import { MetaSealError } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, Rng } from '../ports';
import { planOutboxV2 } from '../store/outbox-migration';
import { outboxKeyOf, type EventRow, type OutboxRow, type Store, type Write } from '../store/store';
import type { RecordFanoutRefusal, RecordFanoutResult } from './record-fanout-types';
import { assertRecordSender, buildRecordWrap, RecordFanoutError, RECORD_CHUNK_MAX_BYTES, RECORD_OUTER_MAX_BYTES, recordSourceWire, wireBytes, wireDigest } from './record-wrap';
import { decodeRecordFanoutIntent, decodeRecordFanoutProof as proofOf, recordFanoutIntentName as intentNameOf, recordFanoutProofName as proofNameOf,
  type RecordFanoutTuple as Tuple, type RecordFanoutRecipient as Recipient, type RecordFanoutIntent as Intent, type RecordFanoutProof as Proof,
} from './record-fanout-evidence';

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function fail(reason: RecordFanoutRefusal): never { throw new RecordFanoutError(reason); }

/** Private session seam; caller holds the existing writer lock through raw commit settlement. */
export interface RecordFanoutDeps {
  store: Store;
  snapshot(): Snapshot | null;
  source(snapshot: Snapshot): VerifiedEvent | null;
  person: string;
  device: DeviceKey;
  clock: Clock;
  rng: Rng;
  open(): boolean;
  writable(): boolean;
  scope: OpeningScope;
  sealMeta(name: string, value: string): string;
  commitSealed(write: Write): Promise<void>;
  notifyOutbox(): void;
}

/**
 * `recipients`: whose authority this device can prove. `listed`: guardians' devices that get the record, and nothing else, because the accepted record lists them, though their binding can't be
 * read here (spec 05 §5): a restored device lacks the key to the other guardian's family tier, where that binding is, and the other device only gives that key to a device its record lists, so
 * without this neither could go first. The list keeps removed devices too (01 §3), and a removal is under the same unreadable tier, so a guardian counts only when exactly one listed device is
 * left after those known here to be removed: with more, nothing here tells a removed one from the one in use, and none gets anything.
 */
export function recordFanoutGuard(deps: Pick<RecordFanoutDeps, 'snapshot' | 'person' | 'device' | 'open' | 'writable' | 'scope'>, expectedRecord: string): { record: Snapshot['ledger']['record']; recipients: Recipient[]; listed: Recipient[]; senderBinding: string; waiting: number } {
  if (!deps.open()) fail('closed');
  if (!deps.writable()) fail('not-writer');
  if (deps.scope.signal.aborted) fail('aborted');
  const snap = deps.snapshot(), record = snap?.records.at(-1);
  if (!snap || !record) fail('no-family');
  if (record.eventId !== expectedRecord) fail('stale-record');
  // spec 05 §1 (2 -> 1, M4 task 11b): the version that switches back to mode 1 is wrapped to everyone once more, for the farewell to the relays it left.
  if (record.storage.mode !== 2 && !farewellRecord(snap.records)) fail('not-mode2');
  if (record.managing !== deps.person) fail('not-managing');
  const sender = snap.ledger.devices.get(deps.device.pubkey);
  if (!sender || sender.person !== deps.person || sender.cut !== null || sender.cuts.length || snap.ledger.conflicts.has(deps.device.pubkey)) fail('sender-not-bound');
  const identities = new Set([...record.guardians, ...record.children].map((person) => person.pubkey));
  const childIdentities = new Set(record.children.map((person) => person.pubkey));
  if (identities.has(deps.device.pubkey) || record.guardians.some((person) => childIdentities.has(person.pubkey))) fail('ambiguous-recipient-role');
  const recipients = new Map<string, Recipient>(), waiting = new Set<string>(), removing = removalNamedDevices(snap.ledger);
  for (const person of record.guardians) recipients.set(person.pubkey, { role: 'guardian-identity', key: person.pubkey, binding: null });
  for (const person of [...record.guardians, ...record.children]) for (const key of record.devices[person.pubkey] ?? []) {
    if (identities.has(key)) fail('ambiguous-recipient-role');
    if (snap.ledger.conflicts.has(key) || removing.has(key)) continue;
    const binding = snap.ledger.devices.get(key);
    if (!binding) { waiting.add(key); continue; }
    if (binding.person !== person.pubkey) continue;
    recipients.set(key, { role: 'device', key, binding: binding.bindingFactId });
  }
  const listed: Recipient[] = [];
  for (const { pubkey } of record.guardians) {
    if (pubkey === deps.person) continue;
    const left = [...new Set(record.devices[pubkey] ?? [])].filter((key) => !removedHere(snap.ledger, key));
    // A key listed for two people is nobody's for this.
    if (left.length === 1 && waiting.has(left[0]!) && Object.entries(record.devices).every(([who, keys]) => who === pubkey || !keys.includes(left[0]!))) listed.push({ role: 'listed-device', key: left[0]!, binding: null });
  }
  return { record, listed: listed.sort((a, b) => compare(a.key, b.key)), recipients: [...recipients.values()].sort((a, b) => compare(a.key, b.key)), senderBinding: sender.bindingFactId, waiting: waiting.size };
}

export async function stageRecordFanout(deps: RecordFanoutDeps, options: { expectedRecord: string; maxWraps: number }): Promise<RecordFanoutResult> {
  const { scope } = deps;
  const guard = () => recordFanoutGuard(deps, options.expectedRecord);
  try {
    const authorityKey = (value: ReturnType<typeof guard>) => JSON.stringify([value.record.eventId, value.senderBinding, value.recipients, value.listed, value.waiting]);
    const initial = guard(), basis = authorityKey(initial);
    assertRecordSender(deps.device);
    const check = (): void => { if (authorityKey(guard()) !== basis) fail('invalid-local-state'); };
    const source = deps.source(deps.snapshot()!);
    if (!source || source.id !== options.expectedRecord) fail('record-unavailable');
    const sourceWire = recordSourceWire(source);
    if (!verifySignedEvent(source)) fail('record-unavailable');
    const parsed = parseFamilyRecord(source);
    if (!parsed || parsed.familyId !== initial.record.familyId || parsed.managing !== deps.person) fail('record-unavailable');
    const sourceDigest = wireDigest(sourceWire);
    const key = hkdf(sha256, deps.device.secretKey, utf8('fathom-record-fanout-v1'), utf8('device-local-intent-and-proof-names'), 32);
    const releaseKey = scope.defer(() => { key.fill(0); });
    try {
      const all = await scope.wait(() => deps.store.readAll()); check();
      try { planOutboxV2('2', all.outbox); } catch { fail('invalid-local-state'); }
      const barriers = await scope.wait(() => deps.store.deletedRows()); check();
      const barred = new Set(barriers.filter((row) => row.type === 'event').map((row) => row.id));
      if (barred.has(source.id)) fail('invalid-local-state');
      const events = new Map(all.events.map((row) => [row.id, row])), queues = new Map(all.outbox.map((row) => [row.id, row]));
      const missing: { recipient: Recipient; tuple: Tuple; name: string }[] = [];
      let existing = 0;
      const existingIds: string[] = [];
      for (const recipient of [...initial.recipients, ...initial.listed]) {
        const tuple: Tuple = ['family-record', 1, initial.record.familyId, source.id, deps.person, deps.device.pubkey, recipient.role, recipient.key];
        const name = intentNameOf(key, tuple), value = await scope.wait(() => deps.store.meta(name)); check();
        if (value === null) { missing.push({ recipient, tuple, name }); continue; }
        const intent = decodeRecordFanoutIntent(value, key, name);
        if (JSON.stringify(intent.tuple) !== JSON.stringify(tuple) || intent.sourceDigest !== sourceDigest || typeof intent.wrapId !== 'string' || !HEX64.test(intent.wrapId)
          || intent.proofName !== proofNameOf(key, intent.wrapId)) fail('invalid-local-state');
        const proofValue = await scope.wait(() => deps.store.meta(intent.proofName)); check();
        if (proofValue === null) fail('invalid-local-state');
        const proof = proofOf(proofValue, key, intent.proofName), row = events.get(intent.wrapId), queue = queues.get(outboxKeyOf({ type: 'event', ref: intent.wrapId }));
        if (JSON.stringify(proof.tuple) !== JSON.stringify(tuple) || proof.intentName !== name || proof.wrapId !== intent.wrapId || proof.sourceDigest !== sourceDigest
          || proof.senderBinding !== initial.senderBinding || proof.recipientBinding !== recipient.binding || !row || !queue || barred.has(intent.wrapId)
          || row.kind !== 1059 || row.authored !== false || (row.imported !== undefined && row.imported !== false) || row.v !== null || row.c !== null || queue.type !== 'event' || queue.ref !== row.id
          || wireBytes(row.wire) > RECORD_OUTER_MAX_BYTES || proof.wireDigest !== wireDigest(row.wire)) fail('invalid-local-state');
        const event = verifySignedEvent(parseWire(row.wire));
        if (!event || event.id !== row.id || event.pubkey !== row.author || event.kind !== 1059 || wireJson(event) !== row.wire
          || JSON.stringify(event.tags) !== JSON.stringify([['p', recipient.key]])) fail('invalid-local-state');
        existing++; existingIds.push(row.id);
      }
      // A single missing intent must not disguise a retained local proof. Unproven received wraps are never adopted.
      const missingNames = new Set(missing.map((item) => item.name));
      for (const row of missingNames.size ? all.events : []) {
        if (row.kind !== 1059 || !HEX64.test(row.id)) continue;
        // Read local evidence by opaque name first. Never parse arbitrary legacy ciphertext merely to guess its purpose.
        const name = proofNameOf(key, row.id), value = await scope.wait(() => deps.store.meta(name)); check();
        if (value !== null && missingNames.has(proofOf(value, key, name).intentName)) fail('invalid-local-state');
      }
      const put: EventRow[] = [], queuePut: OutboxRow[] = [], meta: Record<string, string> = {};
      let bytes = 0;
      const now = deps.clock.nowSeconds();
      if (!Number.isFinite(now)) fail('storage-error');
      for (const item of missing) {
        if (put.length >= options.maxWraps) break;
        check();
        const built = buildRecordWrap({ record: source, device: deps.device, recipient: item.recipient.key, rng: deps.rng, clock: deps.clock, scope });
        if (bytes + built.bytes > RECORD_CHUNK_MAX_BYTES) break;
        const id = built.event.id, proofName = proofNameOf(key, id);
        if (barred.has(id) || events.has(id) || queues.has(outboxKeyOf({ type: 'event', ref: id }))) fail('invalid-local-state');
        const prior = await scope.wait(() => deps.store.meta(proofName)); check();
        if (prior !== null) fail('invalid-local-state');
        const intent: Intent = { v: 1, tuple: item.tuple, sourceDigest, wrapId: id, proofName };
        const proof: Proof = { v: 1, stage: 'staged-no-dispatch', tuple: item.tuple, sourceDigest, wrapId: id, wireDigest: wireDigest(built.wire), senderBinding: initial.senderBinding, recipientBinding: item.recipient.binding, intentName: item.name };
        meta[item.name] = deps.sealMeta(item.name, JSON.stringify(intent)); check();
        meta[proofName] = deps.sealMeta(proofName, JSON.stringify(proof)); check();
        put.push({ id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: now });
        queuePut.push({ id: outboxKeyOf({ type: 'event', ref: id }), type: 'event', ref: id, relays: {}, createdAt: now });
        bytes += built.bytes;
      }
      const finalBarriers = await scope.wait(() => deps.store.deletedRows()); check();
      const guardedIds = new Set([source.id, ...existingIds, ...put.map((row) => row.id)]);
      if (finalBarriers.some((row) => row.type === 'event' && guardedIds.has(row.id))) fail('invalid-local-state');
      if (put.length) {
        // Never race this dispatched transaction against abort: keep the writer lock through settlement.
        await deps.commitSealed({ events: { put }, outbox: { put: queuePut }, meta });
        try { deps.notifyOutbox(); } catch { /* observers cannot change a known committed result */ }
      }
      return { kind: put.length ? 'committed' : 'unchanged', recordId: source.id, created: put.length, existing, remaining: missing.length - put.length, waitingForBindings: initial.waiting, dispatch: 'blocked' };
    } finally { key.fill(0); releaseKey(); }
  } catch (error) {
    try { guard(); } catch (blocked) { if (blocked instanceof RecordFanoutError) return { kind: 'refused', reason: blocked.reason }; }
    return { kind: 'refused', reason: error instanceof RecordFanoutError ? error.reason : error instanceof MetaSealError ? 'invalid-local-state' : 'storage-error' };
  }
}
