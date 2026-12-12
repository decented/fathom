import { type EventRow, type FamilyRecord, type Fathom, KIND_FACT, mediaRefs, parseWire, readFactHeader, readFactTags, type SignedEvent, type Store } from '../core';
import { type DeviceDb, type ExchangeRow, heldJudgedKey, type NewBlobRow, type NewEventRow, type NewExchangeRow, replayKey, rowBytes } from './device-db';
import { type ProfileRow, recordRole } from './profiles';
import { mayCarryRecord, readership, type EpochAccess } from './readership';

export { readership, readsTier } from './readership';

// Exchange between profiles on one device (spec 05 §4; M2 plan decision 5). Each profile has its own database, so facts
// and blobs pass through the device mailbox (`DeviceDb`) as ciphertext, the way devices use relays.

/**
 * Rows per `after` read, and facts per publish chunk. (spec 05 §4 "chunks bounded by bytes"): a chunk also stops at
 * `CHUNK_BYTES`, so memory stays bounded when the exchange or a history is long.
 */
const TAKE_ROWS = 100;
const PUBLISH_FACTS = 20;
/**
 * The byte cap of one chunk, for take, publish and replay (spec 05 §4: "never more than one large blob at a time"). A
 * chunk always holds at least one row, so a blob over the cap (spec 07 allows 200 MB videos) travels alone. 8 MB keeps the
 * transaction and the copies in memory small enough for a tablet tab while a photo (20 MB at most) is still one row.
 */
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** Re-judging held rows each time delivery changes the record (bounded: a record chain is short; the rest waits for the next run). */
const MAX_PASSES = 8;
const MAX_CAS_TRIES = 4;
// A delivery to a single local profile. Never admitted through the generic fact receiver.
const LOCAL_CONCERN = 'local-journal-concern-v1';

const latestRecord = (fathom: Fathom): FamilyRecord | null => fathom.snapshot()?.records.at(-1) ?? null;

function checkActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('exchange interrupted'), { name: 'AbortError' });
}

/**
 * The id and tier of a kind-4460 fact, read from its wire text (spec 05 §4: "the tier and kind are read from the event
 * itself, never from the row's labels"); null for anything else: not JSON, another kind, or tags that are not a fact's.
 */
function wireFact(wire: string): { id: string; tier: string; epoch?: string } | null {
  const raw = parseWire(wire);
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as { id?: unknown; kind?: unknown; tags?: unknown; content?: unknown };
  if (o.kind !== KIND_FACT || typeof o.id !== 'string' || !Array.isArray(o.tags)) return null;
  if (!o.tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) return null;
  const tags = readFactTags({ tags: o.tags } as SignedEvent);
  if (!tags) return null;
  // Fixed-tier routing does not need an epoch; core still verifies the complete
  // event. Audience routing always requires a successfully parsed actual header.
  if (typeof o.content !== 'string') return { id: o.id, tier: tags.tierId };
  try { return { id: o.id, tier: tags.tierId, epoch: readFactHeader(o.content).epochId }; } catch { return { id: o.id, tier: tags.tierId }; }
}

/** A fact to send: its id and tier, from the event (a store row's `v` tag or the wire of a parked one). */
interface Outgoing {
  id: string;
  tier: string;
}

/**
 * The blob rows an event's media needs, one per distinct hash held, in the event's tier (spec 05 §4, §7), one at a time so
 * only one blob's bytes are in memory. A (hash, tier) already in the exchange for the same audience is not sent again
 * (spec 05 §7: one row per hash and tier; the review's M3).
 */
async function* blobRowsFor(db: DeviceDb, fathom: Fathom, events: readonly Outgoing[], seen: Set<string>, by: string, to?: string): AsyncGenerator<NewBlobRow> {
  const facts = fathom.snapshot()?.ledger.facts;
  for (const ev of events) {
    const fact = facts?.get(ev.id);
    if (!fact) continue;
    for (const hash of mediaRefs(fact.content)) {
      const key = `${hash}:${ev.tier}`;
      if (seen.has(key)) continue;
      if (await db.hasBlob(hash, ev.tier, to)) {
        seen.add(key);
        continue;
      }
      const bytes = await fathom.blob(hash);
      if (!bytes) continue; // not held here (device-only media elsewhere, or erased): nothing to hand over
      seen.add(key);
      yield { kind: 'blob', id: hash, bytes, tier: ev.tier, by, ...(to ? { to } : {}) };
    }
  }
}

const eventRow = (id: string, wire: string, tier: string, by: string, to?: string): NewEventRow => ({ kind: 'event', id, wire, tier, by, ...(to ? { to } : {}) });

/**
 * Appends rows in byte-bounded transactions (spec 05 §4): a row that would take the batch past the cap goes into the next
 * one, and a row at or over the cap goes alone. `mark` names the last event whose rows are all in a flushed batch.
 */
class Appender<M> {
  private rows: NewExchangeRow[] = [];
  private bytes = 0;
  private mark: M | null = null;
  constructor(
    private readonly db: DeviceDb,
    private readonly cap: number,
    private readonly flushed?: (mark: M) => Promise<void>,
  ) {}
  async push(row: NewExchangeRow, mark?: M): Promise<void> {
    const size = rowBytes(row);
    if (this.rows.length > 0 && this.bytes + size > this.cap) await this.flush();
    this.rows.push(row);
    this.bytes += size;
    if (mark !== undefined) this.mark = mark;
    if (this.bytes >= this.cap) await this.flush();
  }
  async flush(): Promise<void> {
    if (this.rows.length === 0) return;
    const rows = this.rows;
    const mark = this.mark;
    this.rows = [];
    this.bytes = 0;
    this.mark = null;
    await this.db.append(rows);
    if (mark !== null) await this.flushed?.(mark);
  }
}

export interface PublishResult {
  /** Rows appended (blobs and events). */
  appended: number;
  /** Why nothing was done, when that is the case. `contended`: another writer kept moving `published` (a breach of the one-writer rule). */
  skipped?: 'read-only' | 'no-profile' | 'contended';
}

/**
 * After a commit (and on open): appends the facts this profile authored with `c` above `published`, each with the blobs
 * it cites placed first, then moves `published` up (spec 05 §4, §5 blobs before events). The generic exchange carries
 * kind-4460 facts. Addressed offline journal concern notes travel alongside the creating fact through a dedicated receiver.
 * A chunk is at most 20 facts and `CHUNK_BYTES`; its blobs are appended
 * one byte-bounded batch at a time, then its events and the `published` move in one device-DB transaction, compared
 * against the value read, so a crash leaves either both or neither and two callers never both append a range. A crash after
 * a chunk's blobs only repeats them, and `hasBlob` skips those. A crash between the profile's own commit and this call
 * leaves `c > published` facts in its store, which the next call (on open) finds and appends.
 *
 * Invariant (review L5, for Tasks 8 and 9): a fact enters the store with a counter above every counter already published,
 * so `c > published` finds exactly the facts not yet sent. `save` assigns counters in commit order. A sealed fact stored
 * later with an earlier counter (recovery's `pending` facts, a self-bind) would be missed, so it must be stored before the
 * next save, or published by that path directly.
 */
export async function publishOwn(db: DeviceDb, profile: Pick<ProfileRow, 'id'>, fathom: Fathom, store: Store): Promise<PublishResult> {
  // spec 05 §4 one writer: a read-only tab must not append (the writer tab does).
  if (!fathom.writable) return { appended: 0, skipped: 'read-only' };
  let appended = 0;
  let tries = 0;
  while (tries < MAX_CAS_TRIES) {
    const row = await db.profile(profile.id);
    if (!row) return { appended, skipped: 'no-profile' };
    const pending = (await store.events())
      .filter((e) => e.authored && e.kind === KIND_FACT && e.v !== null && e.c !== null && e.c > row.published)
      .sort((a, b) => a.c! - b.c!);
    if (pending.length === 0) return { appended };
    const chunk: EventRow[] = [];
    let bytes = 0;
    for (const e of pending) {
      if (chunk.length >= PUBLISH_FACTS || (chunk.length > 0 && bytes + e.wire.length > CHUNK_BYTES)) break;
      chunk.push(e);
      bytes += e.wire.length;
    }
    const out = new Appender<never>(db, CHUNK_BYTES);
    let blobs = 0;
    for await (const b of blobRowsFor(db, fathom, chunk.map((e) => ({ id: e.id, tier: e.v! })), new Set(), row.id)) {
      await out.push(b);
      blobs++;
    }
    await out.flush();
    const delivered: (() => Promise<void>)[] = [];
    const rows = chunk.map((e) => eventRow(e.id, e.wire, e.v!, row.id));
    const snapshot = fathom.snapshot();
    if (snapshot?.ledger.record.storage.mode === 1 && snapshot.ledger.record.children.some(c => c.pubkey === row.person)) {
      for (const fact of chunk) {
        if (snapshot.ledger.facts.get(fact.id)?.content.type !== 'entry') continue;
        const delivery = await fathom.localConcernCopies(fact.id);
        if (!delivery) continue;
        delivered.push(delivery.published);
        const { copies } = delivery;
        const profiles = await db.profiles();
        for (const copy of copies) {
          const target = profiles.find(p => p.device === copy.device && p.person === copy.person && p.familyId === snapshot.ledger.record.familyId);
          if (target) rows.push(eventRow(copy.id, copy.wire, LOCAL_CONCERN, row.id, target.id));
        }
      }
      // Source authority changed during the reads. Keep the publication cursor behind these rows until the retry.
      if (fathom.snapshot() !== snapshot) { tries++; continue; }
    }
    const done = await db.append(rows, { profile: row.id, from: row.published, to: chunk[chunk.length - 1]!.c! });
    appended += blobs;
    if (done === null) {
      tries++; // someone else moved `published`: read it again
      continue;
    }
    for (const published of delivered) await published();
    appended += done.length;
    tries = 0;
  }
  return { appended, skipped: 'contended' };
}

export interface TakeResult {
  /** Events and blobs handed to the receive pipeline. */
  events: number;
  blobs: number;
  /** Rows passed over because their event is not a kind-4460 fact of the row's tier (spec 05 §4: labels never trusted). */
  dropped: number;
  /** Rows newly held back in this call: in a tier the accepted record doesn't list yet (spec 05 §4). */
  held: number;
  /** True when the cursor reached the head of what was readable; false when it stopped early (read-only, no family, not the writer). */
  complete: boolean;
}

/** Hands the rows to the profile's pipeline: blobs first, then events (spec 05 §5). False when the session isn't the writer. */
async function deliver(fathom: Fathom, rows: readonly ExchangeRow[], tally: TakeResult, signal?: AbortSignal): Promise<boolean> {
  checkActive(signal);
  const blobs = rows.filter((r): r is ExchangeRow & NewBlobRow => r.kind === 'blob');
  if (blobs.length > 0) {
    const r = await fathom.receiveBlobs(blobs.map((b) => ({ sha256: b.id, bytes: b.bytes })));
    if (r.dropped.some((d) => d.reason === 'not-writer')) return false;
    tally.blobs += r.stored.length;
  }
  checkActive(signal);
  const raws: unknown[] = [];
  for (const r of rows) {
    if (r.kind !== 'event') continue;
    try {
      raws.push(JSON.parse(r.wire));
    } catch {
      // A row that isn't JSON can't be a signed event; the receive pipeline would drop it as invalid anyway.
    }
  }
  if (raws.length > 0) {
    const r = await fathom.receive(raws);
    if (r.dropped.some((d) => d.reason === 'not-writer')) return false;
    tally.events += r.stored.length;
  }
  return true;
}

/**
 * Judges `rows` (ascending `seq`) one at a time against the profile's accepted record and delivers the readable ones
 * (spec 05 §4). Delivery is split after each row that may carry a `family` fact, and the record is read again, so a row
 * after a carrier is judged by the record it made (a reader added is served, one removed is not). `held` selects the
 * mode: false takes fresh rows and moves the cursor to `upTo` (holding the unlisted ones); true re-judges held rows and
 * releases each one it delivers or finds not for the person. Returns false when the session cannot receive (not the
 * writer, or no family yet), with nothing further done.
 */
async function processRows(db: DeviceDb, profile: Pick<ProfileRow, 'id' | 'person'>, fathom: Fathom, rows: readonly ExchangeRow[], upTo: number, held: boolean, tally: TakeResult, signal?: AbortSignal): Promise<boolean> {
  checkActive(signal);
  let record = latestRecord(fathom);
  if (!record) return false;
  let batch: ExchangeRow[] = [];
  let hold: number[] = [];
  let release: number[] = [];
  const flush = async (cursor: number): Promise<boolean> => {
    checkActive(signal);
    if (!(await deliver(fathom, batch, tally, signal))) return false;
    checkActive(signal);
    await db.advance(profile.id, held ? { release } : { cursor, hold });
    batch = [];
    hold = [];
    release = [];
    return true;
  };
  for (const r of rows) {
    // spec 05 §4: a profile never takes its own rows, nor a replay addressed to another. Held rows were already judged to be for it.
    if (!held && (r.by === profile.id || (r.to !== undefined && r.to !== profile.id))) continue;
    if (r.kind === 'event' && r.tier === LOCAL_CONCERN) {
      // Deliver preceding facts before checking the signed entry reference. Retry a delayed entry or binding from held rows.
      if (!(await flush(r.seq - 1))) return false;
      const result = r.to === profile.id && r.by !== profile.id
        ? await fathom.acceptLocalConcern(r.id, r.wire, signal) : 'discard';
      if (result === 'busy') return false;
      if (result === 'pending') {
        if (!held) { hold.push(r.seq); tally.held++; }
        await db.putSetting(heldJudgedKey(profile.id), null);
      } else {
        if (held) release.push(r.seq);
        if (result === 'discard') tally.dropped++;
      }
      continue;
    }
    // spec 05 §4: the tier comes from the event. A blob row has no event, so its label (the tier of the fact that cites it) stands.
    let tier = r.tier;
    let epoch: string | undefined;
    if (r.kind === 'event') {
      const f = wireFact(r.wire);
      if (!f || f.id !== r.id || f.tier !== r.tier) {
        tally.dropped++;
        if (held) release.push(r.seq);
        continue;
      }
      tier = f.tier;
      epoch = f.epoch;
    }
    const k = readership(record, profile.person, tier, epoch, fathom);
    if (k === 'reads') {
      batch.push(r);
      if (held) release.push(r.seq);
      if (r.kind === 'event' && mayCarryRecord(record, tier)) {
        if (!(await flush(r.seq))) return false;
        const next = latestRecord(fathom);
        if (!next) return false;
        record = next;
        // spec 05 §4: held rows are judged again when the accepted record changes, right away, so a blob held behind a tier this
        // carrier lists reaches the pipeline before the event (later in this chunk) that cites it.
        if (!held) {
          if (!(await rejudgeHeld(db, profile, fathom, tally, signal))) return false;
          const again = latestRecord(fathom);
          if (!again) return false;
          record = again;
        }
      }
    } else if (k === 'unlisted' || k === 'needs-key') {
      // spec 05 §4: held back, not handed over or discarded; judged again when the accepted record changes.
      if (!held) {
        hold.push(r.seq);
        tally.held++;
      }
    } else if (held) {
      release.push(r.seq); // the record lists the tier and the person isn't a reader: nothing more to wait for
    }
  }
  return flush(upTo);
}

/**
 * Judges the profile's held rows again when its accepted record is not the one they were last judged by (spec 05 §4). The
 * record's event id is kept in the device settings; a pass that delivers a carrier changes the record, so passes repeat
 * until it holds still. A row whose exchange row is gone (erased) is released.
 */
async function rejudgeHeld(db: DeviceDb, profile: Pick<ProfileRow, 'id' | 'person'>, fathom: Fathom, tally: TakeResult, signal?: AbortSignal): Promise<boolean> {
  const key = heldJudgedKey(profile.id);
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    checkActive(signal);
    const record = latestRecord(fathom);
    if (!record) return true;
    const seqs = await db.held(profile.id);
    const accessRevision = `${record.eventId}:${fathom.keyAccessRevision}`;
    if (seqs.length === 0 || (await db.setting(key)) === accessRevision) return true;
    let includesConcern = false;
    for (let i = 0; i < seqs.length; ) {
      checkActive(signal);
      const { rows, consumed } = await db.rowsAt(seqs.slice(i, i + TAKE_ROWS), CHUNK_BYTES);
      includesConcern ||= rows.some(r => r.kind === 'event' && r.tier === LOCAL_CONCERN);
      const present = new Set(rows.map((r) => r.seq));
      const gone = seqs.slice(i, i + consumed).filter((s) => !present.has(s));
      if (gone.length > 0) await db.advance(profile.id, { release: gone });
      if (rows.length > 0 && !(await processRows(db, profile, fathom, rows, rows[rows.length - 1]!.seq, true, tally, signal))) return false;
      i += consumed;
    }
    if (`${latestRecord(fathom)?.eventId}:${fathom.keyAccessRevision}` === accessRevision) {
      await db.putSetting(key, includesConcern ? null : accessRevision);
      return true;
    }
  }
  return true; // the record kept changing: the marker stays behind, so the next run goes on
}

/**
 * Takes the rows after the profile's cursor that are for it and hands them to its receive pipeline, blobs first, then
 * advances the cursor as it goes (spec 05 §4). Rows are taken strictly in `seq` order, in chunks of at most 100 rows and
 * `CHUNK_BYTES` (one large blob comes alone), and the cursor moves after each delivered batch, so a reopen never reads a
 * chunk that already went. A row is for the profile when its person reads the row's tier by the profile's accepted family
 * record (04 §1), and it wasn't appended by the profile itself or addressed to another profile; the tier and kind come
 * from the event, and a row whose event disagrees with its labels is dropped and counted. A row whose tier the record
 * doesn't list is held back durably (never discarded) and judged again whenever the accepted record changes, at the end
 * of this call. Rows readable but not openable yet go to the pipeline and park. The cursor stays put (and `complete` is
 * false) when the profile has no family yet or isn't the writer. Usable for another profile whose store and Fathom the
 * caller holds (the guardian draining a child's rows, spec 05 §4 quiet profiles).
 */
export async function takeFor(db: DeviceDb, profile: Pick<ProfileRow, 'id' | 'person'>, fathom: Fathom, signal?: AbortSignal): Promise<TakeResult> {
  const tally: TakeResult = { events: 0, blobs: 0, dropped: 0, held: 0, complete: false };
  // spec 05 §4 one writer: a read-only tab can't receive; the writer tab takes the rows.
  if (!fathom.writable) return tally;
  for (;;) {
    checkActive(signal);
    const row = await db.profile(profile.id);
    if (!row) return tally;
    const chunk = await db.after(row.cursor, TAKE_ROWS, CHUNK_BYTES);
    if (chunk.length === 0) break;
    // no family yet: nothing can be judged, so nothing is passed over
    if (!(await processRows(db, profile, fathom, chunk, chunk[chunk.length - 1]!.seq, false, tally, signal))) return tally;
  }
  if (!(await rejudgeHeld(db, profile, fathom, tally, signal))) return tally;
  tally.complete = true;
  return tally;
}

export interface ReplayResult {
  ok: boolean;
  /**
   * `source-behind`: the source couldn't be brought up to the exchange head, so its store may lack rows the new profile needs.
   * `not-a-source`: spec 05 §4, a replay comes from a guardian's profile or the new profile's own person.
   */
  reason?: 'read-only' | 'no-family' | 'source-behind' | 'not-a-source';
  events: number;
  blobs: number;
  /** True when an earlier call had already finished this target's replay (nothing was sent now). */
  already?: boolean;
  /** True when this call went on from an earlier one that did not finish. */
  resumed?: boolean;
}

/** The replay's record in `fathom-device` settings (spec 05 §4: "a replay is resumable and records when it has finished"). */
interface ReplayMarker {
  state: 'running' | 'done';
  source: string;
  /** Running: the last event (stored time, id) whose rows and blobs were all appended; the next call goes on after it. */
  after?: { at: number; id: string };
  events: number;
  blobs: number;
}

/** What the replay for this target has done: null when it never started (spec 05 §4; Task 9 re-runs a replay that is `running`). */
export async function replayState(db: DeviceDb, target: string): Promise<ReplayMarker | null> {
  const raw = await db.setting(replayKey(target));
  if (raw === null) return null;
  try {
    const m = JSON.parse(raw) as Partial<ReplayMarker>;
    if ((m.state === 'running' || m.state === 'done') && typeof m.source === 'string') return { state: m.state, source: m.source, ...(m.after ? { after: m.after } : {}), events: m.events ?? 0, blobs: m.blobs ?? 0 };
  } catch {
    // Unreadable: treat it as never started; duplicates are harmless.
  }
  return null;
}

/**
 * Seeds a new profile from a profile that holds its data (spec 05 §4 "a new profile starts by taking a replay"): every
 * kind-4460 event the source holds, parked ones included, under a tier the target's person reads by the SOURCE's accepted
 * record, with the blobs those events cite, blobs first, as rows addressed to the target alone (`to`), so no other profile
 * takes them. The source must be a guardian's profile or the target's own person. The target takes them on its next
 * `takeFor`. The new profile's cursor was set to the exchange head when it was added; the source is first brought up to
 * that head, so the replay plus the rows after the head cover everything. The target's own facts are left out.
 *
 * Resumable: events go in (stored time, id) order, rows in byte-bounded batches, and after each batch the marker in the
 * device settings names the last event fully appended. A call after a crash goes on from there (a batch sent but not yet
 * marked is sent again; duplicates are harmless, and `hasBlob` skips blobs). Finished: the marker says `done` and a later
 * call sends nothing.
 */
export async function replayTo(
  db: DeviceDb,
  args: { target: Pick<ProfileRow, 'id' | 'person' | 'device'>; source: Pick<ProfileRow, 'id' | 'person'>; sourceFathom: Fathom; sourceStore: Store; targetAccess?: EpochAccess; /** Explicit new grant: replay again even if the initial profile seed finished. */ force?: boolean; signal?: AbortSignal },
): Promise<ReplayResult> {
  const { target, source, sourceFathom, sourceStore, signal } = args;
  checkActive(signal);
  const none = { events: 0, blobs: 0 };
  const marker = await replayState(db, target.id);
  if (marker?.state === 'done' && !args.force) return { ok: true, already: true, events: 0, blobs: 0 };
  if (!sourceFathom.writable) return { ok: false, reason: 'read-only', ...none };
  // spec 05 §4: judged by the source's accepted record, never one the caller hands in.
  const record = latestRecord(sourceFathom);
  if (!record) return { ok: false, reason: 'no-family', ...none };
  if (source.person !== target.person && recordRole(record, source.person) !== 'guardian') return { ok: false, reason: 'not-a-source', ...none };
  const head = await db.head();
  await takeFor(db, source, sourceFathom, signal);
  const caughtUp = await db.profile(source.id);
  if (!caughtUp || caughtUp.cursor < head) return { ok: false, reason: 'source-behind', ...none };

  // The source's accepted record may have moved while it caught up; judge by the one it has now.
  const judged = latestRecord(sourceFathom) ?? record;
  checkActive(signal);
  const { events, parked } = await sourceStore.readAll();
  checkActive(signal);
  const items: { id: string; wire: string; tier: string; at: number }[] = [];
  const seenIds = new Set<string>();
  // spec 05 §4: kind-4460 facts only (a gift wrap never crosses profiles), under a tier the target's person reads.
  for (const e of events) {
    if (e.kind !== KIND_FACT || e.author === target.device || seenIds.has(e.id)) continue;
    const f = wireFact(e.wire);
    if (!f || f.id !== e.id || readership(judged, target.person, f.tier, f.epoch, args.targetAccess) !== 'reads') continue;
    seenIds.add(e.id);
    items.push({ id: e.id, wire: e.wire, tier: f.tier, at: e.storedAt });
  }
  // spec 05 §4: parked facts are included (refused, waiting for a binding or a key): the source may accept them later and the target would never be sent them.
  for (const p of parked) {
    if (p.author === target.device || seenIds.has(p.id)) continue;
    const f = wireFact(p.wire);
    if (!f || f.id !== p.id || readership(judged, target.person, f.tier, f.epoch, args.targetAccess) !== 'reads') continue;
    seenIds.add(p.id);
    items.push({ id: p.id, wire: p.wire, tier: f.tier, at: p.since });
  }
  items.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));

  const resumed = !args.force && marker?.state === 'running' && marker.source === source.id;
  const from = resumed ? marker.after : undefined;
  let nEvents = resumed ? marker.events : 0;
  let nBlobs = resumed ? marker.blobs : 0;
  const save = (state: ReplayMarker['state'], after?: { at: number; id: string }): Promise<void> =>
    db.putSetting(replayKey(target.id), JSON.stringify({ state, source: source.id, ...(after ? { after } : {}), events: nEvents, blobs: nBlobs } satisfies ReplayMarker));
  const out = new Appender<{ at: number; id: string }>(db, CHUNK_BYTES, (mark) => save('running', mark));
  const seen = new Set<string>();
  for (const it of items) {
    checkActive(signal);
    if (from && (it.at < from.at || (it.at === from.at && it.id <= from.id))) continue;
    for await (const b of blobRowsFor(db, sourceFathom, [it], seen, source.id, target.id)) {
      checkActive(signal);
      await out.push(b);
      nBlobs++;
    }
    checkActive(signal);
    await out.push(eventRow(it.id, it.wire, it.tier, source.id, target.id), { at: it.at, id: it.id });
    nEvents++;
  }
  checkActive(signal);
  await out.flush();
  checkActive(signal);
  await save('done');
  return { ok: true, events: nEvents - (resumed ? marker.events : 0), blobs: nBlobs - (resumed ? marker.blobs : 0), ...(resumed ? { resumed: true } : {}) };
}

/**
 * Deletes every row all profiles have passed, except the rows some profile holds back (spec 05 §4: "a row is deleted once
 * every profile's cursor has passed it"; "held rows count against pruning": a held row pins only itself). With no profiles
 * registered it deletes nothing. A tier the record never lists therefore keeps its own rows until the profile is removed
 * (decided with the spec: no age limit), while the rows around them still go.
 */
export async function prune(db: DeviceDb): Promise<number> {
  const profiles = await db.profiles();
  if (profiles.length === 0) return 0;
  let through = Infinity;
  const held = new Set<number>();
  for (const p of profiles) {
    through = Math.min(through, p.cursor);
    for (const s of await db.held(p.id)) held.add(s);
  }
  return db.deleteThrough(through, held);
}

export interface ExchangeStats {
  rows: number;
  bytes: number;
  /** The `seq` of the oldest row, null when the exchange is empty. */
  oldest: number | null;
  /** The profile keeping the oldest row from being pruned, and why; null when the oldest row is free to go (pruning is due) or there are no rows. */
  holder: { profile: string; why: 'cursor' | 'held'; seq: number } | null;
  /** Each profile's cursor and how many rows it holds back. */
  profiles: { profile: string; cursor: number; held: number }[];
}

/**
 * The exchange's size and which profile holds it back (spec 05 §4: "Settings shows the exchange's size and which profile
 * is holding it back"). A profile holds the oldest row when its cursor hasn't passed it (it is quiet or far behind) or
 * when it holds that row (or an older one) back.
 */
export async function exchangeStats(db: DeviceDb): Promise<ExchangeStats> {
  const size = await db.exchangeSize();
  const profiles: ExchangeStats['profiles'] = [];
  let holder: ExchangeStats['holder'] = null;
  let best = Infinity;
  for (const p of await db.profiles()) {
    const held = await db.held(p.id);
    profiles.push({ profile: p.id, cursor: p.cursor, held: held.length });
    const heldFirst = held[0];
    const heldPins = heldFirst !== undefined && heldFirst <= p.cursor;
    const pin = heldPins ? heldFirst : p.cursor + 1;
    if (pin < best) {
      best = pin;
      holder = { profile: p.id, why: heldPins ? 'held' : 'cursor', seq: pin };
    }
  }
  if (size.oldest === null || best > size.oldest) holder = null;
  return { ...size, holder, profiles };
}

/**
 * On open (spec 05 §4, decided here; M2 plan "Task 2 review rulings"): deletes the exchange event rows whose id is in the
 * profile's event barrier and the blob rows whose hash is in its blob barrier, never across the two. `onErased` can't
 * announce the erasure in the opening settle, and a crash can lose a callback, so the barrier itself is the source.
 */
export async function pruneBarrier(db: DeviceDb, store: Store): Promise<number> {
  const rows = await store.deletedRows();
  return db.deleteIds({
    events: rows.filter((r) => r.type === 'event').map((r) => r.id),
    blobs: rows.filter((r) => r.type === 'blob').map((r) => r.id),
  });
}

/** While running (spec 05 §4, §7): when this profile erases ids, the matching exchange rows go too. A failure here is caught up by `pruneBarrier` on the next open. */
export function watchErasure(db: DeviceDb, fathom: Fathom, onError?: (e: unknown) => void): () => void {
  return fathom.onErased((erased) => {
    db.deleteIds(erased).catch((e: unknown) => onError?.(e));
  });
}

export interface ExchangeRunner {
  /** Resolves when no run is pending or in progress (for tests and for a clean close). */
  settled(): Promise<void>;
  /** Schedules a run; runs requested while one is in progress coalesce into one more. */
  kick(): void;
  stop(): Promise<void>;
}

/**
 * The profile's exchange runtime (spec 05 §4): on open it prunes by the barrier, appends what it missed, takes what is
 * waiting and prunes; then it repeats whenever its own snapshot changes (a commit: publish) or another profile or tab
 * appends (take), and prunes by `onErased` while running. Runs are serialised and coalesced.
 */
export function startExchange(db: DeviceDb, profile: Pick<ProfileRow, 'id' | 'person'>, fathom: Fathom, store: Store, onError?: (e: unknown) => void): ExchangeRunner {
  let running: Promise<void> | null = null;
  let dirty = false;
  let stopped = false;
  let opened = false;
  const cycle = async (): Promise<void> => {
    await publishOwn(db, profile, fathom, store);
    await takeFor(db, profile, fathom);
    await prune(db);
  };
  const report = (e: unknown): void => {
    try {
      onError?.(e);
    } catch {
      // The reporter's own failure must not wedge the runner.
    }
  };
  const loop = async (): Promise<void> => {
    try {
      if (!opened) {
        opened = true;
        try {
          await pruneBarrier(db, store);
        } catch (e) {
          report(e);
        }
      }
      while (dirty && !stopped) {
        dirty = false;
        try {
          await cycle();
        } catch (e) {
          report(e);
        }
      }
    } finally {
      running = null; // synchronous after the last `dirty` check, so a kick can't fall between the two
    }
  };
  const kick = (): void => {
    if (stopped) return;
    dirty = true;
    running ??= loop();
  };
  const offs = [fathom.subscribe(kick), db.onAppend(kick), watchErasure(db, fathom, onError)];
  kick();
  return {
    settled: async () => {
      while (running) await running;
    },
    kick,
    stop: async () => {
      stopped = true;
      for (const off of offs) off();
      while (running) await running;
    },
  };
}
