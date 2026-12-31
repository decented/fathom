import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { rootKeyName, storeEpochKey } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore, type KeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type EventRow, type Store } from '../store/store';
import { createFiniteReceiver, type FiniteReceiverDeps } from './finite-receive';
import type { FiniteFactReceive, OpenFiniteFactReceiveOptions } from './finite-receive-types';

const NOW = 1_800_000_000, ITEM = 'ac'.repeat(16);
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0)) await f.close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const entry = (text = 'Arrived', item = ITEM) => ({ type: 'entry' as const, item, op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } });
async function harness(options: { person?: 'mum' | 'sam'; roots?: ('mum' | 'dad' | 'sam' | 'ada')[]; seed?: boolean; record?: (s: ReturnType<typeof scenario>, value: Record<string, unknown>) => void; keys?: (s: ReturnType<typeof scenario>, keys: KeyStore) => Promise<void>; repair?: (records: readonly VerifiedEvent[]) => { record: string; relays: string[] }[] } = {}) {
  const s = scenario(); s.standardFamily();
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: s.fx.recordEvents.at(-1)! } });
  const keys = memoryKeyStore(), store = memoryStore(), locks = inProcessLocks();
  for (const name of options.roots ?? ['mum', 'dad', 'sam', 'ada']) { const v = s.fx.vaults[name]; await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); }
  await options.keys?.(s, keys);
  let records = [...s.fx.recordEvents];
  if (options.record) { const value = JSON.parse(records.at(-1)!.content) as Record<string, unknown>; options.record(s, value); value.version = 3; records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(value) })); }
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, options.seed === false ? {} : { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const person = options.person ?? 'mum', device = person === 'mum' ? s.fx.devices.mumPhone : s.fx.devices.samPhone;
  let clockHook: (() => void) | undefined;
  const t = { now: NOW };
  const deps = { store, keyStore: keys, locks, clock: { nowSeconds: () => { clockHook?.(); return t.now; } }, rng: insecureSeededRng('finite-receive'), device, person: s.fx.people[person].pubkey, signer: null, outboxEndpoints: browserEndpointCodec, ...(options.repair ? { outboxRepairRelays: { current: () => options.repair!(records) } } : {}) };
  const f = await openFathom(deps); closing.push(f);
  const open = async (opts: OpenFiniteFactReceiveOptions = {}): Promise<FiniteFactReceive> => { const result = await f.openFiniteFactReceive(opts); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.operation; };
  return { s, f, store, keys, locks, deps, open, t, clockHook: (hook?: () => void) => { clockHook = hook; } };
}

describe('finite fact receive: real session authority', () => {
  it('folds the exact signed wire without authoring/ACK writes; ordinary entries preserve scope and duplicates count', async () => {
    const h = await harness(), op = await h.open({ limit: 3 });
    const ev = h.s.fact('dadPhone', 'dad', 'family', entry());
    const counter = await h.store.meta(META.counter), queue = await h.store.outbox();
    const first = await op.ingest(wireJson(ev));
    expect(first).toMatchObject({ kind: 'processed', admitted: 1, dropped: 0, scope: 'live', progress: { attempted: 1, admitted: 1 } });
    expect(h.f.snapshot()!.model.acceptedFactIds.has(ev.id)).toBe(true);
    expect((await h.store.events()).find((value) => value.id === ev.id)).toMatchObject({ wire: wireJson(ev), authored: false });
    expect(await h.store.meta(META.counter)).toBe(counter); expect(await h.store.outbox()).toEqual(queue);
    expect(await op.ingest(wireJson(ev))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1, scope: 'live', progress: { attempted: 2 } });
    const second = h.s.fact('dadPhone', 'dad', 'family', entry('Second', 'ad'.repeat(16)));
    expect(await op.ingest(wireJson(second))).toMatchObject({ kind: 'processed', admitted: 1, scope: 'exhausted', progress: { attempted: 3, admitted: 2, dropped: 1 } });
    expect(op.signal.aborted).toBe(true);
    expect(op.signal.reason).toBe('budget-exhausted');
    expect(await op.ingest(wireJson(second))).toMatchObject({ kind: 'refused', reason: 'budget-exhausted' });
  });

  it('derives frozen canonical query and refuses caller-provided authority', async () => {
    const h = await harness({ record(_s, value) { value.storage = { mode: 2, relays: ['wss://z.example/', 'wss://a.example'], media: [] }; } });
    const op = await h.open({ relayIndex: 0, since: 10, until: NOW });
    expect(op.query.endpoint).toBe('wss://a.example'); expect(op.query.filter.limit).toBe(128);
    expect(op.query.filter.authors).toEqual(Object.values(h.s.fx.devices).map((d) => d.pubkey).sort());
    expect(op.query.filter['#v']).not.toContain(h.s.fx.vaults.dad.tiers.private);
    expect(Object.isFrozen(op.query)).toBe(true); expect(Object.isFrozen(op.query.filter)).toBe(true); expect(Object.isFrozen(op.query.filter.authors)).toBe(true);
    op.cancel();
    for (const options of [{ authors: [] }, { endpoint: 'wss://stranger.example' }, { limit: 257 }, { limit: 0 }, { relayIndex: -1 }, { since: 5, until: 4 }, { until: Infinity }]) {
      expect(await h.f.openFiniteFactReceive(options as OpenFiniteFactReceiveOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' });
    }
  });

  it('relay indices past the configured relays name the relays a storage change left, for fact repair only (spec 05 §1)', async () => {
    const h = await harness({ record(_s, value) { value.storage = { mode: 2, relays: ['wss://b.example', 'wss://a.example'], media: [] }; },
      repair: (records) => [{ record: records.at(-1)!.id, relays: ['wss://old.example', 'wss://a.example'] }] });
    const current = await h.open({ relayIndex: 1 });
    expect(current.query.endpoint).toBe('wss://b.example');
    current.cancel();
    // Catch-up, live and every other receive: the configured relays only.
    expect(await h.f.openFiniteFactReceive({ relayIndex: 2 })).toEqual({ kind: 'refused', reason: 'no-relays' });
    const repairing = await h.open({ relayIndex: 1, repair: true });
    expect(repairing.query.endpoint).toBe('wss://b.example');
    repairing.cancel();
    const old = await h.open({ relayIndex: 2, repair: true });
    expect(old.query.endpoint).toBe('wss://old.example');
    old.cancel();
    expect(await h.f.openFiniteFactReceive({ relayIndex: 3, repair: true })).toEqual({ kind: 'refused', reason: 'no-relays' });
    expect(await h.f.openFiniteFactReceive({ relayIndex: 0, repair: false } as unknown as OpenFiniteFactReceiveOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' });
  });

  it.each(['private', 'stranger', 'kind', 'time', 'signature', 'header'] as const)('does not persist %s candidates', async (which) => {
    const h = await harness(), op = await h.open({ since: 1_700_000_000, until: 1_700_000_000 });
    let event: VerifiedEvent = h.s.fact('dadPhone', 'dad', which === 'private' ? 'private' : 'family', entry());
    const template = { kind: event.kind, created_at: event.created_at, tags: event.tags, content: event.content };
    if (which === 'stranger') event = signDeterministic(template, newDeviceKey(insecureSeededRng('stranger')).secretKey);
    if (which === 'kind') event = signDeterministic({ ...template, kind: 1059 }, h.s.fx.devices.dadPhone.secretKey);
    if (which === 'time') event = signDeterministic({ ...template, created_at: template.created_at + 1 }, h.s.fx.devices.dadPhone.secretKey);
    if (which === 'header') event = signDeterministic({ ...template, tags: [...template.tags, ['v', h.s.fx.vaults.dad.tiers.family!]] }, h.s.fx.devices.dadPhone.secretKey);
    const raw = JSON.parse(wireJson(event)); if (which === 'signature') raw.sig = '00'.repeat(64);
    const commits = vi.spyOn(h.store, 'commit');
    expect(await op.ingest(JSON.stringify(raw))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 });
    expect(commits).not.toHaveBeenCalled(); expect((await h.store.readAll()).events.some((r) => r.id === event.id)).toBe(false); expect((await h.store.readAll()).parked.some((r) => r.id === event.id)).toBe(false);
  });

  it('a tombstone received over sync goes through the deletion barrier; a NIP-09 deletion from the author\'s device is never acted on (spec 05 §6 step 1, §7)', async () => {
    const h = await harness(), op = await h.open({ limit: 8 });
    const create = h.s.fact('dadPhone', 'dad', 'family', entry('Soon gone'));
    expect(await op.ingest(wireJson(create))).toMatchObject({ kind: 'processed', admitted: 1 });
    // A kind-5 deletion signed by the very device that wrote the entry is not a fact: dropped, nothing stored, the entry stays.
    const nip09 = signDeterministic({ kind: 5, created_at: NOW, content: '', tags: [['e', create.id], ['k', '4460']] }, h.s.fx.devices.dadPhone.secretKey);
    expect(await op.ingest(wireJson(nip09))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 });
    expect((await h.store.readAll()).events.some((r) => r.id === nip09.id)).toBe(false);
    expect(h.f.snapshot()!.model.acceptedFactIds.has(create.id)).toBe(true);
    // The tombstone hides the item at once; the batch confirms it, and after the hold the next settle erases it behind the barrier.
    const tomb = h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    const batch = h.s.batch('dadPhone');
    expect(await op.ingest(wireJson(tomb))).toMatchObject({ kind: 'processed', admitted: 1 });
    expect(await op.ingest(wireJson(batch))).toMatchObject({ kind: 'processed', admitted: 1 });
    expect(h.f.snapshot()!.model.deleted.has(create.id)).toBe(true);
    op.cancel();
    h.t.now = NOW + 7 * 86_400;
    // Any later commit settles: here an entry of this device's own.
    expect((await h.f.save({ vaultOwner: h.s.fx.people.mum.pubkey, tierName: 'private', content: entry('Later', 'ae'.repeat(16)) })).ok).toBe(true);
    expect((await h.store.deletedIds([create.id])).size).toBe(1);
    // The erased fact offered again by catch-up, live or repair is dropped at the barrier.
    const again = await h.open();
    expect(await again.ingest(wireJson(create))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 });
    expect((await h.store.readAll()).events.some((r) => r.id === create.id)).toBe(false);
  });

  it('parks missing fixed-tier keys while still enforcing actual recipient readership', async () => {
    const h = await harness({ roots: ['mum'] }), op = await h.open();
    const ev = h.s.fact('dadPhone', 'dad', 'family', entry());
    expect(await op.ingest(wireJson(ev))).toMatchObject({ kind: 'processed', admitted: 1 });
    expect((await h.store.parked()).find((value) => value.id === ev.id)).toBeDefined();
    expect(h.f.snapshot()!.model.acceptedFactIds.has(ev.id)).toBe(false);
  });

  it('reads directory-authorized unknown bootstrap authors without requiring local live binding', async () => {
    const h = await harness();
    // Remove Dad's binding rows from storage and rebuild, leaving his accepted directory discovery intact.
    await h.store.commit({ events: { del: h.s.events.filter((e) => e.pubkey === h.s.fx.devices.dadPhone.pubkey).map((e) => e.id) } });
    await h.f.receive([]);
    const op = await h.open(); expect(op.query.filter.authors).toContain(h.s.fx.devices.dadPhone.pubkey);
    const binding = h.s.events.find((e) => e.pubkey === h.s.fx.devices.dadPhone.pubkey && readFactTags(e)?.counter === 1)!;
    expect(await op.ingest(wireJson(binding))).toMatchObject({ kind: 'processed', admitted: 1 });
    // A different profile with no local binding is also permitted to read.
    op.cancel();
    await h.f.close();
    const unbound = newDeviceKey(insecureSeededRng('unbound-reader'));
    const f = await openFathom({ ...h.deps, device: unbound }); closing.push(f);
    const result = await f.openFiniteFactReceive({}); expect(result.kind).toBe('ready'); if (result.kind === 'ready') result.operation.cancel();
  });

  it('committed family changes revoke before observers; failed carrier cannot leak staged seed authority', async () => {
    const h = await harness(), old = h.f.snapshot()!.records.at(-1)!.eventId;
    const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3, storage: { mode: 1 } }) });
    const carrier = h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'edit', set: { record: next } });
    const op = await h.open(), commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockRejectedValueOnce(Error('atomic failure'));
    expect(await op.ingest(wireJson(carrier))).toMatchObject({ kind: 'refused', reason: 'storage-error' });
    expect(h.f.snapshot()!.records.at(-1)!.eventId).toBe(old);
    await h.f.receive([]); expect(h.f.snapshot()!.records.at(-1)!.eventId).toBe(old);
    let revokedBeforeObserver = false; h.f.subscribe(() => { revokedBeforeObserver = op.signal.aborted; });
    h.store.commit = commit;
    expect(await op.ingest(wireJson(carrier))).toMatchObject({ kind: 'processed', admitted: 1, scope: 'changed' });
    expect(revokedBeforeObserver).toBe(true); expect(h.f.snapshot()!.records.at(-1)!.eventId).toBe(next.id);
    expect(await h.f.openFiniteFactReceive({})).toMatchObject({ kind: 'refused', reason: 'not-mode2' });
  });

  it('refresh revokes synchronously and ordinary fact settlement does not change semantic scope', async () => {
    const h = await harness(), op = await h.open();
    await h.f.receive([h.s.fact('dadPhone', 'dad', 'family', entry())]); expect(op.signal.aborted).toBe(false);
    const refreshing = h.f.refreshKeys(); expect(op.signal.aborted).toBe(true); await refreshing;
    expect(await op.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'stale-scope' });
  });
});

describe('finite ingress cancellation and physical settlement', () => {
  it('cancels queued ingress without reading, retaining the physical reservation until the lock callback returns', async () => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    const holding = h.locks.withLock('fathom-write-' + dbName(h.deps.device.pubkey), async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const reads = vi.spyOn(h.store, 'readAll'), commits = vi.spyOn(h.store, 'commit');
    const pending = op.ingest(wireJson(h.s.fact('dadPhone', 'dad', 'family', entry())));
    op.cancel(); expect(op.signal.aborted).toBe(true);
    expect(await h.f.openFiniteFactReceive({})).toEqual({ kind: 'refused', reason: 'busy' });
    release.resolve(); await holding;
    expect(await pending).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    expect(reads).not.toHaveBeenCalled(); expect(commits).not.toHaveBeenCalled();
    const next = await h.open(); expect(next.signal.aborted).toBe(false);
  });

  it('does not free a cancelled blocked raw inventory read, or dispatch its next read/commit', async () => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<Awaited<ReturnType<Store['readAll']>>>();
    const rows = await h.store.readAll();
    const reads = vi.spyOn(h.store, 'readAll').mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const commits = vi.spyOn(h.store, 'commit'), deleted = vi.spyOn(h.store, 'deletedIds');
    const pending = op.ingest(wireJson(h.s.fact('dadPhone', 'dad', 'family', entry()))); await entered.promise;
    op.cancel(); let settled = false; void pending.then(() => { settled = true; });
    for (let n = 0; n < 10; n++) { expect(await h.f.openFiniteFactReceive({})).toEqual({ kind: 'refused', reason: 'busy' }); }
    expect(settled).toBe(false); expect(reads).toHaveBeenCalledTimes(1); expect(deleted).not.toHaveBeenCalled(); expect(commits).not.toHaveBeenCalled();
    release.resolve(rows); expect(await pending).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    expect(deleted).not.toHaveBeenCalled(); expect(commits).not.toHaveBeenCalled();
    (await h.open()).cancel();
  });

  it('zeros partial candidate roots immediately on cancellation and late arrays on return, with no later read', async () => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<Uint8Array | null>();
    const get = h.keys.get.bind(h.keys), owned: Uint8Array[] = []; let readCount = 0;
    vi.spyOn(h.keys, 'get').mockImplementation(async (name) => {
      readCount++; if (readCount === 2) { entered.resolve(); return release.promise; }
      const value = await get(name); if (value) owned.push(value); return value;
    });
    const commits = vi.spyOn(h.store, 'commit');
    const pending = op.ingest(wireJson(h.s.fact('dadPhone', 'dad', 'family', entry()))); await entered.promise;
    expect(owned.length).toBeGreaterThan(0); expect(owned.some((a) => a.some((b) => b !== 0))).toBe(true);
    op.cancel(); expect(owned.every((a) => a.every((b) => b === 0))).toBe(true);
    expect(await h.f.openFiniteFactReceive({})).toMatchObject({ kind: 'refused', reason: 'busy' });
    const late = new Uint8Array(32).fill(8); release.resolve(late);
    expect(await pending).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    expect(late).toEqual(new Uint8Array(32)); expect(readCount).toBe(2); expect(commits).not.toHaveBeenCalled();
  });

  it('cancellation during final rebuild bookkeeping prevents commit and leaves the current ring usable', async () => {
    const h = await harness(), op = await h.open(), commits = vi.spyOn(h.store, 'commit');
    const keyGet = h.keys.get.bind(h.keys); let building = false;
    vi.spyOn(h.keys, 'get').mockImplementation(async (name) => { building = true; return keyGet(name); });
    h.clockHook(() => { if (building) op.cancel(); });
    expect(await op.ingest(wireJson(h.s.fact('dadPhone', 'dad', 'family', entry())))).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    expect(commits).not.toHaveBeenCalled(); h.clockHook();
    const saved = await h.f.save({ vaultOwner: h.deps.person, tierName: 'private', content: entry('Still writable') }); expect(saved.ok).toBe(true);
  });

  it('observes an already-dispatched commit and adopts its honest prefix with a usable ring after caller-only abort', async () => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    const commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementationOnce(async (write) => { entered.resolve(); await release.promise; return commit(write); });
    const ev = h.s.fact('dadPhone', 'dad', 'family', entry());
    const pending = op.ingest(wireJson(ev)); await entered.promise; op.cancel();
    expect(await h.f.openFiniteFactReceive({})).toMatchObject({ kind: 'refused', reason: 'busy' });
    release.resolve(); expect(await pending).toMatchObject({ kind: 'processed', admitted: 1, scope: 'changed' });
    expect(h.f.snapshot()!.model.acceptedFactIds.has(ev.id)).toBe(true);
    expect((await h.f.save({ vaultOwner: h.deps.person, tierName: 'private', content: entry('After dispatch') })).ok).toBe(true);
    (await h.open()).cancel();
  });

  it('close revokes before callbacks and wipes pending-commit key copies synchronously', async () => {
    const h = await harness(), op = await h.open(), entered = deferred<void>(), release = deferred<void>();
    const get = h.keys.get.bind(h.keys), owned: Uint8Array[] = [];
    vi.spyOn(h.keys, 'get').mockImplementation(async (name) => { const bytes = await get(name); if (bytes) owned.push(bytes); return bytes; });
    const commit = h.store.commit.bind(h.store);
    vi.spyOn(h.store, 'commit').mockImplementationOnce(async (write) => { entered.resolve(); await release.promise; return commit(write); });
    const pending = op.ingest(wireJson(h.s.fact('dadPhone', 'dad', 'family', entry()))); await entered.promise;
    expect(owned.length).toBeGreaterThan(0); const closing = h.f.close();
    expect(op.signal.aborted).toBe(true); expect(owned.every((a) => a.every((b) => b === 0))).toBe(true);
    release.resolve(); await pending; await closing; expect(h.f.snapshot()).toBeNull();
  });
});

/** Test the private owner with genuine immutable session snapshots, keeping impossible reentry under injected ports explicit. */
async function ownerHarness() {
  const h = await harness(); let snap = h.f.snapshot(), alive = true, writable = true, config = 'a', access = '1';
  let normalizeHook: (() => void) | undefined;
  const receive = vi.fn(async (_raw: unknown, guard: Parameters<FiniteReceiverDeps['receive']>[1]) => { guard.assertCurrent(); return { admitted: 0 as const, dropped: 1 as const }; });
  const deps: FiniteReceiverDeps = {
    person: h.deps.person, device: h.deps.device.pubkey, open: () => alive, writable: () => writable, snapshot: () => snap,
    configsKey: () => config, keyAccessRevision: () => access, hasAnyReadableEpoch: () => false, canReadEpoch: () => false,
    codec: { ...browserEndpointCodec, normalize: (storage) => { normalizeHook?.(); return browserEndpointCodec.normalize(storage); } },
    locked: async (fn) => fn(), receive,
    factMetadataPage: options => h.store.factMetadataPage(options), factMetadataRevision: async () => (await h.store.factIdsHeld([])).revision,
  };
  const owner = createFiniteReceiver(deps);
  const open = async (opts: OpenFiniteFactReceiveOptions = {}) => { const result = await owner.open(opts); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.operation; };
  return { ...h, owner, open, receive, deps, setSnapshot: (value: typeof snap) => { snap = value; }, setAlive: (value: boolean) => { alive = value; }, setWritable: (value: boolean) => { writable = value; }, setConfig: (value: string) => { config = value; }, setAccess: (value: string) => { access = value; }, normalizeHook: (hook?: () => void) => { normalizeHook = hook; } };
}

describe('finite owner bounded admission and callback isolation', () => {
  it('reserves before callback-bearing current-scope validation, so codec reentry cannot launch another ingress', async () => {
    const h = await ownerHarness(), op = await h.open(); let nested: Promise<unknown> | undefined;
    h.normalizeHook(() => { if (!nested) { h.normalizeHook(); nested = op.ingest('{}'); } });
    expect(await op.ingest('{}')).toMatchObject({ kind: 'processed', progress: { attempted: 1 } });
    expect(await nested).toMatchObject({ kind: 'refused', reason: 'busy' }); expect(h.receive).toHaveBeenCalledTimes(1);
  });
  it('fails closed on reentrant policy checks and on callback-caused snapshot changes before dispatch', async () => {
    const h = await ownerHarness(), op = await h.open();
    h.normalizeHook(() => { h.normalizeHook(); h.owner.revalidate(); });
    expect(await op.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); expect(h.receive).not.toHaveBeenCalled();
    const next = await h.open(); h.normalizeHook(() => { h.normalizeHook(); h.setSnapshot({ ...h.f.snapshot()! }); });
    expect(await next.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); expect(h.receive).not.toHaveBeenCalled();
  });
  it.each(['config', 'keys', 'record'] as const)('revokes %s semantic change synchronously before observers', async (which) => {
    const h = await ownerHarness(), op = await h.open();
    if (which === 'config') h.setConfig('b');
    if (which === 'keys') h.setAccess('2');
    if (which === 'record') { const snap = h.f.snapshot()!; h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...snap.ledger.record, eventId: 'aa'.repeat(32) } } }); }
    h.owner.revalidate(); expect(op.signal.aborted).toBe(true);
    expect(await op.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); expect(h.receive).not.toHaveBeenCalled();
  });
  it('uses requested count as an exact attempt budget, including invalid shapes and duplicates', async () => {
    const h = await ownerHarness(), op = await h.open({ limit: 2 });
    expect(await op.ingest('{}')).toMatchObject({ kind: 'processed', progress: { attempted: 1, attemptedBytes: 2 } });
    expect(await op.ingest('{}')).toMatchObject({ kind: 'processed', scope: 'exhausted', progress: { attempted: 2, attemptedBytes: 4 } });
    expect(await op.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'budget-exhausted', progress: { attempted: 2 } }); expect(h.receive).toHaveBeenCalledTimes(2);
  });
  it('caps actual UTF8 per wire and aggregate attempted bytes, with no truncation', async () => {
    const h = await ownerHarness(), op = await h.open();
    expect(await op.ingest('"' + 'é'.repeat(1024 * 1024) + '"')).toMatchObject({ kind: 'refused', reason: 'invalid-input' }); expect(h.receive).not.toHaveBeenCalled();
    const next = await h.open(), wire = ' '.repeat(2 * 1024 * 1024 - 2) + '{}';
    for (let n = 0; n < 8; n++) expect(await next.ingest(wire)).toMatchObject({ kind: 'processed', progress: { attemptedBytes: (n + 1) * wire.length } });
    expect(await next.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'budget-exhausted', progress: { attempted: 9, attemptedBytes: 16 * 1024 * 1024 } });
    expect(h.receive).toHaveBeenCalledTimes(8);
  });
  it('captures options before queued creation and prevents an old cancelled capability retiring a successor', async () => {
    const h = await ownerHarness(), entered = deferred<void>(), release = deferred<void>();
    let block = true; h.deps.locked = async (fn) => { if (block) { entered.resolve(); await release.promise; } return fn(); };
    const options = { limit: 2, since: 5 }, pending = h.owner.open(options); await entered.promise; options.limit = 256; options.since = 50;
    expect(await h.owner.open({})).toMatchObject({ kind: 'refused', reason: 'busy' }); release.resolve();
    const result = await pending; expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error('no operation');
    expect(result.operation.query.filter).toMatchObject({ limit: 2, since: 5 }); result.operation.cancel(); block = false;
    const next = await h.open(); result.operation.cancel(); expect(next.signal.aborted).toBe(false); next.cancel();
  });
  it('wires caller cancellation once, then uses only the owned native signal', async () => {
    const h = await ownerHarness(); let reads = 0, armed = false;
    const signal = { get aborted() { reads++; if (armed) throw Error('late caller getter'); return false; }, addEventListener() {}, removeEventListener() {} } as unknown as AbortSignal;
    const op = await h.open({ signal }), initial = reads; armed = true;
    expect(await op.ingest('{}')).toMatchObject({ kind: 'processed' }); expect(reads).toBe(initial); op.cancel();
  });
});

describe('actual child audience epochs and final raw sink', () => {
  const AUD = 'a7'.repeat(16);
  function addAudience(s: ReturnType<typeof scenario>, value: Record<string, unknown>) {
    const vaults = value.vaults as { pubkey: string; tiers: Record<string, string> }[];
    vaults.find((v) => v.pubkey === s.fx.people.mum.pubkey)!.tiers['a:' + AUD] = AUD;
  }
  const audienceFact = (h: Awaited<ReturnType<typeof harness>>, n: number, content?: string) => {
    const v = h.s.fx.vaults.mum, epoch = epochId(n, v.root);
    const result = sealFact({ key: h.s.fx.devices.mumPhone, tierId: AUD, epochId: epoch, tierKey: tierKey(v.root, epoch, AUD), content: { v: 1, l: '999', ...entry() }, counter: 100, createdAt: NOW, rng: insecureSeededRng('audience-' + n) });
    return content === undefined ? result : signDeterministic({ kind: result.kind, created_at: result.created_at, tags: result.tags, content }, h.s.fx.devices.mumPhone.secretKey);
  };
  it('queries a held child audience but refuses future/malformed headers before Store; guardian root cannot impersonate child', async () => {
    const h = await harness({ person: 'sam', roots: ['sam'], record: addAudience, async keys(s, ks) { const v = s.fx.vaults.mum, ep = epochId(1, v.root); await storeEpochKey(ks, AUD, ep, tierKey(v.root, ep, AUD)); } });
    const op = await h.open(); expect(op.query.filter['#v']).toContain(AUD); expect(op.query.filter['#v']).not.toContain(h.s.fx.vaults.sam.tiers.keepers);
    const commit = vi.spyOn(h.store, 'commit');
    for (const ev of [audienceFact(h, 2), audienceFact(h, 1, 'not-base64')]) {
      expect(await op.ingest(wireJson(ev))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 });
      expect(commit).not.toHaveBeenCalled(); expect((await h.store.readAll()).parked.some((r) => r.id === ev.id)).toBe(false);
    }
    expect(await op.ingest(wireJson(audienceFact(h, 1)))).toMatchObject({ kind: 'processed', admitted: 1 });
    // Guardian can read future epochs from its real root, which cannot authorize the separate child facade.
    const guardian = await harness({ record: addAudience }); const guardianOp = await guardian.open();
    expect(await guardianOp.ingest(wireJson(audienceFact(guardian, 2)))).toMatchObject({ kind: 'processed', admitted: 1 });
    const sibling = await harness({ person: 'sam', roots: ['sam'], record: addAudience });
    const siblingOp = await sibling.open(); expect(siblingOp.query.filter['#v']).not.toContain(AUD);
    expect(await siblingOp.ingest(wireJson(audienceFact(sibling, 1)))).toMatchObject({ kind: 'processed', admitted: 0 });
  });

  it('checks typed event barriers while equal-hex blob barriers do not block fact admission', async () => {
    const h = await harness(), ev = h.s.fact('dadPhone', 'dad', 'family', entry());
    await h.store.commit({ deleted: { put: [{ type: 'event', id: ev.id, cause: 'fe'.repeat(32), author: ev.pubkey, c: 1, at: NOW }] } });
    const op = await h.open(); const commit = vi.spyOn(h.store, 'commit');
    expect(await op.ingest(wireJson(ev))).toMatchObject({ kind: 'processed', admitted: 0 }); expect(commit).not.toHaveBeenCalled();
    await h.store.commit({ deleted: { del: [{ type: 'event', id: ev.id }], put: [{ type: 'blob', id: ev.id, cause: 'fe'.repeat(32), author: null, c: null, at: NOW }] } });
    expect(await op.ingest(wireJson(ev))).toMatchObject({ kind: 'processed', admitted: 1 });
  });

  it('checks cancellation after metadata RNG sealing and after raw commit method lookup, before dispatch', async () => {
    for (const point of ['sealing', 'lookup'] as const) {
      const h = await harness(), op = await h.open(), before = h.f.snapshot()!.records.at(-1)!.eventId;
      const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3, storage: { mode: 2, relays: ['wss://new.example'], media: [] } }) });
      const carrier = h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'edit', set: { record: next } });
      const rawCommit = h.store.commit.bind(h.store), dispatch = vi.fn(rawCommit);
      if (point === 'sealing') vi.spyOn(h.deps.rng, 'bytes').mockImplementation((n) => { op.cancel(); return new Uint8Array(n).fill(7); });
      Object.defineProperty(h.store, 'commit', { configurable: true, get() { if (point === 'lookup') op.cancel(); return dispatch; } });
      expect(await op.ingest(wireJson(carrier))).toMatchObject({ kind: 'refused', reason: 'cancelled' });
      expect(dispatch).not.toHaveBeenCalled(); expect(h.f.snapshot()!.records.at(-1)!.eventId).toBe(before);
      Object.defineProperty(h.store, 'commit', { configurable: true, value: rawCommit, writable: true });
    }
  });
});

describe('finite discovery and closed query bounds', () => {
  it('adds only this device positively accepted device-create discoveries, never other guardians remote discoveries', async () => {
    const h = await harness(), mine = newDeviceKey(insecureSeededRng('own-discovery')), remote = newDeviceKey(insecureSeededRng('remote-discovery'));
    // Use the authoritative deterministic device item function rather than a caller-invented author list.
    const { deviceItemId } = await import('../facts/fields');
    const create = (key: string) => ({ type: 'device' as const, item: deviceItemId(key), op: 'create' as const, set: { device: key, label: 'New', platform: 'web' } });
    const own = h.s.fact('mumPhone', 'sam', 'own', create(mine.pubkey)), learned = h.s.fact('dadPhone', 'sam', 'own', create(remote.pubkey));
    await h.f.receive([own, learned]);
    expect(h.f.snapshot()!.model.acceptedFactIds.has(own.id)).toBe(true); expect(h.f.snapshot()!.model.acceptedFactIds.has(learned.id)).toBe(true);
    const op = await h.open(); expect(op.query.filter.authors).toContain(mine.pubkey); expect(op.query.filter.authors).not.toContain(remote.pubkey);
  });

  it.each(['closed', 'not-writer', 'no-family', 'not-member', 'not-mode2', 'no-relays', 'ambiguous-policy', 'nothing-to-query', 'invalid-relay-config'] as const)('refuses %s authority before storage', async (reason) => {
    const h = await ownerHarness(), snap = h.f.snapshot()!, record = snap.ledger.record;
    let changed = record;
    if (reason === 'closed') h.setAlive(false);
    if (reason === 'not-writer') h.setWritable(false);
    if (reason === 'no-family') h.setSnapshot(null);
    if (reason === 'not-member') changed = { ...record, guardians: record.guardians.filter((p) => p.pubkey !== h.deps.person) };
    if (reason === 'not-mode2') changed = { ...record, storage: { mode: 1 } };
    if (reason === 'no-relays') changed = { ...record, storage: { mode: 2, relays: [], media: [] } };
    if (reason === 'invalid-relay-config') changed = { ...record, storage: { mode: 2, relays: ['not-a-relay'], media: [] } };
    if (reason === 'ambiguous-policy') changed = { ...record, devices: { ...record.devices, [h.deps.person]: [h.deps.person] } };
    if (reason === 'nothing-to-query') changed = { ...record, devices: {} };
    if (changed !== record) h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: changed } });
    if (reason === 'nothing-to-query') { const current = { ...snap, ledger: { ...snap.ledger, record: changed, facts: new Map() } }; h.setSnapshot(current); }
    expect(await h.owner.open({})).toMatchObject({ kind: 'refused', reason }); expect(h.receive).not.toHaveBeenCalled();
  });

  it('invalid media configuration cannot disable valid relay read authority', async () => {
    const h = await ownerHarness(), snap = h.f.snapshot()!;
    h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...snap.ledger.record, storage: { mode: 2, relays: ['wss://relay.example'], media: ['invalid-media'] } } } });
    (await h.open()).cancel();
  });

  it('accepts all2048 authors but refuses2049 without truncation; duplicates and cross-role ownership fail closed', async () => {
    const h = await ownerHarness(), snap = h.f.snapshot()!, record = snap.ledger.record;
    const authors = Array.from({ length: 2048 }, (_, n) => (n + 100_000).toString(16).padStart(64, '0'));
    const withAuthors = (keys: string[]) => h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...record, devices: { [h.deps.person]: keys } }, facts: new Map() } });
    withAuthors(authors); const op = await h.open(); expect(op.query.filter.authors).toEqual(authors); expect(op.query.filter.authors).toHaveLength(2048); op.cancel();
    withAuthors([...authors, 'ff'.repeat(32)]); expect(await h.owner.open({})).toMatchObject({ kind: 'refused', reason: 'scope-too-large' });
    h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...record, devices: { [h.deps.person]: [authors[0]!], [h.s.fx.people.dad.pubkey]: [authors[0]!] } }, facts: new Map() } });
    expect(await h.owner.open({})).toMatchObject({ kind: 'refused', reason: 'ambiguous-policy' });
  });

  it('accepts512 readable tiers but refuses513 or an ambiguous tier without truncation', async () => {
    const h = await ownerHarness(), snap = h.f.snapshot()!, record = snap.ledger.record;
    const other = record.vaults.filter((v) => v.pubkey !== h.deps.person), own = record.vaults.find((v) => v.pubkey === h.deps.person)!;
    // Six readable fixed tiers in the remaining vaults (Dad family + two children own/keepers = five).
    const otherReadable = 5, ids = Array.from({ length: 512 - otherReadable }, (_, n) => (n + 100_000).toString(16).padStart(32, '0'));
    const vaults = (values: string[]) => [...other, { ...own, tiers: Object.fromEntries(values.map((id) => ['a:' + id, id])) }];
    h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...record, vaults: vaults(ids) } } });
    const op = await h.open(); expect(op.query.filter['#v']).toHaveLength(512); op.cancel();
    h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...record, vaults: vaults([...ids, 'ff'.repeat(16)]) } } });
    expect(await h.owner.open({})).toMatchObject({ kind: 'refused', reason: 'scope-too-large' });
    h.setSnapshot({ ...snap, ledger: { ...snap.ledger, record: { ...record, vaults: [...other, { ...own, tiers: { first: ids[0]!, second: ids[0]! } }] } } });
    expect(await h.owner.open({})).toMatchObject({ kind: 'refused', reason: 'ambiguous-policy' });
  });

  it('uses the hard256 requested attempts and aborts its signal at the precise stop', async () => {
    const h = await ownerHarness(), op = await h.open({ limit: 256 });
    for (let n = 1; n <= 256; n++) expect(await op.ingest('{}')).toMatchObject({ kind: 'processed', scope: n === 256 ? 'exhausted' : 'live', progress: { attempted: n } });
    expect(op.signal.aborted).toBe(true); expect(op.signal.reason).toBe('budget-exhausted'); expect(h.receive).toHaveBeenCalledTimes(256);
    expect(await op.ingest('{}')).toMatchObject({ kind: 'refused', reason: 'budget-exhausted', progress: { attempted: 256 } });
  });
});

describe('finite owner lock/storage failures', () => {
  it('reports storage failure separately from invalid options and releases only its own reservation', async () => {
    const h = await ownerHarness(); h.deps.locked = async () => { throw Error('lock provider unavailable'); };
    expect(await h.owner.open({})).toEqual({ kind: 'refused', reason: 'storage-error' });
    h.deps.locked = async (fn) => fn(); (await h.open()).cancel();
  });
});

describe('conjunctive requested fact IDs', () => {
  it('keeps held private, erased and unknown requested IDs without querying local membership during opening', async () => {
    const h = await harness(), privateFact = h.s.fact('dadPhone', 'dad', 'private', entry()), erased = h.s.fact('dadPhone', 'dad', 'family', entry('Erased'));
    await h.store.commit({ events: { put: [privateFact, erased].map(row) }, deleted: { put: [{ type: 'event', id: erased.id, cause: 'fe'.repeat(32), author: null, c: null, at: NOW }] } });
    const membership = vi.spyOn(h.store, 'factIdsHeld'), metadata = vi.spyOn(h.store, 'factMetadataPage'), barriers = vi.spyOn(h.store, 'deletedIds'), commits = vi.spyOn(h.store, 'commit');
    const ids = [privateFact.id, erased.id, 'ff'.repeat(32)], op = await h.open({ ids });
    expect(op.query.filter.ids).toEqual([...ids].sort()); expect(membership).not.toHaveBeenCalled(); expect(metadata).not.toHaveBeenCalled(); expect(barriers).not.toHaveBeenCalled(); expect(commits).not.toHaveBeenCalled();
  });
  it('keeps requested IDs across lazy import and admits only their verified wires without authoring or ACK writes', async () => {
    const h = await harness(), requested = h.s.fact('dadPhone', 'dad', 'family', entry('Requested')), other = h.s.fact('dadPhone', 'dad', 'family', entry('Other', 'ad'.repeat(16)));
    const ids = [requested.id], pending = h.f.openFiniteFactReceive({ ids, limit: 3 }); ids[0] = other.id;
    const result = await pending; expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error('not ready');
    const op = result.operation; expect(op.query.filter.ids).toEqual([requested.id]); expect(Object.isFrozen(op.query.filter.ids)).toBe(true);
    expect(op.query.filter.kinds).toEqual([4460]); expect(op.query.filter.authors).toContain(requested.pubkey); expect(op.query.filter['#v']).toContain(readFactTags(requested)!.tierId);
    const counter = await h.store.meta(META.counter), outbox = await h.store.outbox(), commit = vi.spyOn(h.store, 'commit');
    expect(await op.ingest(wireJson(other))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1, progress: { attempted: 1 } }); expect(commit).not.toHaveBeenCalled();
    expect(await op.ingest(wireJson(requested))).toMatchObject({ kind: 'processed', admitted: 1, progress: { attempted: 2 } });
    expect(await op.ingest(wireJson(requested))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1, scope: 'exhausted', progress: { attempted: 3 } });
    expect(await h.store.meta(META.counter)).toBe(counter); expect(await h.store.outbox()).toEqual(outbox);
  });

  it('requested IDs never grant private, time, kind, author, signature or typed-barrier authority', async () => {
    const h = await harness(), privateFact = h.s.fact('dadPhone', 'dad', 'private', entry()), base = h.s.fact('dadPhone', 'dad', 'family', entry());
    const template = { kind: base.kind, created_at: base.created_at, tags: base.tags, content: base.content };
    const wrongTime = signDeterministic({ ...template, created_at: NOW + 1 }, h.s.fx.devices.dadPhone.secretKey);
    const wrongKind = signDeterministic({ ...template, kind: 1059 }, h.s.fx.devices.dadPhone.secretKey);
    const stranger = signDeterministic(template, newDeviceKey(insecureSeededRng('requested-stranger')).secretKey);
    const badSignature = { ...base, sig: '00'.repeat(64) };
    for (const event of [privateFact, wrongTime, wrongKind, stranger, badSignature]) {
      const op = await h.open({ ids: [event.id], until: NOW }); const commits = vi.spyOn(h.store, 'commit');
      expect(await op.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 }); expect(commits).not.toHaveBeenCalled(); op.cancel(); commits.mockRestore();
    }
    await h.store.commit({ deleted: { put: [{ type: 'event', id: base.id, cause: 'fe'.repeat(32), author: null, c: null, at: NOW }] } });
    const op = await h.open({ ids: [base.id] }), commits = vi.spyOn(h.store, 'commit');
    expect(await op.ingest(wireJson(base))).toMatchObject({ kind: 'processed', admitted: 0 }); expect(commits).not.toHaveBeenCalled();
  });

  it('reads some of the devices it may ask for by themselves: only narrower, never one it may not ask for', async () => {
    const h = await harness(), whole = await h.open({}), all = [...whole.query.filter.authors], tiers = whole.query.filter['#v']; whole.cancel();
    const dad = h.s.fx.devices.dadPhone.pubkey, mum = h.s.fx.devices.mumPhone.pubkey; expect(all).toEqual(expect.arrayContaining([dad, mum]));
    const his = h.s.fact('dadPhone', 'dad', 'family', entry()), hers = h.s.fact('mumPhone', 'mum', 'family', entry('Hers', 'be'.repeat(16)));
    const op = await h.open({ authors: [dad] }); expect(op.query.filter.authors).toEqual([dad]); expect(op.query.filter['#v']).toEqual(tiers);
    expect(await op.ingest(wireJson(hers))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 }); expect(await op.ingest(wireJson(his))).toMatchObject({ kind: 'processed', admitted: 1 }); op.cancel();
    const stranger = newDeviceKey(insecureSeededRng('a stranger')).pubkey, refused = (input: unknown) => h.f.openFiniteFactReceive(input as OpenFiniteFactReceiveOptions);
    for (const authors of [[stranger], [dad, stranger]]) expect(await refused({ authors })).toMatchObject({ kind: 'refused', reason: 'nothing-to-query' });
    for (const authors of [[], ['x'], 'a'.repeat(64)]) expect(await refused({ authors })).toMatchObject({ kind: 'refused', reason: 'invalid-options' });
  });

  it('captures IDs before codec and queued-lock callbacks, and keeps default attempt budget independent', async () => {
    const h = await ownerHarness(), ids = Array.from({ length: 256 }, (_, n) => (n + 1).toString(16).padStart(64, '0')), expected = [...ids];
    h.normalizeHook(() => { ids.fill('ff'.repeat(32)); });
    const op = await h.open({ ids }); expect(op.query.filter.ids).toEqual(expected); expect(op.query.filter.limit).toBe(128);
    for (let n = 1; n <= 128; n++) expect(await op.ingest('{}')).toMatchObject({ kind: 'processed', progress: { attempted: n } });
    expect(op.signal.reason).toBe('budget-exhausted'); expect(h.receive).toHaveBeenCalledTimes(128);
    h.normalizeHook(); const values = [expected[0]!], entered = deferred<void>(), release = deferred<void>();
    h.deps.locked = async fn => { entered.resolve(); await release.promise; return fn(); };
    const pending = h.open({ ids: values }); await entered.promise; values[0] = expected[1]!; release.resolve();
    expect((await pending).query.filter.ids).toEqual([expected[0]]);
  });

  it('rejects invalid ID inputs before storage in both lazy and already-loaded facade paths', async () => {
    for (const warm of [false, true]) {
      const h = await harness(); if (warm) (await h.open()).cancel();
      const reads = vi.spyOn(h.store, 'factIdsHeld'), pages = vi.spyOn(h.store, 'factMetadataPage'), commits = vi.spyOn(h.store, 'commit');
      for (const ids of [[], null, Array(1), Array(257).fill('ab'.repeat(32)), ['a'.repeat(63)], ['A'.repeat(64)]]) expect(await h.f.openFiniteFactReceive({ ids } as unknown as OpenFiniteFactReceiveOptions)).toEqual({ kind: 'refused', reason: 'invalid-options' });
      expect(reads).not.toHaveBeenCalled(); expect(pages).not.toHaveBeenCalled(); expect(commits).not.toHaveBeenCalled();
    }
  });
});
