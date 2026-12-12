import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { dbName, META } from '../../core/store/store';
import { DEVICE_SETUP_INDEX_META_NAME } from '../../core/keys/meta-seal';
import { claimDeviceSetupStore } from './device-setup-fresh-store';
import { openIdbStore } from './idb-store';
import { withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore, type DeviceSetupExistingJournalStoreView } from './device-setup-existing-store';
const device = 'ab'.repeat(32), journal = 'device-setup:i1:' + '12'.repeat(32), proof = 'device-setup:p1:' + '34'.repeat(32);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() { const factory = new IDBFactory(), store = await openIdbStore({ factory, devicePubkey: device }); cleanup.push(() => store.close()); return { factory, store }; }
it('commits reserved setup metadata atomically on the actual existing handle without granting ordinary writes to either facade', async () => {
  const h = await harness(), committed = vi.fn(); let retired!: DeviceSetupExistingJournalStoreView;
  await withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() {}, async work(view) {
    retired = view; expect(Object.hasOwn(view, 'commit')).toBe(false);
    await view.commitSetupMeta({ [journal]: 'sealed journal', [proof]: 'sealed chunk' }, committed);
    expect(committed).toHaveBeenCalledTimes(1); expect(await view.meta(journal)).toBe('sealed journal');
  } });
  await withExistingDeviceSetupStore({ factory: h.factory, device, check() {}, async work(view) { expect(Object.hasOwn(view, 'commitSetupMeta')).toBe(false); } });
  await expect(retired.commitSetupMeta({ [journal]: null }, committed)).rejects.toMatchObject({ reason: 'retired' });
  expect(await h.store.meta(journal)).toBe('sealed journal'); expect(await h.store.meta(proof)).toBe('sealed chunk'); expect(await h.store.meta(META.familyId)).toBeNull();
});
it('retains absent and old-version namespaces without creation or migration', async () => {
  const factory = new IDBFactory(), work = vi.fn(); await expect(withExistingDeviceSetupJournalStore({ factory, device, check() {}, work })).rejects.toMatchObject({ reason: 'absent' });
  expect(work).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
  const claimed = await claimDeviceSetupStore(factory, device); claimed.close();
  await expect(withExistingDeviceSetupJournalStore({ factory, device, check() {}, async work(view) { await view.commitSetupMeta({ [journal]: 'opaque' }, () => {}); } })).rejects.toMatchObject({ reason: 'unsupported-schema' });
  expect(await factory.databases()).toEqual([{ name: dbName(device), version: 1 }]);
});
it.each(['ordinary', 'accessor', 'inherited', 'reentrant-prototype'] as const)('rejects %s metadata before a native write and never invokes input getters', async mode => {
  const h = await harness(), transaction = vi.spyOn(IDBDatabase.prototype, 'transaction'), getter = vi.fn(() => 'secret');
  const inherited = Object.fromEntries(Array.from({ length: 8193 }, (_, index) => [String(index), 'inherited']));
  const reentrant = new Proxy(Object.create(null) as Record<string, string>, { ownKeys(target) { Object.setPrototypeOf(target, inherited); return []; } });
  const input = mode === 'ordinary' ? { [META.familyId]: 'forbidden' } : mode === 'reentrant-prototype' ? reentrant : mode === 'inherited' ? Object.create(inherited) as Record<string, string> : Object.defineProperty({}, journal, { enumerable: true, get: getter });
  const committed = vi.fn(); await expect(withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() {}, async work(view) { await view.commitSetupMeta(input, committed); } })).rejects.toThrow();
  expect(committed).not.toHaveBeenCalled();
  expect(getter).not.toHaveBeenCalled(); expect(transaction.mock.calls.filter(args => args[1] === 'readwrite')).toHaveLength(0); expect(await h.store.meta(META.familyId)).toBeNull();
});
it('copies each metadata mutation before native dispatch callbacks can change the caller object', async () => {
  const h = await harness(), input = { [journal]: 'original journal', [proof]: 'original proof' }, put = IDBObjectStore.prototype.put; let changed = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta' && !changed) { changed = true; input[proof] = 'changed'; } return put.apply(this, args); });
  await withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() {}, async work(view) { await view.commitSetupMeta(input, () => {}); } });
  expect(changed).toBe(true); expect(await h.store.meta(proof)).toBe('original proof');
});
it('latches actual durability before a cancellation guard can replace the native success', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put, failure = Error('cancelled after dispatch'), committed = vi.fn(); let live = true;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta') request.addEventListener('success', () => { live = false; }); return request; });
  await expect(withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() { if (!live) throw failure; }, async work(view) { await view.commitSetupMeta({ [journal]: 'durable' }, committed); } })).rejects.toBe(failure);
  expect(committed).toHaveBeenCalledTimes(1); expect(await h.store.meta(journal)).toBe('durable');
});
it('holds the caller writer through abandoned native commit terminal delivery even after its callback throws', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), locks = inProcessLocks(), transaction = IDBDatabase.prototype.transaction;
  const failure = Error('retired work'), committed = vi.fn(); let settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args); if (args[1] === 'readwrite') {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = locks.withLock('writer', () => withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() {}, async work(view) {
    void view.commitSetupMeta({ [journal]: 'durable' }, committed).catch(() => {}); await terminal.promise; throw failure;
  } }));
  void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise; await new Promise(resolve => setImmediate(resolve));
  try { expect(settled).toBe(false); expect(await locks.tryHold('writer')).toBeNull(); expect(committed).not.toHaveBeenCalled(); } finally { release.resolve(); }
  await expect(running).rejects.toBe(failure); expect(committed).toHaveBeenCalledTimes(1); expect(await h.store.meta(journal)).toBe('durable');
});
it('rolls back all queued changes after synchronous native dispatch failure and withholds durable credit', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put, failure = Error('second native put failed'), committed = vi.fn(); let count = 0;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta' && ++count === 2) throw failure; return put.apply(this, args); });
  await expect(withExistingDeviceSetupJournalStore({ factory: h.factory, device, check() {}, async work(view) { await view.commitSetupMeta({ [journal]: 'new', [proof]: 'new' }, committed); } })).rejects.toBe(failure);
  expect(committed).not.toHaveBeenCalled(); expect(await h.store.meta(journal)).toBeNull(); expect(await h.store.meta(proof)).toBeNull(); expect(await h.store.meta(DEVICE_SETUP_INDEX_META_NAME)).toBeNull();
});
