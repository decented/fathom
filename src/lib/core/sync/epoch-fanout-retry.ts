import { HEX64 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { isPlainObject } from '../facts/content';
import { EPOCH_FANOUT_PROOF_META_PREFIX, MetaSealError } from '../keys/meta-seal';
import { outboxKeyOf, type DeletedRow, type EventRow, type OutboxRow, type ParkedRow, type Store } from '../store/store';
import { EPOCH_HELD_MAX_ROWS, inspectEpochHeld, SOURCE_WRAPS_MAX_ROWS } from './device-epoch-held';
import { createEpochRetryEvidence, EpochFanoutEvidenceError, captureEpochRetryTuple, type EpochRetryTuple } from './epoch-fanout-evidence';
import type { SourceEpochInventory } from './epoch-fanout-inventory';
import { EpochFanoutInventoryError } from './epoch-fanout-inventory';
import { checkEpochFanoutTupleCount, type EpochFanoutTargets } from './epoch-fanout-proof';
import type { EpochFanoutStoreReads } from './epoch-fanout-store';

type Rows = Awaited<ReturnType<Store['readAll']>>;
type Evidence = ReturnType<typeof createEpochRetryEvidence>;
function invalid(): never { throw new EpochFanoutEvidenceError(); }
function large(): never { throw new EpochFanoutInventoryError('scope-too-large'); }
/** The metadata name read's bound. Each proof spends two reads of `EPOCH_FANOUT_MAX_STORE_READS` as well, so about 4,090 staged wraps are the working limit. */
const EPOCH_FANOUT_MAX_PROOFS = 8192;
/** This device's queue is never retired for an ordinary fact (05 §6 repair expects its rows), so a long-lived device grows it with no attacker. No proof reads an ordinary row: these bound only the
 * copy of a read of the store. Every row and receipt counts toward the occurrences. */
const EPOCH_FANOUT_QUEUE_MAX_ROWS = 262_144;
const EPOCH_FANOUT_QUEUE_MAX_OCCURRENCES = 2_097_152;

/** Own retry-relevant fields once before asynchronous metadata callbacks. */
export function captureEpochFanoutRows(input: Rows, check: () => void): Rows {
  check(); const { events, parked, outbox } = input; check();
  if (!Array.isArray(events) || !Array.isArray(parked) || !Array.isArray(outbox)) invalid();
  const eventCount = events.length, parkedCount = parked.length, queueCount = outbox.length;
  // Wraps have limits of their own (`inspectEpochHeld`, which every caller runs next): anyone may publish one to this device key.
  if (eventCount + parkedCount > EPOCH_HELD_MAX_ROWS + SOURCE_WRAPS_MAX_ROWS || queueCount > EPOCH_FANOUT_QUEUE_MAX_ROWS) large();
  const ownedEvents: EventRow[] = [], ownedParked: ParkedRow[] = [], ownedQueue: OutboxRow[] = [];
  for (let index = 0; index < eventCount; index++) {
    const { id, wire, author, kind, authored, imported, v, c, storedAt } = events[index]!; check();
    ownedEvents.push({ id, wire, author, kind, authored, imported, v, c, storedAt });
  }
  for (let index = 0; index < parkedCount; index++) {
    const { id, wire, author, reason, since, nextRetry, imported } = parked[index]!; check();
    ownedParked.push({ id, wire, author, reason, since, nextRetry, imported });
  }
  // Queue/receipt occurrences have a separate finite admission bound, before copying or schema validation.
  let queueOccurrences = 0;
  const tick = (): void => { check(); if (++queueOccurrences > EPOCH_FANOUT_QUEUE_MAX_OCCURRENCES) large(); };
  for (let index = 0; index < queueCount; index++) {
    tick(); const { id, type, ref, createdAt, relays, needs } = outbox[index]!; check();
    if (!isPlainObject(relays) || needs !== undefined && !Array.isArray(needs)) invalid();
    const ownedRelays: OutboxRow['relays'] = Object.create(null) as OutboxRow['relays'];
    for (const url in relays) if (Object.hasOwn(relays, url)) {
      tick(); const { state, attempts, nextAt, note } = relays[url]!; check();
      ownedRelays[url] = { state, attempts, nextAt, ...(note === undefined ? {} : { note }) };
    }
    const ownedNeeds: string[] = [];
    if (needs !== undefined) {
      const length = needs.length; if (length > EPOCH_FANOUT_QUEUE_MAX_OCCURRENCES) large();
      for (let position = 0; position < length; position++) { tick(); ownedNeeds.push(needs[position]!); }
      if (needs.length !== length) invalid();
    }
    ownedQueue.push({ id, type, ref, createdAt, relays: ownedRelays, ...(needs === undefined ? {} : { needs: ownedNeeds }) });
  }
  if (events.length !== eventCount || parked.length !== parkedCount || outbox.length !== queueCount) invalid();
  check(); return { events: ownedEvents, parked: ownedParked, outbox: ownedQueue, blobHashes: [] };
}

/** Whether two captures hold the same rows, without building a string of a store that may hold a great many wraps. */
export function sameEpochFanoutRows(a: Rows, b: Rows, check: () => void): boolean {
  const same = (left: readonly object[], right: readonly object[]): boolean => {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      check(); const one = left[index] as Record<string, unknown>, other = right[index] as Record<string, unknown>;
      for (const name of Object.keys(one)) if (!Object.is(one[name], other[name])) return false;
    }
    return true;
  };
  return same(a.events, b.events) && same(a.parked, b.parked) && JSON.stringify(a.outbox) === JSON.stringify(b.outbox);
}

export interface EpochFanoutRetryInspection {
  existing: { tuple: EpochRetryTuple; event: VerifiedEvent; wire: string }[];
  missing: EpochRetryTuple[];
  retainedIds: ReadonlySet<string>;
  queuedIds: ReadonlySet<string>;
}

/** Validate every addressable prior proof and every current tuple before selecting a favorable missing prefix. */
export async function inspectEpochFanoutRetries(args: {
  rows: Rows; barriers: readonly DeletedRow[]; inventory: SourceEpochInventory; targets: EpochFanoutTargets;
  evidence: Evidence; reads: EpochFanoutStoreReads; check(): void;
}): Promise<EpochFanoutRetryInspection> {
  const { rows, barriers, inventory, targets, evidence, reads, check } = args; check();
  checkEpochFanoutTupleCount(targets, inventory.chunks.length);
  // Bounds the complete wire set before any proof-name read or claimed-kind decision.
  inspectEpochHeld(rows, check);
  if (rows.outbox.length > EPOCH_FANOUT_QUEUE_MAX_ROWS) large();
  const retainedIds = new Set<string>(), duplicateRows = new Set<string>(), events = new Map<string, EventRow>();
  for (const row of [...rows.events, ...rows.parked]) { check(); if (retainedIds.has(row.id)) duplicateRows.add(row.id); retainedIds.add(row.id); }
  for (const row of rows.events) events.set(row.id, row);
  const queues = new Map<string, OutboxRow>(), duplicateQueues = new Set<string>();
  for (const queue of rows.outbox) { check(); if (queues.has(queue.id)) duplicateQueues.add(queue.id); queues.set(queue.id, queue); }
  const verified = new Map<string, { tuple: EpochRetryTuple; event: VerifiedEvent; wire: string }>();
  const verify = (tuple: EpochRetryTuple, wrapId: string, intent: string, proof: string) => {
    const queueId = outboxKeyOf({ type: 'event', ref: wrapId });
    if (duplicateRows.has(wrapId) || duplicateQueues.has(queueId)) invalid();
    const result = evidence.verifyExisting(tuple, { intent, proof, row: events.get(wrapId), queue: queues.get(queueId), barriers });
    check(); const value = { tuple, ...result }; verified.set(wrapId, value); return value;
  };
  // Every proof this device wrote is found by its namespace: one read of the names, as `epoch-delivered.ts` does, whatever the store holds, then a proof and an intent read each. So neither wraps
  // anyone publishes to this key nor this device's own queue spend the read budget, and a proof whose queue row or intent has gone is refused under any tuple. Stored kind is not trusted.
  const names = await reads.metaNames(EPOCH_FANOUT_PROOF_META_PREFIX, EPOCH_FANOUT_MAX_PROOFS); check();
  if (names.more) large();
  const unopened = new Set<string>();
  for (const name of names.names) {
    check(); const value = await reads.meta(name); check();
    if (value === null) continue;
    let proof: ReturnType<Evidence['openProof']>;
    try { proof = evidence.openProof(name, value); }
    catch (error) { check(); if (!(error instanceof EpochFanoutEvidenceError || error instanceof MetaSealError)) throw error; unopened.add(name); continue; }
    // Its wrap is gone from the store (erased): nothing can be sent under it, and it says nothing about what is held.
    if (!retainedIds.has(proof.wrapId)) continue;
    const intent = await reads.meta(proof.intentName); check();
    if (intent === null) invalid();
    // Historical tuples retain their original basis. They never become current merely because ciphertext is held.
    verify(proof.tuple, proof.wrapId, intent, value);
  }
  // A proof that won't open names nothing by itself: it counts against what is held only when it is at the name of a held row (one HMAC a row, so only when there is such a proof).
  if (unopened.size) for (const id of retainedIds) { check(); if (typeof id === 'string' && id.length === 64 && HEX64.test(id) && unopened.has(evidence.proofName(id))) invalid(); }
  const existing: EpochFanoutRetryInspection['existing'] = [], missing: EpochRetryTuple[] = [];
  for (const recipient of targets.recipients) for (let chunk = 0; chunk < inventory.chunks.length; chunk++) {
    check(); const tuple = captureEpochRetryTuple(inventory, recipient, chunk), name = evidence.intentName(tuple), value = await reads.meta(name); check();
    if (value === null) { missing.push(tuple); continue; }
    const intent = evidence.openIntent(name, value), proof = await reads.meta(intent.proofName); check();
    if (proof === null) invalid();
    const prior = verified.get(intent.wrapId);
    if (prior && JSON.stringify(prior.tuple) !== JSON.stringify(tuple)) invalid();
    existing.push(verify(tuple, intent.wrapId, value, proof));
  }
  reads.check(); check(); return { existing, missing, retainedIds, queuedIds: new Set(queues.keys()) };
}
