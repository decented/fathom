import { pickEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { parseWire } from '../events/wire';
import { tombstoneCreatorFree } from '../facts/authority';
import { mediaRefs } from '../facts/media';
import { authorityContextOf } from '../model/model';
import { type BarrierKey, barrierKeyOf, type DeletedRow, type EventRow, type OutboxRow, type ParkedRow, type Write } from '../store/store';
import type { Snapshot } from './rebuild';

const byStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The counter of a parked row's event, read from its `c` tag; null if the wire text no longer parses. */
function parkedCounter(wire: string): number | null {
  try {
    const ev = pickEvent(parseWire(wire));
    return ev ? (readFactTags(ev)?.counter ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * The barrier rows to lift (spec 05 §7 "The barrier follows its cause"): those whose cause has stopped counting for good
 * in `snapshot`, so repair and receive can bring the facts back. spec 05 §7: "for good" is beyond a cut (02 §4) or
 * refused, never merely parked (waiting for a key or a binding). A row with no recorded cause, or whose cause isn't held,
 * stays. Returns the rows' keys (type and id) to remove, sorted by id then type (the caller puts them in `Write.deleted.del`). Pure.
 */
export function liftBarrier(snapshot: Snapshot, deletedRows: readonly DeletedRow[]): BarrierKey[] {
  const out: BarrierKey[] = [];
  for (const r of deletedRows) {
    if (!r.cause) continue;
    const s = snapshot.ledger.status.get(r.cause);
    // spec 05 §7: the key carries the row's type, so lifting an event row never lifts a blob row with the same value.
    if (s?.kind === 'beyond-cut' || s?.kind === 'refused') out.push({ type: r.type, id: r.id });
  }
  return out.sort((a, b) => byStr(a.id, b.id) || byStr(a.type, b.type));
}

/** How long a device holds a tombstone or purge before it erases (spec 05 §7 condition 3): 7 days, in seconds. */
export const SETTLE_HOLD_SECONDS = 7 * 86_400;

/**
 * The ids in `model.deleted` that may be erased now: those whose cause (the tombstone or purge in `model.deletedBy`) is
 * settled (spec 05 §7). An unsettled id stays stored; the model still hides its item.
 */
function settledIds(snapshot: Snapshot, rows: readonly EventRow[], now: number): Set<string> {
  const { ledger, model } = snapshot;
  const storedAt = new Map<string, number>();
  for (const r of rows) storedAt.set(r.id, Math.min(storedAt.get(r.id) ?? r.storedAt, r.storedAt));
  const verdict = new Map<string, boolean>();
  const out = new Set<string>();
  for (const id of model.deleted) {
    const causeId = model.deletedBy.get(id);
    const fact = ledger.facts.get(id);
    const cause = causeId === undefined ? undefined : ledger.facts.get(causeId);
    if (!fact || !cause) continue;
    // A purge is judged by the target's tombstone rule, and the deleted fact's own type is the target's (spec 06 §4).
    const key = `${cause.id}|${fact.content.type}`;
    let ok = verdict.get(key);
    if (ok === undefined) {
      const held = storedAt.get(cause.id);
      ok =
        // spec 05 §7 condition 1: confirmed, in a valid batch.
        cause.batchN !== null &&
        // spec 05 §7 condition 2: no later create can overturn it.
        tombstoneCreatorFree(authorityContextOf(ledger, cause.vaultOwner, cause.tierName), fact.content.type, cause.author) &&
        // spec 05 §7 condition 3: held 7 days by local wall time, housekeeping only. A cause not in `events` is not held.
        held !== undefined &&
        held <= now - SETTLE_HOLD_SECONDS;
      verdict.set(key, ok);
    }
    if (ok) out.add(id);
  }
  return out;
}

/**
 * The store write that physically removes what the model deleted, once settled (spec 05 §7, M1c decisions 6 and 11).
 * Pure; writes nothing when there is nothing to erase.
 *
 * - Every settled id still held in `events` or `parked` is removed from both, its outbox row too, and one `DeletedRow`
 *   (event, author, counter, `l`, cause, `now`) joins the barrier: the author is kept for M4's NIP-09 sends, the counter
 *   so batches still cover the fact (spec 03 §2), `l` and the cause so the barrier follows its cause (spec 05 §7).
 *   Unsettled ids stay stored and hidden.
 * - A blob is barred when an erased fact referenced it and no other fact that opened does, whether this device holds it
 *   or not (spec 05 §7: a blob that arrives later is refused); it is removed from `blobs` only if held. Its outbox row
 *   goes with it; its `DeletedRow` has no author or counter, and a cause only when every erased fact citing it shares one.
 */
export function applyDeletions(args: { snapshot: Snapshot; rows: EventRow[]; parked: ParkedRow[]; blobHashes: readonly string[]; outbox: OutboxRow[]; now: number }): Write {
  const { snapshot, rows, parked, blobHashes, outbox, now } = args;
  const erase = settledIds(snapshot, rows, now);

  const eventsDel = new Set<string>();
  const parkedDel = new Set<string>();
  // spec 05 §7: event and blob rows are separate key spaces, so a hash and an event id of the same value are two rows.
  const barrier = new Map<string, DeletedRow>();
  const keyed = (type: DeletedRow['type'], id: string): string => barrierKeyOf({ type, id });
  const { ledger, model } = snapshot;
  // spec 05 §7: each row records the erased fact's `l` and the tombstone or purge that caused it (settled ids are accepted facts).
  const traced = (id: string) => ({ l: ledger.facts.get(id)?.l ?? null, cause: model.deletedBy.get(id) ?? null });
  // spec 05 §7: erased events leave `events`; spec 05 §4 (`c`): the row keeps the counter.
  for (const r of rows) {
    if (!erase.has(r.id)) continue;
    eventsDel.add(r.id);
    if (!barrier.has(keyed('event', r.id))) barrier.set(keyed('event', r.id), { id: r.id, type: 'event', author: r.author, c: r.c, ...traced(r.id), at: now });
  }
  // spec 05 §7 with M1c decision 7: an erased id sitting in `parked` is removed there too, even when `events` also holds
  // it; only the barrier row is shared (the events row's counter wins).
  for (const r of parked) {
    if (!erase.has(r.id)) continue;
    parkedDel.add(r.id);
    if (!barrier.has(keyed('event', r.id))) barrier.set(keyed('event', r.id), { id: r.id, type: 'event', author: r.author, c: parkedCounter(r.wire), ...traced(r.id), at: now });
  }

  // spec 05 §7: a blob is removed only when no fact that stays references it. Every fact that opened and is not erased
  // now counts, whatever its status (an unsettled deletion, a parked or refused fact a later change may accept). A row
  // that can't be opened has no key, so no media key either: it can't reference the blob and doesn't block erasure.
  const kept = new Set<string>();
  const orphaned = new Map<string, Set<string | null>>();
  for (const [id, content] of ledger.openedContent) {
    const refs = mediaRefs(content);
    if (!erase.has(id)) for (const h of refs) kept.add(h);
    else for (const h of refs) orphaned.set(h, (orphaned.get(h) ?? new Set()).add(model.deletedBy.get(id) ?? null));
  }
  // spec 05 §7 (decided there): the hashes barred are those named by the media references of every erased fact, held or
  // not, so a blob that arrives after its item was erased is refused. Erase time is the only moment they are known.
  const held = new Set(blobHashes);
  // spec 05 §7, the exception: a hash that another fact this device holds and has opened (any status) still names is neither
  // barred nor removed, so a move or re-issue (08 §4, 09 §3) keeps its media through the purge of its old events.
  const barredBlobs = [...orphaned.keys()].filter((h) => !kept.has(h)).sort(byStr);
  const blobsDel = barredBlobs.filter((h) => held.has(h));
  for (const h of barredBlobs) {
    const causes = [...orphaned.get(h)!];
    // spec 05 §7: the blob's row follows its cause only when there is exactly one; otherwise it is never lifted.
    barrier.set(keyed('blob', h), { id: h, type: 'blob', author: null, c: null, l: null, cause: causes.length === 1 ? causes[0]! : null, at: now });
  }

  // Nothing left to send for a removed event or blob (M1c decision 11: NIP-09 and Blossom deletes are M4's).
  const blobRefs = new Set(barredBlobs);
  const outboxDel = outbox.filter((o) => o.type === 'event' ? eventsDel.has(o.ref) || parkedDel.has(o.ref) : o.type === 'blob' && blobRefs.has(o.ref)).map((o) => o.id).sort(byStr);

  const write: Write = {};
  if (eventsDel.size > 0) write.events = { del: [...eventsDel].sort(byStr) };
  if (parkedDel.size > 0) write.parked = { del: [...parkedDel].sort(byStr) };
  if (outboxDel.length > 0) write.outbox = { del: outboxDel };
  if (blobsDel.length > 0) write.blobs = { del: blobsDel };
  if (barrier.size > 0) write.deleted = { put: [...barrier.values()].sort((a, b) => byStr(a.id, b.id) || byStr(a.type, b.type)) };
  return write;
}
