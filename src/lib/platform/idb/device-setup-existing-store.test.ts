import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { dbName, META } from '../../core/store/store';
import { claimDeviceSetupStore } from './device-setup-fresh-store';
import { createV1, openIdbStore } from './idb-store';
import { withExistingDeviceSetupStore, type DeviceSetupExistingStoreView } from './device-setup-existing-store';
const device = '12'.repeat(32), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function native(factory: IDBFactory, version: number, build: (db: IDBDatabase, tx: IDBTransaction) => void) {
  return new Promise<IDBDatabase>((yes, no) => { const request = factory.open(dbName(device), version); request.onupgradeneeded = () => build(request.result, request.transaction!); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); });
}
it('aborts an absent native Store without creating a namespace or invoking work', async () => {
  const factory = new IDBFactory(), work = vi.fn(); await expect(withExistingDeviceSetupStore({ factory, device, check() {}, work })).rejects.toMatchObject({ reason: 'absent' });
  expect(work).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
});
it('inspects a real canonical v1 crash prefix without migrating or writing schema metadata', async () => {
  const factory = new IDBFactory(), db = await claimDeviceSetupStore(factory, device); db.close(); let view!: DeviceSetupExistingStoreView;
  await withExistingDeviceSetupStore({ factory, device, check() {}, async work(raw) { view = raw; expect(raw.nativeVersion).toBe(1); expect(await raw.meta(META.schema)).toBeNull(); expect(await raw.readAll()).toEqual({ events: [], parked: [], outbox: [], blobHashes: [] }); expect(Object.hasOwn(raw, 'commit')).toBe(false); } });
  expect(await factory.databases()).toEqual([{ name: dbName(device), version: 1 }]); await expect(view.meta(META.schema)).rejects.toMatchObject({ reason: 'retired' });
});
it('reads current raw metadata, typed barriers and blob hashes without blob payloads', async () => {
  const factory = new IDBFactory(), store = await openIdbStore({ factory, devicePubkey: device }); cleanup.push(() => store.close());
  const hash = '34'.repeat(32), blob = { sha256: hash, bytes: new Uint8Array([1, 2, 3]), servers: {} };
  await store.commit({ meta: { 'device-setup:test': 'opaque sealed bytes' }, deleted: { put: [{ id: hash, type: 'event', author: null, c: null, at: 0 }, { id: hash, type: 'blob', author: null, c: null, at: 0 }] }, blobs: { put: [blob] } });
  const cursor = vi.spyOn(IDBObjectStore.prototype, 'openCursor');
  await withExistingDeviceSetupStore({ factory, device, check() {}, async work(raw) {
    expect(raw.nativeVersion).toBe(3); expect(await raw.meta('device-setup:test')).toBe('opaque sealed bytes'); expect((await raw.readAll()).blobHashes).toEqual([hash]); expect(await raw.deletedRows()).toHaveLength(2);
  } });
  expect(cursor.mock.contexts.every(context => (context as IDBObjectStore).name !== 'blobs')).toBe(true); expect(await store.blob(hash)).toMatchObject({ bytes: blob.bytes });
});
for (const mode of ['newer', 'unknown', 'wrong-index'] as const) it(`retains a ${mode} native namespace without migration, repair or work`, async () => {
  const factory = new IDBFactory(), db = await native(factory, mode === 'newer' ? 4 : 1, (db, tx) => {
    if (mode === 'unknown') db.createObjectStore('unknown'); else { createV1(db); if (mode === 'wrong-index') { const events = tx.objectStore('events'); events.deleteIndex('v'); events.createIndex('v', 'v', { unique: true }); } }
  }); db.close(); const work = vi.fn();
  await expect(withExistingDeviceSetupStore({ factory, device, check() {}, work })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(work).not.toHaveBeenCalled();
  expect(await factory.databases()).toEqual([{ name: dbName(device), version: mode === 'newer' ? 4 : 1 }]);
});
it('bounds metadata key scans, including U+FFFF suffixes and the truncation witness', async () => {
  const factory = new IDBFactory(), store = await openIdbStore({ factory, devicePubkey: device }); cleanup.push(() => store.close());
  const names = ['device-setup:a', 'device-setup:a\uffffx', 'device-setup:z']; await store.commit({ meta: Object.fromEntries(names.map(name => [name, 'opaque'])) });
  await withExistingDeviceSetupStore({ factory, device, check() {}, async work(raw) { expect(await raw.metaNames('device-setup:', 2)).toEqual({ names: names.slice(0, 2), more: true }); expect(await raw.metaNames('device-setup:', 3)).toEqual({ names, more: false }); } });
});
it('never recreates a deleted Store for a late scoped read', async () => {
  const factory = new IDBFactory(), db = await claimDeviceSetupStore(factory, device); db.close();
  await expect(withExistingDeviceSetupStore({ factory, device, check() {}, async work(raw) {
    const request = factory.deleteDatabase(dbName(device)), done = new Promise<void>((yes, no) => { request.onsuccess = () => yes(); request.onerror = () => no(request.error); });
    await done; await raw.meta(META.schema);
  } })).rejects.toMatchObject({ reason: 'retired' }); expect(await factory.databases()).toEqual([]);
});
it('retains caller writer through an abandoned real native read and delayed terminal notification', async () => {
  const factory = new IDBFactory(), db = await claimDeviceSetupStore(factory, device); db.close();
  const terminal = deferred(), release = deferred(), locks = inProcessLocks(), original = IDBDatabase.prototype.transaction, failure = Error('cancelled Store owner'); let armed = false, settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = original.apply(this, args); if (armed) {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = locks.withLock('actual-native-writer', () => withExistingDeviceSetupStore({ factory, device, check() {}, async work(raw) { armed = true; void raw.readAll().catch(() => {}); await terminal.promise; throw failure; } }));
  void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise; await new Promise(resolve => setImmediate(resolve));
  try { expect(settled).toBe(false); expect(await locks.tryHold('actual-native-writer')).toBeNull(); } finally { release.resolve(); }
  await expect(running).rejects.toBe(failure);
});
