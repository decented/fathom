import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, SESSION_COMMIT, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, dbName, type EventRow } from '../store/store';
import { createFiniteReceiver, type FiniteReceiverDeps } from './finite-receive';
import { signDeterministic } from '../../../../test/deterministic-sign';
import type { FactCandidateSelectionOperation, FiniteFactReceive, OpenFiniteFactReceiveOptions } from './finite-receive-types';
import { encodeFrame, U64_MAX } from './negentropy/codec';

const NOW = 1_800_000_000, closing: Fathom[] = [];
afterEach(async () => { for (const release of releases.splice(0)) release(); vi.restoreAllMocks(); for (const core of closing.splice(0)) await core.close(); });
async function fixture(options: OpenFiniteFactReceiveOptions = {}, person: 'mum' | 'sam' = 'mum') {
  const s = scenario(); s.standardFamily();
  const held = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: 'c1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Actual held fact' } });
  const foreign = s.fact('dadPhone', 'dad', 'private', { type: 'entry', item: 'c2'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Other private fact' } });
  const keys = memoryKeyStore(), store = memoryStore(), locks = inProcessLocks();
  for (const name of ['mum', 'dad', 'sam', 'ada'] as const) { const vault = s.fx.vaults[name]; await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32)); }
  const rows: EventRow[] = s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW }));
  await store.commit({ events: { put: rows }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const core = await openFathom({ store, keyStore: keys, locks, clock: { nowSeconds: () => NOW }, rng: insecureSeededRng('core-candidate-selection'), device: person === 'mum' ? s.fx.devices.mumPhone : s.fx.devices.samPhone, person: s.fx.people[person].pubkey, signer: null, outboxEndpoints: browserEndpointCodec }); closing.push(core);
  const opened = await core.openFiniteFactReceive(options); expect(opened.kind).toBe('ready'); if (opened.kind !== 'ready') throw Error(JSON.stringify(opened));
  return { s, core, store, keys, locks, held, foreign, operation: opened.operation };
}
const candidate = (h: Awaited<ReturnType<typeof fixture>>, item = 'c3'.repeat(16), tier: Parameters<ReturnType<typeof scenario>['fact']>[2] = 'family') => h.s.fact('dadPhone', 'dad', tier, { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Peer candidate' } });
async function selected(operation: FiniteFactReceive, ids: readonly string[]): Promise<FactCandidateSelectionOperation> {
  const result = await operation.select(ids); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.operation;
}
async function capture(operation: FiniteFactReceive) { const result = await operation.inventory(); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.inventory; }
it('issues a generation-bound candidate selection factory only on the actual Core finite operation', async () => {
  const h = await fixture(); await capture(h.operation);
  const select: unknown = Reflect.get(h.operation, 'select');
  expect(select).toBeTypeOf('function');
});
it('conjoins actual Core scope with selected IDs and verifies original signed ingress without authoring or receipts', async () => {
  const h = await fixture({ since: 0, until: NOW }), cut = await capture(h.operation), event = candidate(h), original = h.operation.query;
  const counter = await h.store.meta(META.counter), queue = await h.store.outbox();
  const child = await selected(h.operation, [event.id]);
  expect(child.query).toEqual({ ...original, filter: { ...original.filter, ids: [event.id] } }); expect(Object.isFrozen(child.query)).toBe(true); expect(Object.isFrozen(child.query.filter.ids)).toBe(true);
  expect(child.query.endpoint).toBe(cut.scope.endpoint); expect(h.operation.query).not.toHaveProperty('filter.ids');
  expect(await child.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 1, dropped: 0, scope: 'live', progress: { attempted: 1, admitted: 1 } });
  expect(h.core.snapshot()!.model.acceptedFactIds.has(event.id)).toBe(true); expect((await h.store.events()).find(value => value.id === event.id)).toMatchObject({ wire: wireJson(event), authored: false });
  expect(await h.store.meta(META.counter)).toBe(counter); expect(await h.store.outbox()).toEqual(queue); child.cancel(); await child.settled; expect(h.operation.signal.aborted).toBe(false);
});
it('rejects an otherwise authorized signed event outside selected IDs independently of the relay filter', async () => {
  const h = await fixture(); await capture(h.operation); const wanted = candidate(h), unsolicited = candidate(h, 'c4'.repeat(16)), child = await selected(h.operation, [wanted.id]);
  const commit = vi.spyOn(h.store, 'commit'); expect(await child.ingest(wireJson(unsolicited))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 }); expect(commit).not.toHaveBeenCalled();
  expect((await h.store.events()).some(row => row.id === unsolicited.id)).toBe(false); expect((await h.store.parked()).some(row => row.id === unsolicited.id)).toBe(false); child.cancel(); await child.settled;
});
it('retains candidate IDs already present as unreadable private facts instead of revealing raw membership', async () => {
  const h = await fixture(), cut = await capture(h.operation); expect(cut.points.map(point => point.id)).not.toContain(h.foreign.id);
  const lookup = vi.spyOn(h.store, 'factIdsHeld').mockImplementation(() => { expect.fail('raw membership must not suppress a peer candidate'); });
  const child = await selected(h.operation, [h.foreign.id, 'e1'.repeat(32)]); expect(child.query.filter.ids).toEqual([h.foreign.id, 'e1'.repeat(32)].sort()); expect(lookup).not.toHaveBeenCalled(); lookup.mockRestore();
  expect(child.query.filter['#v']).not.toContain(h.s.fx.vaults.dad.tiers.private); expect(await child.ingest(wireJson(h.foreign))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 }); child.cancel(); await child.settled;
});
it('intersects the original ID filter and refuses an empty intersection without a broad fallback', async () => {
  const first = 'e1'.repeat(32), second = 'e2'.repeat(32), h = await fixture({ ids: [first, second], since: 5, until: NOW }); await capture(h.operation);
  const child = await selected(h.operation, [second, 'e3'.repeat(32)]); expect(child.query.filter).toEqual({ ...h.operation.query.filter, ids: [second] }); child.cancel(); await child.settled;
  expect(await h.operation.select(['e3'.repeat(32)])).toEqual({ kind: 'refused', reason: 'nothing-to-query' }); expect(h.operation.signal.aborted).toBe(false);
});
it.each([[], Array(257).fill('e1'.repeat(32)), Array(1), ['E'.repeat(64)], ['e'.repeat(63)], [false], null, {}, undefined])('refuses malformed or unbounded IDs %j without metadata or payload dispatch', async ids => {
  const h = await fixture(); await capture(h.operation); const metadata = vi.spyOn(h.store, 'factMetadataPage'), payload = vi.spyOn(h.store, 'events');
  expect(await h.operation.select(ids as readonly string[])).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(metadata).not.toHaveBeenCalled(); expect(payload).not.toHaveBeenCalled(); expect(h.operation.signal.aborted).toBe(false);
});
it('owns and deduplicates indexed ID values without invoking an untrusted iterator', async () => {
  const h = await fixture(); await capture(h.operation); const ids = ['e2'.repeat(32), 'e1'.repeat(32), 'e2'.repeat(32)]; ids[Symbol.iterator] = () => { expect.fail('caller iterator'); };
  const promise = h.operation.select(ids); const result = await promise; expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error('fixture');
  ids[0] = 'e3'.repeat(32); expect(result.operation.query.filter.ids).toEqual(['e1'.repeat(32), 'e2'.repeat(32)]); result.operation.cancel(); await result.operation.settled;
});
it('requires successful inventory capture and never allocates a fresh generation for an old intent', async () => {
  const h = await fixture(), ids = new Proxy(['e1'.repeat(32)], { get() { expect.fail('IDs inspected before an actual captured cut'); } });
  expect(await h.operation.select(ids)).toEqual({ kind: 'refused', reason: 'stale-scope' });
  expect(await h.operation.reconcile({ maxItems: 0 })).toEqual({ kind: 'refused', reason: 'invalid-options' }); expect(await h.operation.select(ids)).toEqual({ kind: 'refused', reason: 'stale-scope' });
  await capture(h.operation); const child = await selected(h.operation, ['e1'.repeat(32)]); child.cancel(); await child.settled;
});
it('retains the captured generation after a genuine normal Core engine terminal exchange', async () => {
  const h = await fixture(), event = candidate(h), engine = await h.operation.reconcile(); expect(engine.kind).toBe('ready'); if (engine.kind !== 'ready') throw Error('fixture');
  const reply = encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex(event.id, 32)] }], 32768);
  const step = engine.operation.exchange(reply); expect(step.kind).toBe('finished'); if (step.kind !== 'finished') throw Error('fixture'); expect(step.needIds).toContain(event.id); await engine.operation.settled; expect(engine.operation.signal.aborted).toBe(true);
  const child = await selected(h.operation, step.needIds); expect(child.query.filter.ids).toEqual([event.id]); expect(await child.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 1 }); child.cancel(); await child.settled;
});
it('shares admission with inventory, engine, ordinary ingress and another selector before caller inspection', async () => {
  const h = await fixture(); await capture(h.operation); const child = await selected(h.operation, ['e1'.repeat(32)]), input = new Proxy(['e2'.repeat(32)], { get() { expect.fail('busy caller input inspected'); } });
  expect(await h.operation.select(input)).toEqual({ kind: 'refused', reason: 'busy' }); expect(await h.operation.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(await h.operation.reconcile()).toEqual({ kind: 'refused', reason: 'busy' }); expect(await h.operation.ingest('')).toMatchObject({ kind: 'refused', reason: 'busy', progress: { attempted: 0 } });
  child.cancel(); await child.settled; expect((await h.operation.inventory()).kind).toBe('ready');
});
it('retires selection before actual event-barrier dispatch without cancelling parent inbound authority', async () => {
  const h = await fixture(); await capture(h.operation); const child = await selected(h.operation, ['e1'.repeat(32)]), commit = h.store.commit.bind(h.store); let observed = false;
  vi.spyOn(h.store, 'commit').mockImplementation(async write => { if (write.deleted?.put?.some(row => row.type === 'event')) { observed = true; expect(child.signal.aborted).toBe(true); expect(h.operation.signal.aborted).toBe(false); } return commit(write); });
  await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'event', id: h.held.id, cause: null, author: null, c: null, at: NOW }] } }); expect(observed).toBe(true); await child.settled;
  expect(await child.ingest('')).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); expect(h.operation.signal.aborted).toBe(false); expect(await h.operation.select(['e1'.repeat(32)])).toEqual({ kind: 'refused', reason: 'stale-scope' });
  await capture(h.operation); const next = await selected(h.operation, ['e2'.repeat(32)]); expect(next.signal).not.toBe(child.signal); expect(await child.ingest('')).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); next.cancel(); await next.settled;
});
it('keeps equal-hex blob-purpose barriers independent from selected event IDs', async () => {
  const h = await fixture(); await capture(h.operation); const child = await selected(h.operation, [h.held.id]);
  await h.core[SESSION_COMMIT]({ deleted: { put: [{ type: 'blob', id: h.held.id, cause: null, author: null, c: null, at: NOW }] } }); expect(child.signal.aborted).toBe(false); child.cancel(); await child.settled; expect(h.operation.signal.aborted).toBe(false);
});
it('shares original attempt budgets across cancelled selections', async () => {
  const h = await fixture({ limit: 2 }); await capture(h.operation); const first = candidate(h), second = candidate(h, 'c5'.repeat(16)), child = await selected(h.operation, [first.id]);
  expect(child.query.filter.limit).toBe(2); expect(await child.ingest(wireJson(first))).toMatchObject({ kind: 'processed', scope: 'live', progress: { attempted: 1 } }); child.cancel(); await child.settled;
  const next = await selected(h.operation, [second.id]); expect(next.query.filter.limit).toBe(1); expect(await next.ingest(wireJson(second))).toMatchObject({ kind: 'processed', scope: 'exhausted', progress: { attempted: 2, admitted: 2 } }); await next.settled; expect(h.operation.signal.reason).toBe('budget-exhausted');
});
it('does not consult public selection signal methods when Core admits actual ingress', async () => {
  const h = await fixture(); await capture(h.operation); const event = candidate(h), child = await selected(h.operation, [event.id]);
  Object.defineProperty(child.signal, 'addEventListener', { get() { expect.fail('public signal used as Core work authority'); } });
  expect(await child.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 1 }); child.cancel(); await child.settled; expect(h.operation.signal.aborted).toBe(false);
});

function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
const releases: (() => void)[] = [];
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
async function controlled() {
  const h = await fixture(); h.operation.cancel(); let hook: (() => void) | undefined;
  const deps: FiniteReceiverDeps = {
    person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.mumPhone.pubkey,
    open: () => true, writable: () => true, snapshot: () => h.core.snapshot(),
    configsKey: () => 'actual-candidate-config', keyAccessRevision: () => 'actual-candidate-access', hasAnyReadableEpoch: () => false, canReadEpoch: () => false,
    codec: { ...browserEndpointCodec, normalize(storage) { hook?.(); return browserEndpointCodec.normalize(storage); } },
    locked: async fn => fn(), receive: async () => ({ admitted: 0, dropped: 1 }),
    factMetadataPage: (options, guard) => { guard.assertCurrent(); return h.store.factMetadataPage(options); },
    factMetadataRevision: async guard => { guard.assertCurrent(); return (await h.store.factIdsHeld([])).revision; },
  };
  const owner = createFiniteReceiver(deps), opened = await owner.open({}); expect(opened.kind).toBe('ready'); if (opened.kind !== 'ready') throw Error('fixture');
  await capture(opened.operation);
  return { ...h, deps, owner, operation: opened.operation, setHook(value?: () => void) { hook = value; } };
}
it.each(['length', 'own', 'value'] as const)('checks private erasure around candidate %s reflection and reads no later field', async field => {
  const h = await controlled(); let later = 0, nested: ReturnType<FiniteFactReceive['select']> | undefined;
  const retire = () => { nested = h.operation.select(['e2'.repeat(32)]); h.owner.retireInventory(); };
  const ids = new Proxy(['e1'.repeat(32), 'e2'.repeat(32)], {
    get(target, key, receiver) { if (key === '1') later++; if ((field === 'length' && key === 'length') || (field === 'value' && key === '0')) retire(); return Reflect.get(target, key, receiver); },
    getOwnPropertyDescriptor(target, key) { if (field === 'own' && key === '0') retire(); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  expect(await h.operation.select(ids)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(later).toBe(0); expect(h.operation.signal.aborted).toBe(false); h.owner.close();
});
it('owns deferred selection startup across immediate parent cancellation without reading IDs', async () => {
  const h = await controlled(), ids = new Proxy(['e1'.repeat(32)], { get() { expect.fail('cancelled startup inspected IDs'); } });
  const pending = h.operation.select(ids); h.operation.cancel(); expect(await h.owner.open({})).toEqual({ kind: 'refused', reason: 'busy' });
  expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); const next = await h.owner.open({}); expect(next.kind).toBe('ready'); if (next.kind === 'ready') next.operation.cancel(); h.owner.close();
});
it('reserves selection before policy callbacks and detects retirement before any candidate getter', async () => {
  const h = await controlled(); let nested: ReturnType<FiniteFactReceive['select']> | undefined;
  h.setHook(() => { h.setHook(); nested = h.operation.select(['e2'.repeat(32)]); h.owner.retireInventory(); });
  const ids = new Proxy(['e1'.repeat(32)], { get() { expect.fail('retired policy read candidate'); } });
  expect(await h.operation.select(ids)).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(h.operation.signal.aborted).toBe(false); h.owner.close();
});
it('keeps private erasure and intrinsic child abort authoritative when a public inventory abort throws', async () => {
  const h = await controlled(), child = await selected(h.operation, ['e1'.repeat(32)]);
  vi.spyOn(AbortController.prototype, 'abort').mockImplementation(() => { throw false; });
  expect(() => h.owner.retireInventory()).not.toThrow(); expect(child.signal.aborted).toBe(true); expect(await child.ingest('')).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); await child.settled; vi.restoreAllMocks(); h.owner.close();
});
it.each(['child', 'parent'] as const)('retains actual queued Core lock ownership after %s retirement without late Store reads', async how => {
  const h = await fixture(); await capture(h.operation); const event = candidate(h), child = await selected(h.operation, [event.id]);
  const entered = deferred(), body = deferred(); releases.push(body.resolve);
  const held = h.locks.withLock('fathom-write-' + dbName(h.s.fx.devices.mumPhone.pubkey), async () => { entered.resolve(); await body.promise; }); await entered.promise;
  const receive = vi.spyOn(h.store, 'events'), commit = vi.spyOn(h.store, 'commit'); const pending = child.ingest(wireJson(event)); let rawDone = false, settled = false; void pending.then(() => { rawDone = true; }); void child.settled.then(() => { settled = true; });
  if (how === 'parent') h.operation.cancel(); else child.cancel();
  await flush(); expect(child.signal.aborted).toBe(true); expect(rawDone).toBe(false); expect(settled).toBe(false); expect(await h.core.openFiniteFactReceive({})).toEqual({ kind: 'refused', reason: 'busy' }); expect(await h.operation.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(receive).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  body.resolve(); await held; expect(await pending).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await child.settled; expect(rawDone).toBe(true); expect(settled).toBe(true); expect(receive).not.toHaveBeenCalled();
  if (how !== 'parent') expect(h.operation.signal.aborted).toBe(false);
});
it('retains the admitted raw lock promise when private erasure retires a controlled queued child', async () => {
  const h = await controlled(), child = await selected(h.operation, ['e1'.repeat(32)]), entered = deferred(), body = deferred(); releases.push(body.resolve);
  h.deps.locked = async fn => { entered.resolve(); await body.promise; return fn(); }; const receive = vi.spyOn(h.deps, 'receive');
  const pending = child.ingest('{}'); await entered.promise; let settled = false; void child.settled.then(() => { settled = true; }); h.owner.retireInventory(); await flush();
  expect(child.signal.aborted).toBe(true); expect(h.operation.signal.aborted).toBe(false); expect(settled).toBe(false); expect(await h.operation.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(receive).not.toHaveBeenCalled();
  body.resolve(); expect(await pending).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); await child.settled; expect(receive).not.toHaveBeenCalled(); h.owner.close();
});
it.each(['cancel', 'keys', 'close'] as const)('retires selected authority on actual Core %s without adopting fresh scope', async how => {
  const h = await fixture(); await capture(h.operation); const child = await selected(h.operation, ['e1'.repeat(32)]);
  if (how === 'cancel') h.operation.cancel(); else if (how === 'keys') await h.core.refreshKeys(); else await h.core.close();
  expect(child.signal.aborted).toBe(true); await child.settled; expect(await child.ingest('')).toMatchObject({ kind: 'refused' });
});
it('keeps child readership despite all guardian roots being accidentally present', async () => {
  const h = await fixture({}, 'sam'); await capture(h.operation); const event = candidate(h, 'd1'.repeat(16), 'private'), child = await selected(h.operation, [event.id]);
  expect(child.query.filter['#v']).not.toContain(h.s.fx.vaults.dad.tiers.private); expect(await child.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 }); child.cancel(); await child.settled;
});
it.each(['signature', 'kind', 'time', 'schema'] as const)('candidate IDs retain original %s verification at actual Core ingress', async which => {
  const h = await fixture({ until: NOW }); await capture(h.operation); const base = candidate(h), template = { kind: base.kind, created_at: base.created_at, tags: base.tags, content: base.content };
  const event = which === 'signature' ? { ...base, sig: '00'.repeat(64) } : signDeterministic({ ...template, ...(which === 'kind' ? { kind: 1059 } : which === 'time' ? { created_at: NOW + 1 } : { tags: base.tags.filter(tag => tag[0] !== 'v') }) }, h.s.fx.devices.dadPhone.secretKey);
  const child = await selected(h.operation, [event.id]), commit = vi.spyOn(h.store, 'commit'); expect(await child.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 0, dropped: 1 }); expect(commit).not.toHaveBeenCalled(); child.cancel(); await child.settled;
});
it('preserves ordinary signed-envelope storage without accepting unusable encrypted content into the model', async () => {
  const h = await fixture(); await capture(h.operation); const base = candidate(h), event = signDeterministic({ kind: base.kind, created_at: base.created_at, tags: base.tags, content: 'invalid-encrypted-fact' }, h.s.fx.devices.dadPhone.secretKey), child = await selected(h.operation, [event.id]);
  expect(await child.ingest(wireJson(event))).toMatchObject({ kind: 'processed', admitted: 1 }); expect([...(await h.store.events()), ...(await h.store.parked())].find(row => row.id === event.id)?.wire).toBe(wireJson(event)); expect(h.core.snapshot()!.model.acceptedFactIds.has(event.id)).toBe(false); child.cancel(); await child.settled;
});
it('owns an actual dispatched KeyStore read until raw return after child cancellation', async () => {
  const h = await fixture(); await capture(h.operation); const event = candidate(h), child = await selected(h.operation, [event.id]);
  const entered = deferred(), body = deferred(); releases.push(body.resolve); const get = h.keys.get.bind(h.keys); let late: Uint8Array | null = null;
  vi.spyOn(h.keys, 'get').mockImplementationOnce(async name => { entered.resolve(); await body.promise; return (late = await get(name)); }); const commit = vi.spyOn(h.store, 'commit');
  const pending = child.ingest(wireJson(event)); await entered.promise; child.cancel(); let settled = false; void child.settled.then(() => { settled = true; }); await flush();
  expect(settled).toBe(false); expect(await h.core.openFiniteFactReceive({})).toEqual({ kind: 'refused', reason: 'busy' }); expect(commit).not.toHaveBeenCalled();
  body.resolve(); expect(await pending).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await child.settled; expect(late).toEqual(new Uint8Array(32)); expect(commit).not.toHaveBeenCalled(); expect(h.operation.signal.aborted).toBe(false);
});
it('observes an already dispatched actual commit and reports its honest prefix after child-only cancellation', async () => {
  const h = await fixture(); await capture(h.operation); const event = candidate(h), child = await selected(h.operation, [event.id]), entered = deferred(), body = deferred(); releases.push(body.resolve);
  const commit = h.store.commit.bind(h.store); vi.spyOn(h.store, 'commit').mockImplementationOnce(async write => { entered.resolve(); await body.promise; return commit(write); });
  const pending = child.ingest(wireJson(event)); await entered.promise; child.cancel(); let settled = false; void child.settled.then(() => { settled = true; }); await flush();
  expect(settled).toBe(false); expect(await h.core.openFiniteFactReceive({})).toEqual({ kind: 'refused', reason: 'busy' }); body.resolve();
  expect(await pending).toMatchObject({ kind: 'processed', admitted: 1, scope: 'changed' }); await child.settled; expect(h.core.snapshot()!.model.acceptedFactIds.has(event.id)).toBe(true); expect(h.operation.signal.aborted).toBe(false);
  const next = await selected(h.operation, ['e1'.repeat(32)]); next.cancel(); await next.settled;
});
it('shares the exact aggregate UTF8 byte budget across cancelled children without resetting or truncating', async () => {
  const h = await controlled(), wire = '{}' + ' '.repeat(2 * 1024 * 1024 - 2), first = await selected(h.operation, ['e1'.repeat(32)]);
  for (let n = 1; n <= 4; n++) expect(await first.ingest(wire)).toMatchObject({ kind: 'processed', progress: { attempted: n, attemptedBytes: n * wire.length } });
  first.cancel(); await first.settled; const second = await selected(h.operation, ['e2'.repeat(32)]);
  for (let n = 5; n <= 8; n++) expect(await second.ingest(wire)).toMatchObject({ kind: 'processed', progress: { attempted: n, attemptedBytes: n * wire.length } });
  const receive = vi.spyOn(h.deps, 'receive'); expect(await second.ingest('é')).toMatchObject({ kind: 'refused', reason: 'budget-exhausted', progress: { attempted: 9, attemptedBytes: 16 * 1024 * 1024 } }); expect(receive).not.toHaveBeenCalled(); await second.settled; expect(h.operation.signal.reason).toBe('budget-exhausted'); h.owner.close();
});
