import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import type { Storage } from '../family/record';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, outboxKeyOf, type BlobMetadata, type EventRow, type OutboxRow, type Store, type StoreTestHooks } from '../store/store';
import { createSessionOutbox, type SeedOutboxHistoryOptions, type SessionOutbox } from './outbox-session';

const NOW = 1_800_000_000, ITEM = 'ab'.repeat(16);
const RELAY = 'wss://relay.example', MEDIA = 'https://media.example';
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0)) await f.close(); });
const rowOf = (event: VerifiedEvent): EventRow => {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: NOW };
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function harness(options: { storage?: Storage; hooks?: StoreTestHooks; seed?: (s: ReturnType<typeof scenario>) => void } = {}) {
  const s = scenario(); s.standardFamily();
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: s.fx.recordEvents.at(-1)! } });
  options.seed?.(s);
  const store = memoryStore(options.hooks), keys = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  let records = [...s.fx.recordEvents];
  if (options.storage) records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: 3, storage: options.storage }) }));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const deps = { store, keyStore: keys, locks, clock: fixedClock(NOW), rng: insecureSeededRng('history-queue'), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec };
  const f = await openFathom(deps); closing.push(f);
  const expected = () => f.snapshot()!.records.at(-1)!.eventId;
  let alive = true, writable = true, now = NOW;
  const errors: unknown[] = [];
  const port = (override: Partial<Store> = {}, unlocked = false): SessionOutbox => createSessionOutbox({
    store: { ...store, ...override }, snapshot: () => f.snapshot(), open: () => alive, writable: () => writable && f.writable,
    nowSec: () => now, locked: (fn) => unlocked ? fn() : locks.withLock('fathom-write-' + dbName(deps.device.pubkey), fn), subscribe: (fn) => f.subscribe(fn), onError: (e) => errors.push(e),
  });
  const addEntry = async (n: number, hash?: string) => {
    const result = await f.save({ vaultOwner: deps.person, tierName: 'private', content: { type: 'entry', item: n.toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'History ' + n,
      ...(hash ? { media: [{ media_id: 'ba'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 4, sha256: hash, key: 'cd'.repeat(32) }] } : {}) } } });
    if (!result.ok) throw Error(JSON.stringify(result)); return result.event;
  };
  const switchStorage = async (storage: Storage) => {
    const prior = records.at(-1)!;
    const next = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(prior.content), version: JSON.parse(prior.content).version + 1, storage }) });
    const result = await f.save({ vaultOwner: deps.person, tierName: 'family', content: { type: 'family', item: s.fx.familyId, op: 'edit', set: { record: JSON.parse(wireJson(next)) } } });
    if (!result.ok) throw Error(JSON.stringify(result)); records.push(next); expect(expected()).toBe(next.id); return result.event;
  };
  const clearQueue = async () => store.commit({ outbox: { del: (await store.outbox()).map((row) => row.id) } });
  return { s, f, store, keys, locks, deps, port, expected, errors, addEntry, switchStorage, clearQueue,
    setAlive: (value: boolean) => { alive = value; }, setWritable: (value: boolean) => { writable = value; }, setNow: (value: number) => { now = value; } };
}
const eventKey = (id: string) => outboxKeyOf({ type: 'event', ref: id });
const blobKey = (hash: string) => outboxKeyOf({ type: 'blob', ref: hash });
const heldBlob = (n = 1) => { const bytes = new Uint8Array([n, 2, 3, 4]); return { sha256: toHex(sha256(bytes)), bytes, servers: {} }; };

describe('explicit accepted-history queue seeding', () => {
  it('queues genuine mode-1 history and the actual mode-1-to-2 carrier without rewriting anything else or notifying snapshots', async () => {
    const h = await harness({ storage: { mode: 1 } });
    const event = await h.addEntry(1);
    const carrier = await h.switchStorage({ mode: 2, relays: [RELAY], media: [] });
    expect(await h.store.outbox()).toEqual([]);
    const original = await h.store.readAll(), counter = await h.store.meta(META.counter), lamport = await h.store.meta(META.highWater);
    const keyRead = vi.spyOn(h.keys, 'get'), keyWrite = vi.spyOn(h.keys, 'put'), commits = vi.spyOn(h.store, 'commit');
    const snapshotNotice = vi.fn(), queueNotice = vi.fn(); h.f.subscribe(snapshotNotice); h.f.outbox().subscribe(queueNotice);
    const result = await h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    expect(result).toMatchObject({ kind: 'committed', scope: 'accepted-facts-and-referenced-blobs', recordId: h.expected(), more: false, missingBlobs: 0 });
    const queued = await h.store.outbox();
    expect(queued.map((row) => row.id)).toEqual(expect.arrayContaining([eventKey(event.id), eventKey(carrier.id)]));
    expect((await h.store.readAll()).events).toEqual(original.events);
    expect((await h.store.readAll()).parked).toEqual(original.parked);
    expect(await h.store.meta(META.counter)).toBe(counter); expect(await h.store.meta(META.highWater)).toBe(lamport);
    expect(keyRead).not.toHaveBeenCalled(); expect(keyWrite).not.toHaveBeenCalled(); expect(snapshotNotice).not.toHaveBeenCalled(); expect(queueNotice).toHaveBeenCalledTimes(1);
    expect(commits.mock.calls.every(([write]) => Object.keys(write).join() === 'outbox')).toBe(true);
    commits.mockClear(); queueNotice.mockClear();
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'unchanged', inserted: { events: 0, blobs: 0 }, more: false });
    expect(commits).not.toHaveBeenCalled(); expect(queueNotice).not.toHaveBeenCalled();
  });

  it('bounds deterministic atomic prefixes, resumes by absence, and serializes concurrent calls', async () => {
    const h = await harness(); for (let n = 1; n <= 3; n++) await h.addEntry(n); await h.clearQueue();
    const writes: OutboxRow[][] = [];
    const actualCommit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementation(async (write) => { if (write.outbox?.put) writes.push(write.outbox.put); await actualCommit(write); });
    const port = h.port();
    const [a, b] = await Promise.all([port.seedHistory({ expectedRecord: h.expected(), maxRows: 1 }), port.seedHistory({ expectedRecord: h.expected(), maxRows: 1 })]);
    expect(a).toMatchObject({ kind: 'committed', more: true }); expect(b).toMatchObject({ kind: 'committed' });
    const initial = (await h.store.outbox()).map((row) => row.id); expect(new Set(initial).size).toBe(2);
    let last = await port.seedHistory({ expectedRecord: h.expected(), maxRows: 2 });
    while (last.kind === 'committed' && last.more) last = await port.seedHistory({ expectedRecord: h.expected(), maxRows: 2 });
    expect(writes.length).toBeGreaterThan(1);
    expect(writes.every((put) => put.length <= 2 && [...put].sort((x, y) => x.id < y.id ? -1 : 1).every((row, i) => row.id === put[i]!.id))).toBe(true);
    expect(new Set(writes.flat().map((row) => row.id)).size).toBe(writes.flat().length);
  });

  it('uses the default 128-row prefix and accepts the hard maximum 1024 across both namespaces', async () => {
    // Exercise both namespaces without spending the boundary test's budget on thousands of signatures.
    const blobs = Array.from({ length: 1160 }, (_, n) => {
      const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, n);
      return { sha256: toHex(sha256(bytes)), bytes, servers: {} };
    });
    const h = await harness({ seed(s) {
      for (let n = 1; n <= 58; n++) s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: n.toString(16).padStart(32, '0'), op: 'create', set: {
        date: '2026-01-01', mode: 'write', text: 'History ' + n,
        media: blobs.slice((n - 1) * 20, n * 20).map((blob, i) => ({ media_id: i.toString(16).padStart(32, '0'), type: i < 10 ? 'photo' : 'audio', mime: i < 10 ? 'image/jpeg' : 'audio/mp4', size: blob.bytes.length, sha256: blob.sha256, key: 'cd'.repeat(32) })),
      } });
    } });
    await h.store.commit({ blobs: { put: blobs } });
    const commits = vi.spyOn(h.store, 'commit'), payload = vi.spyOn(h.store, 'blob');
    expect(h.f.snapshot()!.model.acceptedFactIds.size).toBe(66);
    const first = await h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    expect(first).toMatchObject({ kind: 'committed', scope: 'accepted-facts-and-referenced-blobs', recordId: h.expected(), inserted: { events: 0, blobs: 128 }, more: true, missingBlobs: 0 });
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), maxRows: 1024 })).toMatchObject({ kind: 'committed', inserted: { events: 0, blobs: 1024 }, more: true });
    const tail = await h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    expect(tail).toMatchObject({ kind: 'committed', inserted: { events: 66, blobs: 8 }, more: false });
    expect(commits.mock.calls.map(([write]) => write.outbox?.put?.length)).toEqual([128, 1024, 74]);
    expect(commits.mock.calls.every(([write]) => Object.keys(write).join() === 'outbox')).toBe(true);
    const queued = await h.store.outbox();
    expect(queued.length).toBe(1226); expect(new Set(queued.map((row) => row.id)).size).toBe(1226); expect(payload).not.toHaveBeenCalled();
  });

  it('rescans lower-ID arrivals and newly authorized earlier held facts after a completed pass', async () => {
    let creator!: VerifiedEvent, edited!: VerifiedEvent;
    const h = await harness({ seed(s) {
      creator = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'create', set: { owner: s.fx.people.sam.pubkey, deadline: { kind: 'none' }, title: 'Created by the child' } });
      s.events.splice(s.events.indexOf(creator), 1);
      edited = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'edit', set: { title: 'Edited' } });
    } });
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', more: false });
    expect((await h.store.outbox()).some((row) => row.ref === edited.id)).toBe(false);
    const first = (await h.store.outbox())[0]!.ref;
    let late!: VerifiedEvent;
    for (let n = 1; n <= 200; n++) {
      late = h.s.fact('dadPhone', 'dad', 'private', { type: 'entry', item: (1000 + n).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Arrived later ' + n } });
      if (late.id < first) break;
    }
    expect(late.id < first).toBe(true);
    expect((await h.f.receive([late, creator])).stored).toEqual([late.id, creator.id]);
    expect(h.f.snapshot()!.model.status.get(creator.id)).toEqual({ kind: 'accepted' });
    expect(h.f.snapshot()!.model.acceptedFactIds.has(edited.id)).toBe(true);
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), maxRows: 1 })).toMatchObject({ kind: 'committed', more: true });
    expect((await h.store.outbox()).some((row) => row.ref === late.id)).toBe(true);
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', more: false });
    const ids = new Set((await h.store.outbox()).map((row) => row.ref));
    expect(ids.has(creator.id)).toBe(true); expect(ids.has(edited.id)).toBe(true);
  });

  it.each(['ack-first', 'seed-first'] as const)('preserves a genuine ACK across serialized %s racing maintenance', async (order) => {
    const h = await harness(), event = await h.addEntry(1), port = h.f.outbox();
    const snapshot = await port.read(), prepared = await port.prepare({ key: { type: 'event', ref: event.id }, endpoint: RELAY, order: { createdAt: NOW, type: 'event', ref: event.id, endpoint: RELAY } }, snapshot.configuration.revision);
    expect(prepared.kind).toBe('ready'); if (prepared.kind !== 'ready') throw Error('attempt unavailable');
    const gate = deferred<void>(), entered = deferred<void>();
    const holding = h.locks.withLock('fathom-write-' + dbName(h.deps.device.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const ack = () => port.complete(prepared.attempt.token, { kind: 'accepted' });
    const seed = () => h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    const pending = order === 'ack-first' ? [ack(), seed()] : [seed(), ack()];
    gate.resolve(); await holding; await Promise.all(pending);
    const row = (await h.store.outbox()).find((value) => value.ref === event.id)!;
    expect(row.relays[RELAY]).toEqual({ state: 'ok', attempts: 0, nextAt: null });
    const exact = JSON.stringify(row);
    expect(await seed()).toMatchObject({ kind: 'unchanged' });
    expect(JSON.stringify((await h.store.outbox()).find((value) => value.ref === event.id))).toBe(exact);
  });

  it('preserves existing receipts, dependency hints and future JSON metadata while using real references for new blob rows', async () => {
    const h = await harness(), blob = heldBlob(); await h.store.commit({ blobs: { put: [blob] } });
    const event = await h.addEntry(1, blob.sha256);
    const existing = { id: eventKey(event.id), type: 'event' as const, ref: event.id, createdAt: -0.5, needs: [],
      relays: { [RELAY]: { state: 'refused' as const, attempts: 7, nextAt: -0.25, note: 'old refusal' } }, future: { untouched: [false, { x: 3 }] } };
    // Recreate historical state with the event queued and its held blob missing a row.
    await h.store.commit({ outbox: { put: [existing], del: [blobKey(blob.sha256)] } });
    const before = JSON.stringify((await h.store.outbox()).find((row) => row.id === existing.id));
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', inserted: { blobs: 1 } });
    expect(JSON.stringify((await h.store.outbox()).find((row) => row.id === existing.id))).toBe(before);
    expect((await h.store.outbox()).some((row) => row.id === blobKey(blob.sha256))).toBe(true);
  });

  it('seeds genuine metadata receipts safely, without ciphertext reads or implicit public-media consent', async () => {
    const h = await harness(), blob = heldBlob();
    blob.servers = Object.fromEntries([[MEDIA, 'ok'], ['https://old.example/', 'pending'], ['__proto__', 'ok']]) as Record<string, 'pending' | 'ok'>;
    await h.store.commit({ blobs: { put: [blob] } }); const event = await h.addEntry(1, blob.sha256); await h.clearQueue();
    const bytes = vi.spyOn(h.store, 'blob'), meta = vi.spyOn(h.store, 'blobMetadata');
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', missingBlobs: 0 });
    expect(bytes).not.toHaveBeenCalled(); expect(meta).toHaveBeenCalledWith([blob.sha256]);
    const row = (await h.store.outbox()).find((value) => value.id === blobKey(blob.sha256))!;
    expect(row.relays[MEDIA]).toEqual({ state: 'ok', attempts: 0, nextAt: null });
    expect(Object.hasOwn(row.relays, '__proto__')).toBe(true); expect(Object.getPrototypeOf(row.relays)).toBe(Object.prototype);
    const state = await h.f.outbox().read();
    expect(state.rows.find((value) => value.row.ref === event.id)!.dependencies.get(blob.sha256)).toEqual({ kind: 'blocked', reason: 'consent-unknown' });
  });

  it('records missing dependencies but excludes orphan/barred blobs and keeps event/blob equal-hex barriers separate', async () => {
    const h = await harness(), first = await h.addEntry(1), missing = 'fe'.repeat(32), barred = heldBlob(2), orphan = heldBlob(3);
    await h.addEntry(2, first.id); await h.addEntry(3, missing); await h.addEntry(4, barred.sha256);
    await h.store.commit({ blobs: { put: [{ sha256: first.id, bytes: new Uint8Array([1]), servers: {} }, barred, orphan] },
      deleted: { put: [{ id: barred.sha256, type: 'blob', author: null, c: null, at: NOW }, { id: first.id, type: 'blob', author: null, c: null, at: NOW }] } });
    await h.clearQueue();
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', missingBlobs: 1 });
    const queued = await h.store.outbox();
    expect(queued.some((row) => row.id === eventKey(first.id))).toBe(true);
    expect(queued.filter((row) => row.type === 'blob')).toEqual([]);
    const missingParent = queued.find((row) => row.needs?.includes(missing)); expect(missingParent).toBeDefined();
    await h.store.commit({ deleted: { del: [{ id: first.id, type: 'blob' }], put: [{ id: first.id, type: 'event', author: first.pubkey, c: 1, at: NOW }] }, outbox: { del: [eventKey(first.id)] } });
    await h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    const after = await h.store.outbox();
    expect(after.some((row) => row.id === eventKey(first.id))).toBe(false); expect(after.some((row) => row.id === blobKey(first.id))).toBe(true);
  });

  it('excludes all unclassified wrappers and bare identities, including locally built child identity locks', async () => {
    const h = await harness();
    expect((await h.f.storeChildRootLocks({ vaultId: h.s.fx.vaults.sam.vaultId, child: h.s.fx.people.sam.pubkey })).ok).toBe(true);
    const bare = h.s.fx.recordEvents[0]!;
    const unknown = h.s.fx.signAs('mum', { kind: 1059, created_at: NOW, tags: [['p', h.s.fx.people.mum.pubkey]], content: 'unclassified ciphertext' });
    await h.f.receive([unknown]); await h.store.commit({ events: { put: [rowOf(bare)] } });
    const before = await h.store.events(), wraps = before.filter((row) => row.kind === 1059);
    const result = await h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    expect(result).toMatchObject({ unclassifiedWraps: wraps.length });
    const ids = new Set((await h.store.outbox()).map((row) => row.ref));
    expect(ids.has(bare.id)).toBe(false); expect(wraps.every((row) => !ids.has(row.id))).toBe(true);
  });

  it('requires positive item authority and exact stored wire, retaining accepted history before physical purge', async () => {
    let old!: VerifiedEvent, refused!: VerifiedEvent, held!: VerifiedEvent, ignored!: VerifiedEvent, parked!: VerifiedEvent;
    const h = await harness({ seed(s) {
      old = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Before move' } });
      s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'After move' } });
      s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: 'bc'.repeat(16), op: 'create', set: { item: ITEM, ids: [old.id] } });
      refused = s.fact('dadPhone', 'mum', 'private', { type: 'entry', item: 'ca'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Unauthorized' } });
      held = s.fact('samPhone', 'sam', 'own', { type: 'todo', item: 'da'.repeat(16), op: 'edit', set: { title: 'No creator authority' } });
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: 'db'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Deleted' } });
      s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: 'db'.repeat(16), op: 'tombstone' });
      ignored = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: 'db'.repeat(16), op: 'edit', set: { text: 'Ignored after tombstone' } });
      parked = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: 'dc'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Parked only' } });
      s.events.splice(s.events.indexOf(parked), 1);
    } });
    expect(h.f.snapshot()!.model.deleted.has(old.id)).toBe(true);
    const rows = await h.store.events(), corrupt = rows.find((row) => row.kind === 4460 && row.id !== old.id && row.id !== refused.id && row.id !== held.id)!;
    await h.store.commit({ events: { put: [{ ...corrupt, author: '00'.repeat(32), authored: true }] }, parked: { put: [{ id: parked.id, wire: wireJson(parked), author: parked.pubkey, reason: 'missing-key', since: NOW, nextRetry: null }] } });
    await h.f.seedOutboxHistory({ expectedRecord: h.expected() });
    const ids = new Set((await h.store.outbox()).map((row) => row.ref));
    expect(ids.has(old.id)).toBe(true); expect(ids.has(refused.id)).toBe(false); expect(ids.has(held.id)).toBe(false); expect(ids.has(corrupt.id)).toBe(false); expect(ids.has(ignored.id)).toBe(false); expect(ids.has(parked.id)).toBe(false);
    expect((await h.store.parked()).map((row) => row.id)).toContain(parked.id);
  });
});

describe('history seed guard and storage boundaries', () => {
  it.each([null, undefined, {}, { expectedRecord: 'AA'.repeat(32) }, { expectedRecord: '00' }, { expectedRecord: '00'.repeat(32), signal: true }])('refuses malformed options before reads', async (options) => {
    const h = await harness(), read = vi.spyOn(h.store, 'readAll');
    expect(await h.f.seedOutboxHistory(options as SeedOutboxHistoryOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(read).not.toHaveBeenCalled();
  });
  it.each([2, 4])('isolates a malformed aborted getter on check %s', async (throwAt) => {
    const h = await harness(); let reads = 0;
    const signal = { get aborted() { if (++reads >= throwAt) throw Error('bad signal'); return false; } } as AbortSignal;
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), signal })).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(commit).not.toHaveBeenCalled();
  });
  it('isolates a malformed aborted getter while handling a failed storage read', async () => {
    const h = await harness(); let failed = false;
    const signal = { get aborted() { if (failed) throw Error('bad signal'); return false; } } as AbortSignal;
    expect(await h.port({ readAll: async () => { failed = true; throw Error('read failed'); } }).seedHistory({ expectedRecord: h.expected(), signal })).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(await h.store.outbox()).toEqual([]);
  });
  it.each([0, -1, 1.5, 1025, Infinity, NaN])('refuses invalid limit %s before reads', async (maxRows) => {
    const h = await harness(), read = vi.spyOn(h.store, 'readAll');
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), maxRows })).toEqual({ kind: 'refused', reason: 'invalid-options' });
    expect(read).not.toHaveBeenCalled();
  });
  it('captures caller options before the queued lock and respects cancellation before the queued callback', async () => {
    const h = await harness(), gate = deferred<void>(), entered = deferred<void>();
    const holding = h.locks.withLock('fathom-write-' + dbName(h.deps.device.pubkey), async () => { entered.resolve(); await gate.promise; });
    await entered.promise;
    const original = new AbortController(), changed = new AbortController();
    const options: SeedOutboxHistoryOptions = { expectedRecord: h.expected(), maxRows: 1, signal: original.signal };
    const pending = h.f.seedOutboxHistory(options);
    options.maxRows = 1024; options.expectedRecord = '00'.repeat(32); options.signal = changed.signal; changed.abort();
    gate.resolve(); await holding;
    expect(await pending).toMatchObject({ kind: 'committed', inserted: { events: 1, blobs: 0 } });
    const read = vi.spyOn(h.store, 'readAll'), abort = new AbortController(); abort.abort();
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), signal: abort.signal })).toEqual({ kind: 'refused', reason: 'aborted' }); expect(read).not.toHaveBeenCalled();
  });
  it('checks an abort that arrived while waiting for the actual writer lock before any inventory read', async () => {
    const h = await harness(), gate = deferred<void>(), entered = deferred<void>(), abort = new AbortController();
    const holding = h.locks.withLock('fathom-write-' + dbName(h.deps.device.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const read = vi.spyOn(h.store, 'readAll'), pending = h.f.seedOutboxHistory({ expectedRecord: h.expected(), signal: abort.signal });
    abort.abort(); gate.resolve(); await holding;
    expect(await pending).toEqual({ kind: 'refused', reason: 'aborted' }); expect(read).not.toHaveBeenCalled();
  });
  it('captures option getters once', async () => {
    const h = await harness(), maxRows = vi.fn(() => 1), expectedRecord = vi.fn(h.expected), signal = vi.fn(() => undefined);
    expect(await h.f.seedOutboxHistory({ get expectedRecord() { return expectedRecord(); }, get maxRows() { return maxRows(); }, get signal() { return signal(); } })).toMatchObject({ inserted: { events: 1, blobs: 0 } });
    expect(maxRows).toHaveBeenCalledTimes(1); expect(expectedRecord).toHaveBeenCalledTimes(1); expect(signal).toHaveBeenCalledTimes(1);
  });
  it.each(['readAll', 'deletedRows', 'blobMetadata'] as const)('checks cancellation after awaited %s without dispatching a write', async (at) => {
    const h = await harness(), blob = heldBlob(); await h.store.commit({ blobs: { put: [blob] } }); await h.addEntry(1, blob.sha256); await h.clearQueue();
    const abort = new AbortController(), actual = h.store[at].bind(h.store);
    const override = { [at]: async (...args: never[]) => { const result = await (actual as (...args: never[]) => Promise<unknown>)(...args); abort.abort(); return result; } } as Partial<Store>;
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.port(override).seedHistory({ expectedRecord: h.expected(), signal: abort.signal })).toEqual({ kind: 'refused', reason: 'aborted' });
    expect(commit).not.toHaveBeenCalled();
  });
  it('refuses readonly, closed, stale-record and non-mode2 calls', async () => {
    const h = await harness(), port = h.port(), expectedRecord = h.expected();
    h.setWritable(false); expect(await port.seedHistory({ expectedRecord })).toEqual({ kind: 'refused', reason: 'not-writer' }); h.setWritable(true);
    h.setAlive(false); expect(await port.seedHistory({ expectedRecord })).toEqual({ kind: 'refused', reason: 'closed' }); h.setAlive(true);
    expect(await port.seedHistory({ expectedRecord: '00'.repeat(32) })).toEqual({ kind: 'refused', reason: 'stale-record' });
    await h.switchStorage({ mode: 1 }); expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'not-mode2' });
    await h.f.close(); expect(await h.f.seedOutboxHistory({ expectedRecord })).toEqual({ kind: 'refused', reason: 'closed' });
  });
  it('refuses an actual competing read-only session and a genuine no-family session without reads or writes', async () => {
    const h = await harness(), reader = await openFathom(h.deps); closing.push(reader); expect(reader.writable).toBe(false);
    const read = vi.spyOn(h.store, 'readAll'), commit = vi.spyOn(h.store, 'commit');
    expect(await reader.seedOutboxHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'not-writer' }); expect(read).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    const fresh = await openFathom({ ...h.deps, store: memoryStore(), keyStore: memoryKeyStore(), locks: inProcessLocks() }); closing.push(fresh);
    expect(fresh.snapshot()).toBe(null);
    expect(await fresh.seedOutboxHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'no-family' });
  });
  it.each(['readAll', 'deletedRows', 'blobMetadata'] as const)('refuses close during awaited %s before dispatch', async (at) => {
    const h = await harness(), blob = heldBlob(); await h.store.commit({ blobs: { put: [blob] } }); await h.addEntry(1, blob.sha256); await h.clearQueue();
    const actual = h.store[at].bind(h.store);
    const override = { [at]: async (...args: never[]) => { const value = await (actual as (...args: never[]) => Promise<unknown>)(...args); h.setAlive(false); return value; } } as Partial<Store>;
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.port(override).seedHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'closed' }); expect(commit).not.toHaveBeenCalled();
  });
  it('checks cancellation again after synchronous metadata inspection and before commit', async () => {
    const h = await harness(), blob = heldBlob(), abort = new AbortController(); await h.store.commit({ blobs: { put: [blob] } }); await h.addEntry(1, blob.sha256); await h.clearQueue();
    const servers = Object.defineProperty({}, MEDIA, { enumerable: true, get() { abort.abort(); return 'ok'; } });
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.port({ blobMetadata: async () => [{ sha256: blob.sha256, size: 4, servers }] }).seedHistory({ expectedRecord: h.expected(), signal: abort.signal })).toEqual({ kind: 'refused', reason: 'aborted' }); expect(commit).not.toHaveBeenCalled();
  });
  it('does not insert after family removal or writer loss during a storage wait', async () => {
    const h = await harness(), expectedRecord = h.expected(); let removed = false;
    const snapshot = () => removed ? null : h.f.snapshot();
    const commit = vi.spyOn(h.store, 'commit');
    const port = createSessionOutbox({ store: { ...h.store, readAll: async () => { const all = await h.store.readAll(); removed = true; return all; } },
      snapshot, open: () => true, writable: () => true, nowSec: () => NOW, locked: (fn) => fn(), subscribe: () => () => {} });
    expect(await port.seedHistory({ expectedRecord })).toEqual({ kind: 'refused', reason: 'no-family' }); expect(commit).not.toHaveBeenCalled();
    removed = false;
    expect(await h.port({ deletedRows: async () => { const rows = await h.store.deletedRows(); h.setWritable(false); return rows; } }).seedHistory({ expectedRecord })).toEqual({ kind: 'refused', reason: 'not-writer' }); expect(commit).not.toHaveBeenCalled();
  });
  it('holds the real writer lock until an interrupted pass observes close, then releases it', async () => {
    const h = await harness(), entered = deferred<void>(), gate = deferred<void>(), actual = h.store.readAll.bind(h.store);
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => { entered.resolve(); await gate.promise; return actual(); });
    const pending = h.f.seedOutboxHistory({ expectedRecord: h.expected() }); await entered.promise;
    const close = h.f.close(); gate.resolve();
    expect(await pending).toEqual({ kind: 'refused', reason: 'closed' }); await close;
    expect(await h.store.outbox()).toEqual([]);
    const reopened = await openFathom(h.deps); closing.push(reopened); expect(reopened.writable).toBe(true);
  });
  it('refuses a changed accepted record when receive was queued first under the actual writer lock', async () => {
    const h = await harness(), expectedRecord = h.expected(), gate = deferred<void>(), entered = deferred<void>();
    const holding = h.locks.withLock('fathom-write-' + dbName(h.deps.device.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise;
    const changing = h.switchStorage({ mode: 1 });
    const pending = h.f.seedOutboxHistory({ expectedRecord });
    gate.resolve(); await holding; await changing;
    expect(await pending).toEqual({ kind: 'refused', reason: 'stale-record' });
  });
  it.each(['missing', 'duplicate', 'unexpected', 'size', 'negative', 'fractional', 'nan', 'infinite', 'servers', 'map', 'date', 'custom', 'array'] as const)('refuses %s metadata for held referenced bytes with no partial writes', async (bad) => {
    const h = await harness(), blob = heldBlob(); await h.store.commit({ blobs: { put: [blob] } }); await h.addEntry(1, blob.sha256); await h.clearQueue();
    const good: BlobMetadata = { sha256: blob.sha256, size: 4, servers: {} };
    const values = bad === 'missing' ? [] : bad === 'duplicate' ? [good, good] : bad === 'unexpected' ? [good, { ...good, sha256: '00'.repeat(32) }]
      : bad === 'size' ? [{ ...good, size: '4' }] : bad === 'negative' ? [{ ...good, size: -1 }] : bad === 'fractional' ? [{ ...good, size: 0.5 }] : bad === 'nan' ? [{ ...good, size: NaN }] : bad === 'infinite' ? [{ ...good, size: Infinity }]
      : bad === 'map' ? [{ ...good, servers: new Map() }] : bad === 'date' ? [{ ...good, servers: new Date(0) }] : bad === 'custom' ? [{ ...good, servers: Object.create({}) }] : bad === 'array' ? [{ ...good, servers: [] }] : [{ ...good, servers: { [MEDIA]: 'unverified' } }];
    const commit = vi.spyOn(h.store, 'commit');
    expect(await h.port({ blobMetadata: async () => values as unknown as BlobMetadata[] }).seedHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(commit).not.toHaveBeenCalled(); expect(await h.store.outbox()).toEqual([]);
  });
  it('accepts null-prototype metadata and captures each receipt only once', async () => {
    const h = await harness(), blob = heldBlob(); await h.store.commit({ blobs: { put: [blob] } }); await h.addEntry(1, blob.sha256); await h.clearQueue();
    const receipt = vi.fn(() => 'ok'), servers = Object.defineProperty(Object.create(null), MEDIA, { enumerable: true, get: receipt });
    const metadata = Object.assign(Object.create(null), { sha256: blob.sha256, size: 4, servers });
    expect(await h.port({ blobMetadata: async () => [metadata] }).seedHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed', inserted: { blobs: 1 } });
    expect(receipt).toHaveBeenCalledTimes(1); expect((await h.store.outbox()).find((row) => row.type === 'blob')!.relays[MEDIA]!.state).toBe('ok');
  });
  it.each([new Map(), new Date(0), Object.create({}), []])('refuses non-record metadata rows', async (bad) => {
    const h = await harness(), blob = heldBlob(); await h.store.commit({ blobs: { put: [blob] } }); await h.addEntry(1, blob.sha256); await h.clearQueue();
    expect(await h.port({ blobMetadata: async () => [bad as BlobMetadata] }).seedHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'storage-error' }); expect(await h.store.outbox()).toEqual([]);
  });
  it('validates existing schema2 metadata without replacing it, and refuses legacy aliases', async () => {
    const h = await harness(), event = await h.addEntry(1), rows = await h.store.outbox();
    await h.store.commit({ outbox: { del: rows.map((row) => row.id), put: [{ ...rows[0]!, id: event.id }] } });
    const before = await h.store.outbox();
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'invalid-existing-queue' });
    expect(await h.store.outbox()).toEqual(before);
  });
  it('rolls back a failed atomic prefix and safely resumes without resetting earlier progress', async () => {
    let fail = false;
    const h = await harness({ hooks: { beforeComplete(write) { if (fail && write.outbox?.put?.length) throw Error('atomic injected'); } } });
    await h.f.seedOutboxHistory({ expectedRecord: h.expected(), maxRows: 1 }); const before = await h.store.outbox(); fail = true;
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), maxRows: 1 })).toEqual({ kind: 'refused', reason: 'storage-error' }); expect(await h.store.outbox()).toEqual(before);
    fail = false; expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected(), maxRows: 1 })).toMatchObject({ kind: 'committed' });
    expect((await h.store.outbox()).filter((row) => before.some((prior) => prior.id === row.id))).toEqual(before);
  });
  it('does not describe an already-dispatched successful commit as cancelled', async () => {
    const h = await harness(), abort = new AbortController(), actual = h.store.commit.bind(h.store);
    const port = h.port({ commit: async (write) => { await actual(write); abort.abort(); } });
    expect(await port.seedHistory({ expectedRecord: h.expected(), signal: abort.signal })).toMatchObject({ kind: 'committed' }); expect((await h.store.outbox()).length).toBeGreaterThan(0);
  });
  it('isolates private listener failures without snapshot notifications or failed persistence', async () => {
    const h = await harness(), bad = vi.fn(() => { throw Error('observer'); }), good = vi.fn(), snapshot = vi.fn();
    h.f.outbox().subscribe(bad); h.f.outbox().subscribe(good); h.f.subscribe(snapshot);
    expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected() })).toMatchObject({ kind: 'committed' }); expect(bad).toHaveBeenCalledTimes(1); expect(good).toHaveBeenCalledTimes(1); expect(snapshot).not.toHaveBeenCalled();
  });
  it('rejects a nonfinite clock but keeps finite fractional/negative housekeeping time', async () => {
    const h = await harness(), port = h.port(); h.setNow(NaN);
    expect(await port.seedHistory({ expectedRecord: h.expected() })).toEqual({ kind: 'refused', reason: 'storage-error' });
    h.setNow(-0.25); expect(await port.seedHistory({ expectedRecord: h.expected(), maxRows: 1 })).toMatchObject({ kind: 'committed' }); expect((await h.store.outbox())[0]!.createdAt).toBe(-0.25);
  });
});
