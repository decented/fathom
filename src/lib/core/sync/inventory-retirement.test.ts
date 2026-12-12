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
import { META, type EventRow, type Write } from '../store/store';
import { createFiniteReceiver, type FiniteReceiverDeps } from './finite-receive';
import type { FactInventoryResult, FactInventorySnapshot } from './finite-receive-types';
const NOW = 1_800_000_000, DAY = 86_400, ITEM = 'ad'.repeat(16), OTHER = 'ae'.repeat(16);
const cleanup: Fathom[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const fn of unblock.splice(0)) fn(); vi.restoreAllMocks(); for (const f of cleanup.splice(0)) await f.close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const content = (text: string, item = ITEM) => ({ type: 'entry' as const, item, op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } });
async function fixture() {
  const s = scenario(); s.standardFamily();
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: s.fx.recordEvents.at(-1)! } });
  const victim = s.fact('mumPhone', 'mum', 'family', content('An old signed family fact'));
  const tomb = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'tombstone' }); s.batch('mumPhone');
  const keys = memoryKeyStore(), store = memoryStore(), locks = inProcessLocks(), time = { now: NOW };
  for (const name of ['mum', 'dad', 'sam', 'ada'] as const) { const v = s.fx.vaults[name]; await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); }
  const rows: EventRow[] = s.events.filter(e => e.id !== tomb.id).map(e => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: false, storedAt: NOW }));
  await store.commit({ events: { put: rows }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)), [META.counter]: String(Math.max(...s.events.filter(e => e.pubkey === s.fx.devices.mumPhone.pubkey).map(e => readFactTags(e)?.counter ?? 0))) }) });
  const f = await openFathom({ store, keyStore: keys, locks, clock: { nowSeconds: () => time.now }, rng: insecureSeededRng('inventory-retirement'), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec }); cleanup.push(f);
  expect((await f.receive([JSON.parse(wireJson(tomb))])).stored).toContain(tomb.id);
  expect(f.snapshot()!.ledger.facts.get(tomb.id)!.batchN).not.toBeNull();
  const ready = await f.openFiniteFactReceive({}); expect(ready.kind).toBe('ready'); if (ready.kind !== 'ready') throw Error(JSON.stringify(ready));
  const op = ready.operation;
  const result = await op.inventory(); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result));
  const cut = result.inventory;
  expect(cut.points.some(p => p.id === victim.id)).toBe(true);
  const save = () => f.save({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'family', content: content('Another item triggers the settle', OTHER) });
  return { s, f, store, keys, locks, time, victim, tomb, op, cut, save };
}
it('retires observed inventory metadata when actual confirmed history erases, while ingress authority stays live', async () => {
  const h = await fixture(); h.time.now += 7 * DAY;
  expect(await h.save()).toMatchObject({ ok: true });
  expect((await h.store.deletedIds([h.victim.id])).has(h.victim.id)).toBe(true);
  expect((await h.store.events()).some(e => e.id === h.victim.id)).toBe(false);
  expect(h.op.signal.aborted).toBe(false);
  expect(h.cut.signal.aborted).toBe(true);
});

const inventory = (result: FactInventoryResult): FactInventorySnapshot => { expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result)); return result.inventory; };
const eventBarrier = (id: string): Write => ({ deleted: { put: [{ type: 'event', id, cause: null, author: null, c: null, at: NOW }] } });
const erasesEvent = (write: Write) => write.deleted?.put?.some(row => row.type === 'event') === true;
it('retires before an actual unguarded erasure commit enters, before notifications, and keeps the queued next capture physically owned', async () => {
  const h = await fixture(), entered = deferred<void>(), body = deferred<void>(), commit = h.store.commit.bind(h.store); unblock.push(() => body.resolve());
  let atNotify: boolean | undefined; h.f.subscribe(() => { if (h.cut.signal.aborted) atNotify = true; });
  vi.spyOn(h.store, 'commit').mockImplementation(async write => { if (erasesEvent(write)) { expect(h.cut.signal.aborted).toBe(true); entered.resolve(); await body.promise; } await commit(write); });
  h.time.now += 7 * DAY; const save = h.save(); await entered.promise;
  expect(h.cut.signal.aborted).toBe(true); expect(h.op.signal.aborted).toBe(false); expect(h.f.writable).toBe(true);
  const next = h.op.inventory(); let finished = false; void next.then(() => { finished = true; });
  expect(await h.op.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(finished).toBe(false);
  body.resolve(); expect((await save).ok).toBe(true); const cut = inventory(await next);
  expect(atNotify).toBe(true); expect(cut.signal.aborted).toBe(false); expect(cut.signal).not.toBe(h.cut.signal);
  expect(cut.points.some(p => p.id === h.victim.id)).toBe(false); expect(h.cut.points.some(p => p.id === h.victim.id)).toBe(true);
});
it('retires before guarded raw ingress commit without cancelling the ingress learning that erasure', async () => {
  const h = await fixture(), commit = h.store.commit.bind(h.store); let observed = false;
  vi.spyOn(h.store, 'commit').mockImplementation(async write => { if (erasesEvent(write)) { observed = true; expect(h.cut.signal.aborted).toBe(true); expect(h.op.signal.aborted).toBe(false); } await commit(write); });
  h.time.now += 7 * DAY; const incoming = h.s.fact('dadPhone', 'dad', 'family', content('A newly received fact', OTHER));
  expect(await h.op.ingest(wireJson(incoming))).toMatchObject({ kind: 'processed', admitted: 1, scope: 'live' });
  expect(observed).toBe(true); expect(h.op.signal.aborted).toBe(false); expect((await h.store.deletedIds([h.victim.id])).has(h.victim.id)).toBe(true);
});
it('retires before actual restore event-barrier dispatch while an equal-hex blob barrier leaves the metadata fence live', async () => {
  const h = await fixture(), commit = h.store.commit.bind(h.store); let observed = false;
  await h.f[SESSION_COMMIT]({ deleted: { put: [{ type: 'blob', id: h.victim.id, cause: null, author: null, c: null, at: NOW }] } });
  expect(h.cut.signal.aborted).toBe(false); expect(h.op.signal.aborted).toBe(false);
  vi.spyOn(h.store, 'commit').mockImplementation(async write => { if (erasesEvent(write)) { observed = true; expect(h.cut.signal.aborted).toBe(true); } await commit(write); });
  await h.f[SESSION_COMMIT](eventBarrier(h.victim.id)); expect(observed).toBe(true); expect(h.op.signal.aborted).toBe(false);
  const cut = inventory(await h.op.inventory()); expect(cut.signal.aborted).toBe(false); expect(cut.points.some(p => p.id === h.victim.id)).toBe(false);
});
it.each([false, true])('keeps a metadata cut retired if an event-barrier acknowledgement rejects, after effect=%s', async effect => {
  const h = await fixture(), commit = h.store.commit.bind(h.store);
  vi.spyOn(h.store, 'commit').mockImplementation(async write => { if (!erasesEvent(write)) return commit(write); expect(h.cut.signal.aborted).toBe(true); if (effect) await commit(write); throw false; });
  await expect(h.f[SESSION_COMMIT](eventBarrier(h.victim.id))).rejects.toBe(false);
  expect(h.cut.signal.aborted).toBe(true); expect(h.cut.signal.reason).toBe('stale-scope'); expect(h.op.signal.aborted).toBe(false);
  expect((await h.store.deletedIds([h.victim.id])).has(h.victim.id)).toBe(effect);
  const cut = inventory(await h.op.inventory()); expect(cut.signal.aborted).toBe(false); expect(cut.points.some(p => p.id === h.victim.id)).toBe(!effect);
});
it('keeps a cut live across ordinary fact additions and serial captures without claiming its vector grows', async () => {
  const h = await fixture(), before = h.cut.points.map(p => p.id); const saved = await h.save(); expect(saved.ok).toBe(true); if (!saved.ok) throw Error(JSON.stringify(saved));
  expect(h.cut.signal.aborted).toBe(false); const next = inventory(await h.op.inventory()); expect(next.signal).toBe(h.cut.signal);
  expect(h.cut.points.map(p => p.id)).toEqual(before); expect(h.cut.points.some(p => p.id === saved.event.id)).toBe(false); expect(next.points.some(p => p.id === saved.event.id)).toBe(true);
  expect(Object.isFrozen(next)).toBe(true); expect(Object.isFrozen(next.points)).toBe(true); expect(Object.isFrozen(next.scope.filter.authors)).toBe(true);
  expect(Object.isFrozen(next.signal)).toBe(false);
});
it.each(['cancel', 'close', 'keys'] as const)('retires metadata and operation authority on actual %s', async action => {
  const h = await fixture();
  if (action === 'cancel') h.op.cancel(); else if (action === 'close') await h.f.close(); else await h.f.refreshKeys();
  expect(h.cut.signal.aborted).toBe(true); expect(h.op.signal.aborted).toBe(true);
  expect(await h.op.inventory()).toMatchObject({ kind: 'refused' }); expect(h.cut.points.some(p => p.id === h.victim.id)).toBe(true);
});
it.each(['unguarded', 'guarded', 'restore'] as const)('rechecks actual session retirement after synchronous metadata abort callbacks in %s dispatch', async path => {
  const h = await fixture(), commit = h.store.commit.bind(h.store); let dispatched = false, closing: Promise<void> | undefined;
  vi.spyOn(h.store, 'commit').mockImplementation(async write => { if (erasesEvent(write)) dispatched = true; await commit(write); });
  h.cut.signal.addEventListener('abort', () => { closing = h.f.close(); }, { once: true }); h.time.now += 7 * DAY;
  if (path === 'restore') await expect(h.f[SESSION_COMMIT](eventBarrier(h.victim.id))).rejects.toThrow('closed');
  else if (path === 'unguarded') await expect(h.save()).rejects.toThrow('closed');
  else { const incoming = h.s.fact('dadPhone', 'dad', 'family', content('Incoming during erasure', OTHER)); expect(await h.op.ingest(wireJson(incoming))).toMatchObject({ kind: 'refused', reason: 'closed' }); }
  expect(h.cut.signal.aborted).toBe(true); expect(dispatched).toBe(false); expect(closing).toBeDefined(); await closing;
  expect((await h.store.deletedIds([h.victim.id])).has(h.victim.id)).toBe(false);
});

async function controlled() {
  const h = await fixture(); h.op.cancel();
  const deps: FiniteReceiverDeps = {
    person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.mumPhone.pubkey,
    open: () => true, writable: () => true, snapshot: () => h.f.snapshot(), configsKey: () => 'actual-fixture-config', keyAccessRevision: () => 'actual-fixture-access',
    hasAnyReadableEpoch: () => false, canReadEpoch: () => false, codec: browserEndpointCodec,
    locked: async fn => fn(), receive: async () => ({ admitted: 0, dropped: 1 }),
    factMetadataPage: (options, guard) => { guard.assertCurrent(); return h.store.factMetadataPage(options); },
    factMetadataRevision: async guard => { guard.assertCurrent(); return (await h.store.factIdsHeld([])).revision; },
  };
  const owner = createFiniteReceiver(deps), result = await owner.open({}); expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw Error(JSON.stringify(result));
  const op = result.operation, cut = inventory(await op.inventory());
  return { ...h, owner, deps, op, cut };
}
it('retires every already-returned cut in one bounded generation and permits a fresh generation without opening another receiver', async () => {
  const h = await controlled(), second = inventory(await h.op.inventory()); expect(second.signal).toBe(h.cut.signal);
  h.owner.retireInventory(); h.owner.retireInventory(); expect(h.cut.signal.aborted).toBe(true); expect(second.signal.aborted).toBe(true); expect(h.op.signal.aborted).toBe(false);
  const next = inventory(await h.op.inventory()); expect(next.signal.aborted).toBe(false); expect(next.signal).not.toBe(h.cut.signal);
  h.owner.close(); expect(next.signal.aborted).toBe(true); expect(h.cut.signal.reason).toBe('stale-scope');
});
it('does not let an invalid inventory option retire an otherwise live cut', async () => {
  const h = await controlled(); expect(await h.op.inventory({ maxItems: 0 })).toEqual({ kind: 'refused', reason: 'invalid-options' });
  expect(h.cut.signal.aborted).toBe(false); expect(inventory(await h.op.inventory()).signal).toBe(h.cut.signal);
});
it('reserves before option getters and refuses a capture retired by its own options without raw metadata dispatch', async () => {
  const h = await controlled(), page = vi.spyOn(h.deps, 'factMetadataPage'); let busy: Promise<FactInventoryResult> | undefined;
  const result = await h.op.inventory({ get maxItems() { busy = h.op.inventory(); h.owner.retireInventory(); return 4096; } });
  expect(result).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(await busy).toEqual({ kind: 'refused', reason: 'busy' }); expect(page).not.toHaveBeenCalled();
  expect(h.op.signal.aborted).toBe(false); expect(h.cut.signal.aborted).toBe(true);
});
it.each(['page', 'revision'] as const)('retains actual pending %s ownership after metadata retirement, then refuses the whole cut and makes no later dispatch', async phase => {
  const h = await controlled(), entered = deferred<void>(), body = deferred<void>(); unblock.push(() => body.resolve());
  const page = h.deps.factMetadataPage, revision = h.deps.factMetadataRevision;
  const readPage = vi.fn(async (...args: Parameters<typeof page>) => { const result = await page(...args); if (phase === 'page') { entered.resolve(); await body.promise; } return result; });
  const readRevision = vi.fn(async (...args: Parameters<typeof revision>) => { const result = await revision(...args); if (phase === 'revision') { entered.resolve(); await body.promise; } return result; });
  h.deps.factMetadataPage = readPage; h.deps.factMetadataRevision = readRevision;
  const capture = h.op.inventory(); let settled = false; void capture.then(() => { settled = true; }); await entered.promise; h.owner.retireInventory();
  expect(h.cut.signal.aborted).toBe(true); expect(settled).toBe(false); expect(await h.op.inventory()).toEqual({ kind: 'refused', reason: 'busy' });
  expect(await h.owner.open({})).toEqual({ kind: 'refused', reason: 'busy' }); expect(h.op.signal.aborted).toBe(false);
  body.resolve(); expect(await capture).toEqual({ kind: 'refused', reason: 'stale-scope' });
  expect(readPage).toHaveBeenCalledTimes(1); expect(readRevision).toHaveBeenCalledTimes(phase === 'page' ? 0 : 1);
  h.deps.factMetadataPage = page; h.deps.factMetadataRevision = revision; expect(inventory(await h.op.inventory()).signal.aborted).toBe(false);
});
it('keeps an admitted lock promise reserved after cancellation until that actual promise retires', async () => {
  const h = await controlled(), entered = deferred<void>(), body = deferred<void>(), lock = h.deps.locked; unblock.push(() => body.resolve());
  h.deps.locked = async fn => { entered.resolve(); await body.promise; return lock(fn); };
  const page = vi.spyOn(h.deps, 'factMetadataPage'), capture = h.op.inventory(); await entered.promise; h.owner.retireInventory(); h.op.cancel();
  expect(await h.owner.open({})).toEqual({ kind: 'refused', reason: 'busy' }); expect(await h.op.inventory()).toEqual({ kind: 'refused', reason: 'busy' }); expect(page).not.toHaveBeenCalled();
  body.resolve(); expect(await capture).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(page).not.toHaveBeenCalled();
  h.deps.locked = lock; const ready = await h.owner.open({}); expect(ready.kind).toBe('ready'); if (ready.kind === 'ready') ready.operation.cancel();
});
it('does not publish a cut retired while the actual lock returns after the final metadata fence', async () => {
  const h = await controlled(), lock = h.deps.locked;
  h.deps.locked = async fn => { const result = await lock(fn); h.owner.retireInventory(); return result; };
  expect(await h.op.inventory()).toEqual({ kind: 'refused', reason: 'stale-scope' }); expect(h.cut.signal.aborted).toBe(true); expect(h.op.signal.aborted).toBe(false);
});
it('uses private retirement truth when a caller shadows the public native signal', async () => {
  const h = await controlled(), read = h.deps.factMetadataPage;
  Object.defineProperty(h.cut.signal, 'aborted', { value: false, configurable: true });
  h.deps.factMetadataPage = async (...args) => { const result = await read(...args); h.owner.retireInventory(); return result; };
  expect(await h.op.inventory()).toEqual({ kind: 'refused', reason: 'stale-scope' });
  const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
  expect(nativeAborted.call(h.cut.signal)).toBe(true); expect(h.cut.signal.aborted).toBe(false); expect(h.op.signal.aborted).toBe(false);
});
it('captures a fresh generation requested by the erasure callback only after the actual Core writer finishes', async () => {
  const h = await fixture(); let next: Promise<FactInventoryResult> | undefined;
  h.cut.signal.addEventListener('abort', () => { next = h.op.inventory(); }, { once: true });
  await h.f[SESSION_COMMIT](eventBarrier(h.victim.id)); expect(next).toBeDefined(); const cut = inventory(await next!);
  expect(h.cut.signal.aborted).toBe(true); expect(cut.signal.aborted).toBe(false); expect(cut.signal).not.toBe(h.cut.signal);
  expect(cut.points.some(p => p.id === h.victim.id)).toBe(false); expect(h.op.signal.aborted).toBe(false);
});
