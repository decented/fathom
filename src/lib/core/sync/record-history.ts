import type { VerifiedEvent } from '../events/event';
import { HEX64 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { farewellRecord, parseFamilyRecord } from '../family/record';
import { MetaSealError } from '../keys/meta-seal';
import type { Snapshot } from '../pipeline/rebuild';
import { outboxKeyOf, type EventRow, type OutboxRow } from '../store/store';
import { planOutboxV2 } from '../store/outbox-migration';
import type { OutboxConfiguration } from './outbox';
import { recordFanoutGuard, type RecordFanoutDeps } from './record-fanout';
import type { RecordFanoutResult } from './record-fanout-types';
import { decodeHistoryProof, historyMarkerName, historyNamingKey, historyProofName, type RecordHistoryProof } from './record-history-evidence';
import { buildRecordWrap, RecordFanoutError, RECORD_CHUNK_MAX_BYTES, wireDigest } from './record-wrap';

export interface RecordHistoryDeps extends Omit<RecordFanoutDeps, 'source'> {
  chain(snapshot: Snapshot): readonly VerifiedEvent[] | null;
  configuration(): OutboxConfiguration;
}
function invalid(): never { throw new RecordFanoutError('invalid-local-state'); }

/** Private accepted-chain producer. The actual Core supplies the chain and holds its writer through commit. No caller selects a source or recipient. */
export async function stageRecordHistory(deps: RecordHistoryDeps, options: { expectedRecord: string; maxWraps: number }): Promise<RecordFanoutResult> {
  const guard = () => {
    const current = recordFanoutGuard(deps, options.expectedRecord);
    if (!farewellRecord(deps.snapshot()!.records) || !deps.configuration().farewell) throw new RecordFanoutError('not-mode2');
    return current;
  };
  try {
    const initial = guard(), snapshot = deps.snapshot()!, configuration = deps.configuration();
    const basis = JSON.stringify([initial, configuration.revision]);
    const check = (): void => {
      if (deps.snapshot() !== snapshot || JSON.stringify([guard(), deps.configuration().revision]) !== basis) throw new RecordFanoutError('stale-record');
    };
    const chain = deps.chain(snapshot);
    if (!chain || chain.length !== snapshot.records.length || chain.some((event, i) => event.id !== snapshot.records[i]!.eventId)) throw new RecordFanoutError('record-unavailable');
    // There is no authenticated peer-head acknowledgement. Every accepted ancestor
    // is therefore a prerequisite; a numeric version alone never proves knowledge.
    const ancestors = chain.slice(0, -1);
    for (const event of ancestors) if (!verifySignedEvent(event) || parseFamilyRecord(event)?.familyId !== initial.record.familyId) throw new RecordFanoutError('record-unavailable');
    const key = historyNamingKey(deps.device.secretKey), release = deps.scope.defer(() => { key.fill(0); });
    try {
      const all = await deps.scope.wait(() => deps.store.readAll()); check();
      try { planOutboxV2('2', all.outbox); } catch { invalid(); }
      const deleted = await deps.scope.wait(() => deps.store.deletedRows()); check();
      const guarded = new Set([...chain.map(event => event.id), initial.senderBinding, ...initial.recipients.flatMap(recipient => recipient.binding ? [recipient.binding] : [])]);
      const barred = new Set(deleted.filter(row => row.type === 'event').map(row => row.id));
      if ([...guarded].some(id => barred.has(id))) invalid();
      const events = new Map(all.events.map(row => [row.id, row])), queues = new Map(all.outbox.map(row => [row.ref, row]));
      const missing: { marker: string; proof: Omit<RecordHistoryProof, 'wrapId' | 'wireDigest'>; event: VerifiedEvent }[] = [];
      let existing = 0;
      // Oldest first, bounded by count AND bytes when building below. No ordinary fact is copied.
      for (const event of ancestors) for (const recipient of initial.recipients.filter(value => value.key !== deps.device.pubkey)) {
        const proof: Omit<RecordHistoryProof, 'wrapId' | 'wireDigest'> = { v: 1, familyId: initial.record.familyId, recordId: initial.record.eventId,
          sourceId: event.id, person: deps.person, senderDevice: deps.device.pubkey, role: recipient.role, recipient: recipient.key,
          senderBinding: initial.senderBinding, recipientBinding: recipient.binding };
        const marker = historyMarkerName(key, proof), held = await deps.scope.wait(() => deps.store.meta(marker)); check();
        if (held === null) { missing.push({ marker, proof, event }); continue; }
        if (held.length !== 66) invalid();
        let wrap: unknown;
        try { wrap = JSON.parse(held); } catch { invalid(); }
        if (typeof wrap !== 'string' || wrap.length !== 64 || !HEX64.test(wrap)) invalid();
        const name = historyProofName(key, wrap), value = await deps.scope.wait(() => deps.store.meta(name)); check();
        if (value === null) invalid();
        const stored = decodeHistoryProof(value, key, name), row = events.get(wrap), queue = queues.get(wrap);
        if (historyMarkerName(key, stored) !== marker || !row || !queue || queue.id !== outboxKeyOf({ type: 'event', ref: wrap }) || queue.needs?.length
          || row.kind !== 1059 || row.authored !== false || row.imported === true || row.v !== null || row.c !== null || all.parked.some(value => value.id === wrap)
          || wireDigest(row.wire) !== stored.wireDigest || barred.has(wrap)) invalid();
        const outer = verifySignedEvent(parseWire(row.wire));
        if (!outer || outer.id !== wrap || outer.pubkey !== row.author || wireJson(outer) !== row.wire || JSON.stringify(outer.tags) !== JSON.stringify([['p', recipient.key]])) invalid();
        guarded.add(wrap); existing++;
      }
      const missingMarkers = new Set(missing.map(item => item.marker));
      for (const row of missingMarkers.size ? all.events : []) {
        if (row.kind !== 1059) continue;
        const name = historyProofName(key, row.id), value = await deps.scope.wait(() => deps.store.meta(name)); check();
        if (value !== null && missingMarkers.has(historyMarkerName(key, decodeHistoryProof(value, key, name)))) invalid();
      }
      const put: EventRow[] = [], queue: OutboxRow[] = [], meta: Record<string, string> = {};
      let bytes = 0;
      const now = deps.clock.nowSeconds();
      if (!Number.isSafeInteger(now) || now < 0) invalid();
      for (const item of missing) {
        if (put.length >= options.maxWraps) break;
        check();
        const built = buildRecordWrap({ record: item.event, device: deps.device, recipient: item.proof.recipient, rng: deps.rng, clock: deps.clock, scope: deps.scope });
        if (bytes + built.bytes > RECORD_CHUNK_MAX_BYTES) break;
        const id = built.event.id, name = historyProofName(key, id);
        if (events.has(id) || queues.has(id) || barred.has(id)) invalid();
        if (await deps.scope.wait(() => deps.store.meta(name)) !== null) invalid(); check();
        const proof: RecordHistoryProof = { ...item.proof, wrapId: id, wireDigest: wireDigest(built.wire) };
        meta[name] = deps.sealMeta(name, JSON.stringify(proof)); check();
        meta[item.marker] = deps.sealMeta(item.marker, JSON.stringify(id)); check();
        put.push({ id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: now });
        queue.push({ id: outboxKeyOf({ type: 'event', ref: id }), type: 'event', ref: id, relays: {}, createdAt: now });
        guarded.add(id); bytes += built.bytes;
      }
      const final = await deps.scope.wait(() => deps.store.deletedRows()); check();
      if (final.some(row => row.type === 'event' && guarded.has(row.id))) invalid();
      if (put.length) {
        // A dispatched transaction owns the lock until physical settlement, even on close.
        await deps.commitSealed({ events: { put }, outbox: { put: queue }, meta });
        try { deps.notifyOutbox(); } catch { /* observers cannot rewrite a known commit */ }
      }
      return { kind: put.length ? 'committed' : 'unchanged', recordId: initial.record.eventId, created: put.length,
        existing, remaining: missing.length - put.length, waitingForBindings: initial.waiting, dispatch: 'blocked' };
    } finally { key.fill(0); release(); }
  } catch (error) {
    return { kind: 'refused', reason: error instanceof RecordFanoutError ? error.reason : error instanceof MetaSealError ? 'invalid-local-state' : 'storage-error' };
  }
}

/** Head/ancestry loss or a cut/replaced binding retires the creation pair. A cut may later be voided: restored authority then stages a fresh copy. Missing/contested bindings stay blocked. */
export function historySuperseded(snapshot: Snapshot, proof: RecordHistoryProof): boolean {
  const record = snapshot.ledger.record;
  if (!farewellRecord(snapshot.records) || proof.recordId !== record.eventId || proof.familyId !== record.familyId
    || proof.person !== record.managing || !snapshot.records.slice(0, -1).some(value => value.eventId === proof.sourceId)) return true;
  const gone = (device: string, binding: string): boolean => {
    if (snapshot.ledger.conflicts.has(device)) return false;
    const current = snapshot.ledger.devices.get(device);
    return current !== undefined && (current.bindingFactId !== binding || current.cut !== null || current.cuts.length > 0);
  };
  return gone(proof.senderDevice, proof.senderBinding) || proof.recipientBinding !== null && gone(proof.recipient, proof.recipientBinding);
}
