import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { dbName, META } from '../../core/store/store';
import { DEVICE_SETUP_INDEX_META_NAME } from '../../core/keys/meta-seal';
import { claimDeviceSetupStore } from './device-setup-fresh-store';
import { openIdbStore } from './idb-store';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore, type DeviceSetupExistingCompletionStoreView } from './device-setup-existing-store';
const device = 'ab'.repeat(32), journal = 'device-setup:i1:' + '12'.repeat(32), proof = 'device-setup:p1:' + '34'.repeat(32);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
function proposal(): Record<string, string> { return { [journal]: 'completed', [proof]: 'ordinary proof', [META.anchor]: 'sealed anchor', [META.counter]: '0', [META.familyId]: 'sealed family', [META.highWater]: '9', [META.metaLock]: 'local lock', [META.mode]: '2', [META.records]: 'sealed records' }; }
async function harness() { const factory = new IDBFactory(), store = await openIdbStore({ factory, devicePubkey: device }); cleanup.push(() => store.close()); return { factory, store }; }
it('atomically commits every exact floor with journal/proof and grants no broader Store operation', async () => {
  const h = await harness(), committed = vi.fn(), input = proposal(); let retired!: DeviceSetupExistingCompletionStoreView;
  await h.store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: 'unchanged index' } });
  await withExistingDeviceSetupCompletionStore({ factory: h.factory, device, check() {}, async work(view) {
    retired = view; expect(Object.isFrozen(view)).toBe(true);
    for (const name of ['commit', 'commitSetupMeta', 'delete', 'close']) expect(Object.hasOwn(view, name)).toBe(false);
    await view.commitSetupCompletion(input, committed);
    for (const [name, value] of Object.entries(input)) expect(await view.meta(name)).toBe(value);
  } });
  expect(committed).toHaveBeenCalledTimes(1); expect(await h.store.meta(DEVICE_SETUP_INDEX_META_NAME)).toBe('unchanged index');
  expect((await h.store.readAll()).events).toEqual([]);
  await expect(retired.commitSetupCompletion(input, committed)).rejects.toMatchObject({ reason: 'retired' });
  await withExistingDeviceSetupStore({ factory: h.factory, device, check() {}, async work(view) { expect(Object.hasOwn(view, 'commitSetupCompletion')).toBe(false); } });
});
it('does not let extra JavaScript arguments widen the reserved-only writer', async () => {
  const h = await harness(), transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
  await expect(withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() {}, async work(view) {
    await Reflect.apply(view.commitSetupMeta, view, [proposal(), () => {}, true]);
  } })).rejects.toMatchObject({ reason: 'unsupported-schema' });
  expect(transaction.mock.calls.filter(args => args[1] === 'readwrite')).toHaveLength(0);
});
it('never creates an absent namespace or migrates an old existing schema', async () => {
  const factory = new IDBFactory(), work = vi.fn();
  await expect(withExistingDeviceSetupCompletionStore({ factory, device, check() {}, work })).rejects.toMatchObject({ reason: 'absent' });
  expect(work).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
  const claimed = await claimDeviceSetupStore(factory, device); claimed.close();
  await expect(withExistingDeviceSetupCompletionStore({ factory, device, check() {}, async work(view) { await view.commitSetupCompletion(proposal(), () => {}); } })).rejects.toMatchObject({ reason: 'unsupported-schema' });
  expect(await factory.databases()).toEqual([{ name: dbName(device), version: 1 }]);
});
it.each(['missing-floor', 'missing-journal', 'missing-proof', 'extra-journal', 'index', 'deletion', 'ordinary-extra', 'accessor', 'counter', 'mode', 'lamport', 'symbols', 'inherited', 'reentrant-prototype', 'oversized'] as const)('refuses %s before any native write', async mode => {
  const h = await harness(), transaction = vi.spyOn(IDBDatabase.prototype, 'transaction'), getter = vi.fn(() => 'secret'); let input = proposal();
  if (mode === 'missing-floor') delete input[META.records];
  if (mode === 'missing-journal') delete input[journal];
  if (mode === 'missing-proof') delete input[proof];
  if (mode === 'extra-journal') input['device-setup:i1:' + '56'.repeat(32)] = 'other journal';
  if (mode === 'index') input[DEVICE_SETUP_INDEX_META_NAME] = 'rewritten';
  if (mode === 'deletion') Object.defineProperty(input, proof, { value: null, enumerable: true });
  if (mode === 'ordinary-extra') input['ordinary-extra'] = 'forbidden';
  if (mode === 'accessor') Object.defineProperty(input, META.records, { enumerable: true, get: getter });
  if (mode === 'counter') input[META.counter] = '1';
  if (mode === 'mode') input[META.mode] = '3';
  if (mode === 'lamport') input[META.highWater] = '09';
  if (mode === 'symbols') Object.defineProperty(input, Symbol('hidden'), { value: 'hidden' });
  const inherited = Object.fromEntries(Array.from({ length: 8193 }, (_, i) => [String(i), 'inherited']));
  if (mode === 'inherited') input = Object.assign(Object.create(inherited) as Record<string, string>, input);
  if (mode === 'reentrant-prototype') input = new Proxy(Object.create(null) as Record<string, string>, { ownKeys(target) { Object.setPrototypeOf(target, inherited); return []; } });
  if (mode === 'oversized') input[META.metaLock] = 'x'.repeat(4097);
  const committed = vi.fn(); await expect(withExistingDeviceSetupCompletionStore({ factory: h.factory, device, check() {}, async work(view) { await view.commitSetupCompletion(input, committed); } })).rejects.toThrow();
  expect(getter).not.toHaveBeenCalled(); expect(committed).not.toHaveBeenCalled(); expect(transaction.mock.calls.filter(args => args[1] === 'readwrite')).toHaveLength(0);
  expect(await h.store.meta(META.familyId)).toBeNull();
});
it('owns all entries before native dispatch can mutate the proposed final floor', async () => {
  const h = await harness(), input = proposal(), put = IDBObjectStore.prototype.put; let changed = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta' && !changed) { changed = true; input[META.records] = 'changed'; } return put.apply(this, args); });
  await withExistingDeviceSetupCompletionStore({ factory: h.factory, device, check() {}, async work(view) { await view.commitSetupCompletion(input, () => {}); } });
  expect(changed).toBe(true); expect(await h.store.meta(META.records)).toBe('sealed records');
});
it('credits actual completion before logical cancellation and preserves falsy first failure', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put, committed = vi.fn(); let live = true;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta') request.addEventListener('success', () => { live = false; }); return request; });
  await expect(withExistingDeviceSetupCompletionStore({ factory: h.factory, device, check() { if (!live) throw 0; }, async work(view) { await view.commitSetupCompletion(proposal(), committed); } })).rejects.toBe(0);
  expect(committed).toHaveBeenCalledTimes(1); for (const [name, value] of Object.entries(proposal())) expect(await h.store.meta(name)).toBe(value);
});
it('owns the writer through abandoned commit and delayed actual terminal delivery', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), locks = inProcessLocks(), transaction = IDBDatabase.prototype.transaction, committed = vi.fn(); let settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args); if (args[1] === 'readwrite') {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = locks.withLock('writer', () => withExistingDeviceSetupCompletionStore({ factory: h.factory, device, check() {}, async work(view) {
    void view.commitSetupCompletion(proposal(), committed).catch(() => {}); await terminal.promise; throw 0;
  } }));
  void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise; await new Promise(resolve => setImmediate(resolve));
  try { expect(settled).toBe(false); expect(await locks.tryHold('writer')).toBeNull(); expect(committed).not.toHaveBeenCalled(); } finally { release.resolve(); }
  await expect(running).rejects.toBe(0); expect(committed).toHaveBeenCalledTimes(1); expect(await h.store.meta(META.records)).toBe('sealed records');
});
it('aborts every prior floor and proof if the final native floor dispatch throws', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put, committed = vi.fn(); let attempted = 0;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta' && ++attempted === Object.keys(proposal()).length) throw 0; return put.apply(this, args); });
  await expect(withExistingDeviceSetupCompletionStore({ factory: h.factory, device, check() {}, async work(view) { await view.commitSetupCompletion(proposal(), committed); } })).rejects.toBe(0);
  expect(attempted).toBe(Object.keys(proposal()).length); expect(committed).not.toHaveBeenCalled();
  for (const name of Object.keys(proposal())) expect(await h.store.meta(name)).toBeNull();
});
