import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { allowedSigners } from '../family/record';
import { batchCovers, verifyChain } from '../batches/batch';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { insecureSeededRng } from '../ports';
import type { OpenResult } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import type { FactStatus } from '../model/ledger';
import { itemKey } from '../model/model';
import { memoryStore } from '../store/memory';
import type { BlobRow, EventRow, OutboxRow, ParkedRow, Store } from '../store/store';
import { applyDeletions, liftBarrier } from './deletion';
import { admit } from './receive';
import { rebuild, type Snapshot } from './rebuild';
import { shuffled } from '../../../../test/shuffle';

type Scenario = ReturnType<typeof scenario>;

const ITEM = '20'.repeat(16);
const OTHER = '21'.repeat(16);
const NOW = 1_800_000_000;
// A valid media reference (spec 06 §4): the id is made from the name, the key is a placeholder.
const mref = (name: string, type: 'photo' | 'audio' | 'video', sha256: string, extra: Record<string, unknown> = {}) => ({
  media_id: [...name].map((c) => c.charCodeAt(0).toString(16)).join('').padEnd(32, '0'),
  type,
  mime: 'application/octet-stream',
  size: 1,
  sha256,
  key: '11'.repeat(32),
  ...extra,
});
const sha = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

/** A stored row; `storedAt` 0 is long before NOW, so a confirmed, creator-free cause is settled (spec 05 §7). */
function eventRow(ev: VerifiedEvent, storedAt = 0): EventRow {
  const tags = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt };
}

const blobRow = (sha256: string): BlobRow => ({ sha256, bytes: new Uint8Array([1, 2, 3]), servers: {} });
const outboxRow = (type: 'event' | 'blob', ref: string): OutboxRow => ({ id: `${type}:${ref}`, type, ref, relays: { 'wss://r': { state: 'pending', attempts: 0, nextAt: null } }, createdAt: 0 });

function snapshotOf(s: Scenario, events: readonly VerifiedEvent[]): Promise<Snapshot | null> {
  return rebuild({ removals: [],
    events,
    seedRecords: s.fx.recordEvents,
    anchor: s.fx.people.mum.pubkey,
    familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }),
    caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() },
  });
}

/** Everything the store holds as verified events (events and parked), for a rebuild. */
async function stored(store: Store): Promise<VerifiedEvent[]> {
  const rows: { wire: string }[] = [...(await store.events()), ...(await store.parked())];
  return rows.map((r) => verifySignedEvent(parseWire(r.wire))!);
}

/** A memory store holding every scenario event, the given parked rows, blobs and outbox rows. */
async function load(s: Scenario, extra: { parked?: ParkedRow[]; blobs?: string[]; outbox?: OutboxRow[]; events?: readonly VerifiedEvent[]; storedAt?: ReadonlyMap<string, number> } = {}): Promise<Store> {
  const store = memoryStore();
  await store.commit({
    events: { put: (extra.events ?? s.events).map((ev) => eventRow(ev, extra.storedAt?.get(ev.id) ?? 0)) },
    parked: { put: extra.parked ?? [] },
    blobs: { put: (extra.blobs ?? []).map(blobRow) },
    outbox: { put: extra.outbox ?? [] },
  });
  return store;
}

async function run(s: Scenario, store: Store) {
  const snapshot = (await snapshotOf(s, await stored(store)))!;
  const write = applyDeletions({ snapshot, rows: await store.events(), parked: await store.parked(), blobHashes: await store.blobHashes(), outbox: await store.outbox(), now: NOW });
  return { snapshot, write };
}

/** The visible model: every item with a folded state that is not tombstoned. (An accepted lone tombstone folds to a tombstoned state: not visible.) */
function visible(snap: Snapshot): [string, string][] {
  return [...snap.model.items.values()].filter((i) => i.result.state !== null && !i.result.state.tombstoned).map((i) => [i.key, JSON.stringify(i.result.state)] as [string, string]).sort(([a], [b]) => (a < b ? -1 : 1));
}

describe('applyDeletions (spec 05 §7)', () => {
  it('writes nothing when nothing is deleted', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    const store = await load(s, { blobs: [sha(1)] });
    const { snapshot, write } = await run(s, store);
    expect(snapshot.model.deleted.size).toBe(0);
    expect(write).toEqual({});
  });

  it('a tombstoned to-do: the create and edits go, the tombstone stays, the barrier keeps author and counter, and the visible model is unchanged', async () => {
    const s = scenario();
    s.standardFamily();
    const keep = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: OTHER, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'keep me' } });
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'edit', set: { text: 'oat milk' } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone'); // confirms the tombstone (spec 05 §7 condition 1)
    const store = await load(s, { outbox: [outboxRow('event', c.id), outboxRow('event', e.id), outboxRow('event', t.id), outboxRow('event', keep.id)] });
    const { snapshot, write } = await run(s, store);

    expect([...snapshot.model.deleted].sort()).toEqual([c.id, e.id].sort());
    expect(snapshot.model.deletedBy).toEqual(new Map([[c.id, t.id], [e.id, t.id]]));
    expect(write.events?.del).toEqual([c.id, e.id].sort());
    expect(write.outbox?.del).toEqual([`event:${c.id}`, `event:${e.id}`].sort());
    const counterOf = (ev: VerifiedEvent) => readFactTags(ev)!.counter;
    // spec 05 §7: each row also records the erased fact's `l` and its cause.
    expect(write.deleted?.put).toEqual(
      [c, e].map((ev) => ({ id: ev.id, type: 'event', author: s.fx.devices.mumPhone.pubkey, c: counterOf(ev), l: snapshot.ledger.facts.get(ev.id)!.l, cause: t.id, at: NOW })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect(write.parked).toBeUndefined();
    expect(write.blobs).toBeUndefined();

    await store.commit(write);
    const left = new Set((await store.events()).map((r) => r.id));
    expect(left.has(t.id)).toBe(true);
    expect(left.has(keep.id)).toBe(true);
    expect(left.has(c.id) || left.has(e.id)).toBe(false);
    expect((await store.outbox()).map((o) => o.ref).sort()).toEqual([keep.id, t.id].sort());
    expect(await store.deletedIds([c.id, e.id, t.id, keep.id])).toEqual(new Set([c.id, e.id]));

    // The invariant: the visible model is the same after the physical deletion and a rebuild, and a second pass has nothing to do.
    const after = (await snapshotOf(s, await stored(store)))!;
    expect(visible(after)).toEqual(visible(snapshot));
    const keys = visible(after).map(([k]) => k);
    expect(keys).toContain(itemKey(s.fx.people.mum.pubkey, OTHER, 'todo'));
    expect(keys).not.toContain(itemKey(s.fx.people.mum.pubkey, ITEM, 'todo'));
    expect(after.model.deleted.size).toBe(0);
    expect(applyDeletions({ snapshot: after, rows: await store.events(), parked: await store.parked(), blobHashes: [], outbox: await store.outbox(), now: NOW })).toEqual({});
  });

  it('a purged re-issue: the old facts go, the item lives on unchanged', async () => {
    const s = scenario();
    s.standardFamily();
    const old = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
    const oldEdit = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'older still' } });
    const reissue = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'moved' } });
    const purge = s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '22'.repeat(16), op: 'create', set: { item: ITEM, ids: [old.id, oldEdit.id] } });
    s.batch('mumPhone'); // confirms the purge (spec 05 §7: purges settle like tombstones)
    const store = await load(s);
    const { snapshot, write } = await run(s, store);

    expect([...snapshot.model.deleted].sort()).toEqual([old.id, oldEdit.id].sort());
    expect(snapshot.model.deletedBy).toEqual(new Map([[old.id, purge.id], [oldEdit.id, purge.id]]));
    expect(write.events?.del).toEqual([old.id, oldEdit.id].sort());
    expect(write.deleted?.put?.every((r) => r.type === 'event' && r.author === s.fx.devices.mumPhone.pubkey && r.at === NOW)).toBe(true);

    await store.commit(write);
    const left = new Set((await store.events()).map((r) => r.id));
    expect(left.has(reissue.id) && left.has(purge.id)).toBe(true);
    const after = (await snapshotOf(s, await stored(store)))!;
    expect(visible(after)).toEqual(visible(snapshot));
    expect(after.model.items.get(itemKey(s.fx.people.mum.pubkey, ITEM, 'entry'))?.result.state?.fields.text).toBe('moved');
    expect(after.model.deleted.size).toBe(0);
  });

  it('an entry with media: an edit keeps the same blob, so the blob survives; a dropped poster goes with its facts', async () => {
    const s = scenario();
    s.standardFamily();
    const photo = sha(0xa1);
    const video = sha(0xa2);
    const poster = sha(0xa3);
    const stay = sha(0xa4);
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'trip', media: [mref('m1', 'photo', photo), mref('m2', 'video', video, { poster: mref('m2p', 'photo', poster) })] } });
    // The edit re-lists the photo (same blob) and drops the video.
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { media: [mref('m1', 'photo', photo)] } });
    const other = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('m9', 'photo', stay)] } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'tombstone' });
    s.batch('mumPhone');
    void other;
    // First, only the first entry is touched: nothing is deleted while it lives, and the blobs all stay.
    const live = await load(s, { events: s.events.filter((e) => e.id !== t.id), blobs: [photo, video, poster, stay] });
    const first = await run(s, live);
    expect(first.snapshot.model.deleted.size).toBe(0);
    expect(first.write).toEqual({});

    // Now tombstone OTHER: its blob goes (nothing else references it); ITEM's blobs stay.
    const store = await load(s, { blobs: [photo, video, poster, stay], outbox: [outboxRow('blob', stay), outboxRow('blob', photo)] });
    const { snapshot, write } = await run(s, store);
    expect(write.blobs?.del).toEqual([stay]);
    expect(write.deleted?.put?.filter((r) => r.type === 'blob')).toEqual([{ id: stay, type: 'blob', author: null, c: null, l: null, cause: t.id, at: NOW }]);
    expect(write.outbox?.del).toContain(`blob:${stay}`);
    expect(write.outbox?.del).not.toContain(`blob:${photo}`);
    await store.commit(write);
    expect(new Set(await store.blobHashes())).toEqual(new Set([photo, video, poster]));
    expect(c.id).toBeDefined();
    const after = (await snapshotOf(s, await stored(store)))!;
    expect(visible(after)).toEqual(visible(snapshot));
  });

  it('bars the media hashes of an erased entry that were never held, a video\'s poster included, and keeps one a live fact still cites (spec 05 §7)', async () => {
    const s = scenario();
    s.standardFamily();
    const photo = sha(0xc1);
    const video = sha(0xc2);
    const poster = sha(0xc3);
    const shared = sha(0xc4);
    const held = sha(0xc5);
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('m1', 'photo', photo), mref('m2', 'video', video, { poster: mref('m2p', 'photo', poster) }), mref('m3', 'photo', shared), mref('m4', 'photo', held)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('m5', 'photo', shared)] } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const store = await load(s, { blobs: [held], outbox: [outboxRow('blob', photo)] });
    const { write } = await run(s, store);
    const barred = write.deleted?.put?.filter((r) => r.type === 'blob') ?? [];
    expect(barred.map((r) => r.id)).toEqual([photo, video, poster, held].sort());
    expect(barred.every((r) => r.cause === t.id && r.author === null)).toBe(true);
    // Only the blob that is actually held is removed from `blobs`; an outbox row naming an unheld hash goes too.
    expect(write.blobs?.del).toEqual([held]);
    expect(write.outbox?.del).toContain(`blob:${photo}`);
  });

  it('a blob goes only when no remaining accepted fact references it: a purged create whose blob the re-issue reuses stays', async () => {
    const s = scenario();
    s.standardFamily();
    const shared = sha(0xb1);
    const gone = sha(0xb2);
    const old = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('a', 'photo', shared), mref('b', 'photo', gone)] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('a', 'photo', shared)] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '22'.repeat(16), op: 'create', set: { item: ITEM, ids: [old.id] } });
    s.batch('mumPhone');
    const store = await load(s, { blobs: [shared, gone, sha(0xb3)] });
    const { write } = await run(s, store);
    expect(write.blobs?.del).toEqual([gone]); // the untouched, unreferenced blob 0xb3 is not ours to delete here
  });

  it('removes a deleted id that sits in parked, with its counter read from the wire', async () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const parkedRow: ParkedRow = { id: c.id, wire: wireJson(c), author: c.pubkey, reason: 'parked:no-key', since: 0, nextRetry: null };
    const store = await load(s, { events: s.events.filter((e) => e.id !== c.id), parked: [parkedRow], outbox: [outboxRow('event', c.id)] });
    // The tombstone alone does not delete the create, so give the model the create through the events set and keep the row in parked.
    const snapshot = (await snapshotOf(s, s.events))!;
    const write = applyDeletions({ snapshot, rows: await store.events(), parked: await store.parked(), blobHashes: [], outbox: await store.outbox(), now: NOW });
    expect(write.parked?.del).toEqual([c.id]);
    expect(write.events).toBeUndefined();
    expect(write.outbox?.del).toEqual([`event:${c.id}`]);
    expect(write.deleted?.put).toEqual([{ id: c.id, type: 'event', author: c.pubkey, c: readFactTags(c)!.counter, l: snapshot.ledger.facts.get(c.id)!.l, cause: t.id, at: NOW }]);
  });

  it('ignores deleted ids it does not hold, and is pure', async () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const snapshot = (await snapshotOf(s, s.events))!;
    expect(snapshot.model.deleted.has(c.id)).toBe(true);
    const rows = s.events.filter((e) => e.id !== c.id).map(eventRow);
    const before = JSON.stringify(rows);
    expect(applyDeletions({ snapshot, rows, parked: [], blobHashes: [], outbox: [], now: NOW })).toEqual({});
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe('the barrier after deletion', () => {
  it('a received copy of a deleted id is dropped by admit, even though it verifies', async () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const store = await load(s);
    const { write } = await run(s, store);
    await store.commit(write);
    const deleted = await store.deletedIds(s.events.map((e) => e.id));
    expect(deleted.has(c.id)).toBe(true);
    const wire = parseWire(wireJson(c));
    const { admitted, result } = admit([wire], { deleted, known: new Set((await store.events()).map((r) => r.id)), addressees: new Set(), verify: new Set<string>() });
    expect(admitted).toEqual([]);
    expect(result.dropped).toEqual([{ id: c.id, reason: 'deleted' }]);
  });

  it('batches still verify and still cover the deleted facts (spec 03 §2)', async () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'edit', set: { text: 'oat milk' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone'); // covers everything so far, including the facts about to be deleted
    const store = await load(s);
    const { write } = await run(s, store);
    expect(write.events?.del).toEqual([c.id, e.id].sort());
    await store.commit(write);

    const dev = s.fx.devices.mumPhone.pubkey;
    const mum = s.fx.people.mum.pubkey;
    const after = (await snapshotOf(s, await stored(store)))!;
    const batches = after.ledger.chainFor(dev, mum);
    expect(batches.length).toBe(2);
    expect(verifyChain(dev, batches, allowedSigners(after.records[after.records.length - 1]!, mum))).toMatchObject({ gapAt: null, forks: [] });
    expect(batches[1]!.n).toBe(2);

    // The barrier rows keep id, author and counter, which is all batchCovers needs.
    expect((await store.deletedIds([c.id, e.id])).size).toBe(2);
    const covering = batches[1]!;
    for (const ev of [c, e]) {
      const counter = readFactTags(ev)!.counter;
      expect(batchCovers(covering, { id: ev.id, author: dev, counter })).toBe(true);
    }
  });
});

describe('a create that arrives after physical deletion (spec 06 §3: a tombstone ends its item even without a held create)', () => {
  function setup() {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone'); // confirms the tombstone, so it settles; the late create stays unbatched
    const late = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk again' } });
    return { s, c, t, late, key: itemKey(s.fx.people.mum.pubkey, ITEM, 'todo') };
  }

  /** The whole model in a comparable form: every item's fold result and the deleted set. */
  function full(snap: Snapshot): unknown {
    const items = [...snap.model.items.values()].map((i) => ({ key: i.key, state: i.result.state, held: i.result.held, refused: i.result.refused, ignored: i.result.ignored }));
    return { items, deleted: [...snap.model.deleted].sort() };
  }

  it('the visible model equals that of a device that never deleted, and of one that only got the tombstone and the late create', async () => {
    const { s, c, t, late, key } = setup();
    // Device A never deleted anything.
    const never = (await snapshotOf(s, s.events))!;
    expect(never.model.items.get(key)?.result).toMatchObject({ state: { tombstoned: true }, ignored: [late.id] });

    // Device B held the create and the tombstone, deleted physically, then received the late create.
    const store = await load(s, { events: s.events.filter((e) => e.id !== late.id) });
    const { write } = await run(s, store);
    expect(write.events?.del).toEqual([c.id]);
    await store.commit(write);
    expect((await store.deletedIds([late.id])).size).toBe(0);
    await store.commit({ events: { put: [eventRow(late)] } });
    const deletedThenLate = (await snapshotOf(s, await stored(store)))!;
    expect(deletedThenLate.model.items.get(key)?.result).toMatchObject({ state: { tombstoned: true, factIds: [t.id] }, ignored: [late.id], held: [], refused: [] });
    expect([...deletedThenLate.model.deleted]).toEqual([late.id]);

    // Device C only ever received the tombstone and the late create.
    const onlyLater = (await snapshotOf(s, s.events.filter((e) => e.id !== c.id)))!;
    expect(onlyLater.model.items.get(key)?.result.state?.tombstoned).toBe(true);

    expect(visible(deletedThenLate)).toEqual(visible(never));
    expect(visible(onlyLater)).toEqual(visible(never));
    expect(visible(never).map(([k]) => k)).not.toContain(key);

    // A second pass on B removes the ignored late create; the visible model still does not move.
    const second = await run(s, store);
    expect(second.write.events?.del).toEqual([late.id]);
    await store.commit(second.write);
    expect(visible((await snapshotOf(s, await stored(store)))!)).toEqual(visible(never));
  });

  it('the tombstone and the late create give the same model in any order', async () => {
    const { s, c } = setup();
    const events = s.events.filter((e) => e.id !== c.id);
    const models = await Promise.all(['a', 'b', 'c'].map(async (seed) => full((await snapshotOf(s, shuffled(events, `lone-tombstone-${seed}`)))!)));
    expect(models[1]).toEqual(models[0]);
    expect(models[2]).toEqual(models[0]);
    const all = await Promise.all(['a', 'b', 'c'].map(async (seed) => full((await snapshotOf(s, shuffled(s.events, `with-create-${seed}`)))!)));
    expect(all[1]).toEqual(all[0]);
    expect(all[2]).toEqual(all[0]);
  });
});

describe('erasing waits until the cause settles (spec 05 §7: confirmed, creator-free, held 7 days)', () => {
  const SAM_TODO = (s: Scenario) => itemKey(s.fx.people.sam.pubkey, ITEM, 'todo');

  /** The whole model in a comparable form, as above. */
  function full(snap: Snapshot): unknown {
    const items = [...snap.model.items.values()].map((i) => ({ key: i.key, state: i.result.state, held: i.result.held, refused: i.result.refused, ignored: i.result.ignored }));
    return { items, deleted: [...snap.model.deleted].sort() };
  }

  it("repro 1: a child's tombstone on their to-do, then a guardian's create and edit arrive: nothing is erased and every device agrees", async () => {
    const s = scenario();
    s.standardFamily();
    const c1 = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, text: 'feed cat' } });
    const k = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tick' });
    const t = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('samPhone'); // the child's tombstone is confirmed and old: only condition 2 holds it back
    const g = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, text: 'feed the cat' } });
    const e = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'edit', set: { text: 'feed the cat twice' } });
    const later = new Set([g.id, e.id]);

    // Device B holds c1, k and t: the item is hidden, but the child's tombstone never settles.
    const store = await load(s, { events: s.events.filter((ev) => !later.has(ev.id)) });
    const { snapshot, write } = await run(s, store);
    expect(snapshot.ledger.facts.get(t.id)!.batchN).not.toBeNull();
    expect(snapshot.model.deletedBy).toEqual(new Map([[c1.id, t.id], [k.id, t.id]]));
    expect(visible(snapshot).map(([key]) => key)).not.toContain(SAM_TODO(s));
    expect(write).toEqual({});

    // Then g and e arrive: the guardian's create overturns the child's tombstone.
    await store.commit({ events: { put: [g, e].map((ev) => eventRow(ev)) } });
    const b = (await snapshotOf(s, await stored(store)))!;
    const never = (await snapshotOf(s, s.events))!;
    expect(full(b)).toEqual(full(never));
    expect(never.model.items.get(SAM_TODO(s))?.result.state).toMatchObject({ tombstoned: false, done: true, fields: { text: 'feed the cat twice' } });
    expect(never.model.items.get(SAM_TODO(s))?.result.refused.map((r) => r.id)).toEqual([t.id]);
    expect(applyDeletions({ snapshot: b, rows: await store.events(), parked: [], blobHashes: [], outbox: [], now: NOW })).toEqual({});
  });

  it("repro 2: c1, the child's tombstone and a guardian's edit, then the guardian's create: the edit is not lost", async () => {
    const s = scenario();
    s.standardFamily();
    const c1 = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, text: 'feed cat' } });
    const t = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('samPhone');
    // The create sorts before the edit but reaches device B last.
    const g = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, text: 'feed the cat' } });
    const e = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'edit', set: { text: 'feed the cat twice' } });

    const store = await load(s, { events: s.events.filter((ev) => ev.id !== g.id) });
    const { snapshot, write } = await run(s, store);
    expect(snapshot.model.deletedBy).toEqual(new Map([[c1.id, t.id], [e.id, t.id]]));
    expect(write).toEqual({});

    await store.commit({ events: { put: [eventRow(g)] } });
    const b = (await snapshotOf(s, await stored(store)))!;
    const never = (await snapshotOf(s, s.events))!;
    expect(full(b)).toEqual(full(never));
    expect(never.model.items.get(SAM_TODO(s))?.result.state).toMatchObject({ tombstoned: false, fields: { text: 'feed the cat twice' } });
    expect(never.model.deleted.size).toBe(0);
  });

  function guardianTombstone(batched: boolean) {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, text: 'feed cat' } });
    const t = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tombstone' });
    if (batched) s.batch('mumPhone');
    return { s, c, t };
  }

  it("a guardian's confirmed tombstone on a child's to-do, held 7 days, erases; the visible model does not move", async () => {
    const { s, c, t } = guardianTombstone(true);
    const store = await load(s, { storedAt: new Map([[t.id, NOW - 7 * 86_400]]) }); // exactly 7 days: settled
    const { snapshot, write } = await run(s, store);
    expect(snapshot.ledger.facts.get(t.id)!.batchN).not.toBeNull();
    expect(write.events?.del).toEqual([c.id]);
    await store.commit(write);
    const after = (await snapshotOf(s, await stored(store)))!;
    expect(visible(after)).toEqual(visible(snapshot));
    expect(after.model.items.get(SAM_TODO(s))?.result.state?.tombstoned).toBe(true);
  });

  it('the same tombstone held a second under 7 days is kept, and so is an unbatched one', async () => {
    const young = guardianTombstone(true);
    const store = await load(young.s, { storedAt: new Map([[young.t.id, NOW - 7 * 86_400 + 1]]) });
    const r = await run(young.s, store);
    expect(r.snapshot.model.deleted.has(young.c.id)).toBe(true); // hidden at once
    expect(r.write).toEqual({});

    const unbatched = guardianTombstone(false);
    const u = await run(unbatched.s, await load(unbatched.s));
    expect(u.snapshot.ledger.facts.get(unbatched.t.id)!.batchN).toBeNull();
    expect(u.snapshot.model.deleted.has(unbatched.c.id)).toBe(true);
    expect(u.write).toEqual({});
  });

  it('a cause the device does not hold in events is not settled', async () => {
    const { s, t } = guardianTombstone(true);
    const snapshot = (await snapshotOf(s, s.events))!;
    const rows = s.events.filter((ev) => ev.id !== t.id).map((ev) => eventRow(ev));
    expect(applyDeletions({ snapshot, rows, parked: [], blobHashes: [], outbox: [], now: NOW })).toEqual({});
  });

  it('a purge settles by the same rule: unbatched or young is kept, confirmed and old is erased', async () => {
    function purged(batched: boolean) {
      const s = scenario();
      s.standardFamily();
      const old = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'old' } });
      s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'moved' } });
      const purge = s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '22'.repeat(16), op: 'create', set: { item: ITEM, ids: [old.id] } });
      if (batched) s.batch('mumPhone');
      return { s, old, purge };
    }
    const u = purged(false);
    const ur = await run(u.s, await load(u.s));
    expect(ur.snapshot.model.deletedBy).toEqual(new Map([[u.old.id, u.purge.id]]));
    expect(ur.write).toEqual({});

    const b = purged(true);
    const young = await run(b.s, await load(b.s, { storedAt: new Map([[b.purge.id, NOW - 86_400]]) }));
    expect(young.write).toEqual({});
    const settled = await run(b.s, await load(b.s));
    expect(settled.write.events?.del).toEqual([b.old.id]);
  });

  // spec 05 §7: only facts that opened can reference a blob; a row with no key has no media key either.
  it('a parked row the device cannot open no longer keeps a blob; one that opened, whatever its status, does', async () => {
    const s = scenario();
    s.standardFamily();
    const stay = sha(0xc1);
    const media = { date: '2026-01-01', mode: 'write', media: [mref('m', 'photo', stay)] };
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: media });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const snapshot = (await snapshotOf(s, s.events))!;
    const rows = s.events.map((ev) => eventRow(ev));
    const unreadable: ParkedRow = { id: 'ee'.repeat(32), wire: '{}', author: s.fx.devices.dadPhone.pubkey, reason: 'parked:no-key', since: 0, nextRetry: null };

    const without = applyDeletions({ snapshot, rows, parked: [], blobHashes: [stay], outbox: [], now: NOW });
    expect(without.blobs?.del).toEqual([stay]);
    const withParked = applyDeletions({ snapshot, rows, parked: [unreadable], blobHashes: [stay], outbox: [outboxRow('blob', stay)], now: NOW });
    expect(withParked).toEqual({ ...without, outbox: { del: [`blob:${stay}`] } });

    // A fact from a device bound to no one opens, parks as unknown-device, and still references the blob: it stays.
    const stranger = newDeviceKey(insecureSeededRng('m6-stranger'));
    const waiting = s.fx.sealWith(stranger, 'mum', 'private', { l: '999999', type: 'entry', item: OTHER, op: 'create', set: media }, 1);
    const snap2 = (await snapshotOf(s, [...s.events, waiting]))!;
    expect(snap2.ledger.status.get(waiting.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
    const parkedWaiting: ParkedRow = { id: waiting.id, wire: wireJson(waiting), author: stranger.pubkey, reason: 'parked:unknown-device', since: 0, nextRetry: null };
    const kept = applyDeletions({ snapshot: snap2, rows, parked: [parkedWaiting, unreadable], blobHashes: [stay], outbox: [], now: NOW });
    expect(kept.blobs).toBeUndefined();
    expect(kept.events?.del).toEqual(without.events?.del);
  });

  it("a child's device holding a sibling's no-key rows still erases an erased item's blob", async () => {
    const s = scenario();
    s.standardFamily();
    const photo = sha(0xc2);
    const { ada } = s.fx.people;
    const c = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('p', 'photo', photo)] } });
    // A guardian deletes the child's entry: creator-free, so it settles (spec 05 §7 condition 2).
    const t = s.fact('mumPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const sibling = [0, 1, 2].map((i) => s.fact('tabletAda', 'ada', 'own', { type: 'entry', item: (0x30 + i).toString(16).repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `ada ${i}` } }));
    // Sam's device holds no key for Ada's own tier (spec 16 §3).
    const adaOwn = Object.values(s.fx.vaults).find((v) => v.owner === ada.pubkey)!.tiers.own!;
    const snapshot = (await rebuild({ removals: [],
      events: s.events,
      seedRecords: s.fx.recordEvents,
      anchor: s.fx.people.mum.pubkey,
      familyId: s.fx.familyId,
      keys: async () => ({ keyFor: (tier, epoch) => (tier === adaOwn ? null : s.fx.keyFor(tier, epoch)), tierIndex: s.fx.tierIndex }),
      caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() },
    }))!;
    for (const f of sibling) expect(snapshot.ledger.status.get(f.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    expect(snapshot.model.deletedBy.get(c.id)).toBe(t.id);
    const parked: ParkedRow[] = sibling.map((f) => ({ id: f.id, wire: wireJson(f), author: f.pubkey, reason: 'parked:no-key', since: 0, nextRetry: null }));
    const rows = s.events.filter((e) => !sibling.includes(e)).map((ev) => eventRow(ev));
    const write = applyDeletions({ snapshot, rows, parked, blobHashes: [photo], outbox: [], now: NOW });
    expect(write.events?.del).toEqual([c.id]);
    expect(write.blobs?.del).toEqual([photo]);
    expect(write.parked).toBeUndefined();
  });

  it('a blob an unsettled deletion still references is kept', async () => {
    const s = scenario();
    s.standardFamily();
    const shared = sha(0xd1);
    const media = { date: '2026-01-01', mode: 'write', media: [mref('m', 'photo', shared)] };
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: media });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: media });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'tombstone' }); // unbatched: hidden, not erased
    const { snapshot, write } = await run(s, await load(s, { blobs: [shared] }));
    expect(snapshot.model.deleted.size).toBe(2);
    expect(write.events?.del?.length).toBe(1);
    expect(write.blobs).toBeUndefined();
  });

  it('an erased id held in both parked and events leaves both stores, with one barrier row', async () => {
    const s = scenario();
    s.standardFamily();
    const c = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: { title: 'todo', owner: s.fx.people.mum.pubkey, deadline: { kind: 'none' }, text: 'milk' } });
    const t = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'tombstone' });
    s.batch('mumPhone');
    const parkedRow: ParkedRow = { id: c.id, wire: wireJson(c), author: c.pubkey, reason: 'parked:no-key', since: 0, nextRetry: null };
    const store = await load(s, { parked: [parkedRow] });
    const { snapshot, write } = await run(s, store);
    expect(write.events?.del).toEqual([c.id]);
    expect(write.parked?.del).toEqual([c.id]);
    expect(write.deleted?.put).toEqual([{ id: c.id, type: 'event', author: c.pubkey, c: readFactTags(c)!.counter, l: snapshot.ledger.facts.get(c.id)!.l, cause: t.id, at: NOW }]);
    await store.commit(write);
    expect((await store.events()).some((r) => r.id === c.id)).toBe(false);
    expect((await store.parked()).some((r) => r.id === c.id)).toBe(false);
  });
});

describe('the barrier follows its cause (spec 05 §7)', () => {
  it("a thief's settled tombstone is erased, then an identity removal cuts it: the barrier lifts and the re-received facts fold back", async () => {
    const s = scenario();
    s.standardFamily();
    const dadPhone = s.fx.devices.dadPhone.pubkey;
    const dad = s.fx.people.dad.pubkey;
    const c = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept by dad' } });
    s.batch('dadPhone');
    const chain = (await snapshotOf(s, s.events))!.ledger.chainFor(dadPhone, dad);
    const cut = `${chain.length}:${chain[chain.length - 1]!.eventId}`;
    // The phone is stolen: the thief tombstones the entry and a live signer batches it, so it settles and is erased.
    const t = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone');
    const store = await load(s);
    const first = await run(s, store);
    expect(first.write.events?.del).toEqual([c.id]);
    expect(first.write.deleted?.put).toEqual([expect.objectContaining({ id: c.id, cause: t.id, l: first.snapshot.ledger.facts.get(c.id)!.l })]);
    await store.commit(first.write);
    // While the tombstone counts, nothing is lifted.
    const held = (await snapshotOf(s, await stored(store)))!;
    expect(liftBarrier(held, await store.deletedRows())).toEqual([]);

    // Dad's identity removes the phone with a cut before the tombstone's batch.
    const removal = s.removeByIdentity('mumPhone', 'dadPhone', 'dad', cut);
    await store.commit({ events: { put: [eventRow(removal)] } });
    const cutSnap = (await snapshotOf(s, await stored(store)))!;
    expect(cutSnap.ledger.status.get(t.id)).toEqual({ kind: 'beyond-cut' });
    const lifted = liftBarrier(cutSnap, await store.deletedRows());
    expect(lifted).toEqual([{ type: 'event', id: c.id }]);

    // Receive admission lets the id in again once its row is lifted, and the entry folds back.
    const raw = parseWire(wireJson(c));
    const known = new Set((await store.events()).map((r) => r.id));
    const barred = await store.deletedIds([c.id]);
    expect(admit([raw], { deleted: barred, known, addressees: new Set(), verify: new Set<string>() }).admitted).toEqual([]);
    const open = new Set([...barred].filter((id) => !lifted.some((k) => k.type === 'event' && k.id === id)));
    const { admitted } = admit([raw], { deleted: open, known, addressees: new Set(), verify: new Set<string>() });
    expect(admitted.map((e) => e.id)).toEqual([c.id]);
    const back = (await snapshotOf(s, [...(await stored(store)), ...admitted]))!;
    expect(back.model.deleted.has(c.id)).toBe(false);
    expect(back.model.items.get(itemKey(dad, ITEM, 'entry'))?.result.state?.tombstoned).not.toBe(true);
    expect(back.model.items.get(itemKey(dad, ITEM, 'entry'))?.result.state?.factIds).toContain(c.id);
  });

  it('rows with no recorded cause, or whose cause is not held, are never lifted', async () => {
    const s = scenario();
    s.standardFamily();
    const snap = (await snapshotOf(s, s.events))!;
    const rows = [
      { id: '01'.repeat(32), type: 'event' as const, author: null, c: null, at: 0 },
      { id: '02'.repeat(32), type: 'event' as const, author: null, c: null, l: null, cause: null, at: 0 },
      { id: '03'.repeat(32), type: 'event' as const, author: null, c: null, l: '5', cause: 'ff'.repeat(32), at: 0 },
    ];
    expect(liftBarrier(snap, rows)).toEqual([]);
  });

  it('lifts only when the cause stopped counting for good (beyond a cut, or refused), never while it is parked', () => {
    const cause = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
    const statuses: [string, FactStatus | undefined][] = [
      ['accepted', { kind: 'accepted' }],
      ['beyond-cut', { kind: 'beyond-cut' }],
      ['refused', { kind: 'refused', reason: 'not-allowed' }],
      ['no-key', { kind: 'parked', reason: 'no-key' }],
      ['unknown-device', { kind: 'parked', reason: 'unknown-device' }],
      ['binding-conflict', { kind: 'parked', reason: 'binding-conflict' }],
      ['absent', undefined],
    ];
    const status = new Map<string, FactStatus>();
    const rows = statuses.map(([, st], i) => {
      if (st) status.set(cause(i + 1), st);
      return { id: cause(i + 0x41), type: 'event' as const, author: 'aa', c: i + 1, l: String(i + 1), cause: cause(i + 1), at: 0 };
    });
    const snap = { ledger: { status } } as unknown as Snapshot;
    expect(liftBarrier(snap, rows)).toEqual([{ type: 'event', id: rows[1]!.id }, { type: 'event', id: rows[2]!.id }]);
  });
});

describe('typed outbox erasure namespaces', () => {
  it('erasing a blob never removes an event queue whose id equals that blob hash', async () => {
    const s = scenario(); s.standardFamily();
    const kept = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'keep event' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('equal-hash', 'photo', kept.id)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' }); s.batch('mumPhone');
    const store = await load(s, { blobs: [kept.id], outbox: [outboxRow('event', kept.id), outboxRow('blob', kept.id)] });
    const { write } = await run(s, store);
    expect(write.outbox?.del).toEqual([`blob:${kept.id}`]);
    await store.commit(write);
    expect(await store.outbox()).toEqual([outboxRow('event', kept.id)]);
    expect(await store.deletedIds([kept.id])).toEqual(new Set());
    expect(await store.deletedBlobHashes([kept.id])).toEqual(new Set([kept.id]));
  });

  it('erasing an event never removes its equal-ref blob queue retained by another fact', async () => {
    const s = scenario(); s.standardFamily();
    const erased = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'erase event' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: OTHER, op: 'create', set: { date: '2026-01-01', mode: 'write', media: [mref('retained-hash', 'photo', erased.id)] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' }); s.batch('mumPhone');
    const store = await load(s, { blobs: [erased.id], outbox: [outboxRow('event', erased.id), outboxRow('blob', erased.id)] });
    const { write } = await run(s, store);
    expect(write.outbox?.del).toEqual([`event:${erased.id}`]);
    await store.commit(write);
    expect(await store.outbox()).toEqual([outboxRow('blob', erased.id)]);
    expect(await store.blobMetadata([erased.id])).toEqual([{ sha256: erased.id, size: 3, servers: {} }]);
    expect(await store.deletedBlobHashes([erased.id])).toEqual(new Set());
  });
});
