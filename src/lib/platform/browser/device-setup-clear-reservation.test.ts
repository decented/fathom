import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { clearDeviceSetupReservation } from './device-setup-clear-reservation';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';
const expected = { profile: '11'.repeat(16), reservation: '22'.repeat(16), person: '33'.repeat(32), device: '44'.repeat(32) };
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const row = await db.reserveDeviceSetupProfile({ id: expected.profile, person: expected.person, device: expected.device, role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 }, expected.reservation);
  const run = (cleared = () => {}, check = () => {}) => clearDeviceSetupReservation({ factory, expected, cleared, check }); return { factory, db, row, run };
}
it('compare-clears only the exact marker, preserving every other actual current row field and confirming already-clear state', async () => {
  const h = await harness(); await h.db.advance(expected.profile, { cursor: 17, published: 9 }); await h.db.updateProfile(expected.profile, { name: 'Renamed' });
  const before = (await h.db.profile(expected.profile))!, { deviceSetup: _marker, ...rest } = before, cleared = vi.fn();
  expect(await h.run(cleared)).toBe('cleared'); expect(cleared).toHaveBeenCalledTimes(1); expect(await h.db.profile(expected.profile)).toEqual(rest);
  expect(await h.run(cleared)).toBe('already-cleared'); expect(cleared).toHaveBeenCalledTimes(2); expect(await h.db.profile(expected.profile)).toEqual(rest);
});
it.each(['person', 'device', 'reservation', 'profile'] as const)('refuses mismatched %s without altering or recreating any row', async name => {
  const h = await harness(), cleared = vi.fn(), before = await h.db.profiles();
  await expect(clearDeviceSetupReservation({ factory: h.factory, expected: { ...expected, [name]: name === 'person' || name === 'device' ? '55'.repeat(32) : '66'.repeat(16) }, cleared, check() {} })).rejects.toMatchObject({ reason: 'mismatch' });
  expect(cleared).not.toHaveBeenCalled(); expect(await h.db.profiles()).toEqual(before);
});
it('does not recreate a removed row or an absent registry database', async () => {
  const h = await harness(), cleared = vi.fn(); await h.db.removeProfile(expected.profile); await expect(h.run(cleared)).rejects.toMatchObject({ reason: 'mismatch' }); expect(await h.db.profiles()).toEqual([]);
  const factory = new IDBFactory(); await expect(clearDeviceSetupReservation({ factory, expected, cleared, check() {} })).rejects.toMatchObject({ reason: 'absent' }); expect(await factory.databases()).toEqual([]); expect(cleared).not.toHaveBeenCalled();
});
it.each([undefined, null, '', 'malformed', '55'.repeat(16)])('holds a stored own marker with mismatched value %s', async marker => {
  const h = await harness(), cleared = vi.fn();
  await new Promise<void>((resolve, reject) => {
    const request = h.factory.open(DEVICE_DB_NAME); request.onerror = () => reject(request.error);
    request.onsuccess = () => { const raw = request.result, tx = raw.transaction('profiles', 'readwrite');
      tx.oncomplete = () => { raw.close(); resolve(); }; tx.onabort = () => { raw.close(); reject(tx.error); }; tx.objectStore('profiles').put({ ...h.row, deviceSetup: marker });
    };
  });
  await expect(h.run(cleared)).rejects.toMatchObject({ reason: 'mismatch' }); expect(cleared).not.toHaveBeenCalled(); expect((await h.db.profile(expected.profile))!.deviceSetup).toBe(marker); expect(Object.hasOwn((await h.db.profile(expected.profile))!, 'deviceSetup')).toBe(true);
});
it('captures expected identity before opening and refuses accessors without invoking them', async () => {
  const h = await harness(), input = { ...expected }, open = h.factory.open, get = vi.fn(() => expected.person); let changed = false;
  vi.spyOn(h.factory, 'open').mockImplementation(function(this: IDBFactory, ...args) { changed = true; input.person = '55'.repeat(32); return open.apply(this, args); });
  expect(await clearDeviceSetupReservation({ factory: h.factory, expected: input, cleared() {}, check() {} })).toBe('cleared'); expect(changed).toBe(true);
  const poisoned = { ...expected }; Object.defineProperty(poisoned, 'person', { enumerable: true, get });
  await expect(clearDeviceSetupReservation({ factory: h.factory, expected: poisoned, cleared() {}, check() {} })).rejects.toThrow(); expect(get).not.toHaveBeenCalled();
});
it('preserves actual clear knowledge before a falsy cancellation guard after dispatch', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put, cleared = vi.fn(); let live = true;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'profiles') request.addEventListener('success', () => { live = false; }); return request; });
  await expect(h.run(cleared, () => { if (!live) throw 0; })).rejects.toBe(0); expect(cleared).toHaveBeenCalledTimes(1); expect(Object.hasOwn((await h.db.profile(expected.profile))!, 'deviceSetup')).toBe(false);
});
it('retains the caller writer through delayed native clear completion after cancellation', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), locks = inProcessLocks(), transaction = IDBDatabase.prototype.transaction, cleared = vi.fn(); let live = true, settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args); if (args[1] === 'readwrite' && tx.objectStoreNames.contains('profiles')) {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = locks.withLock('writer', () => h.run(cleared, () => { if (!live) throw 0; }));
  void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  try { live = false; expect(settled).toBe(false); expect(await locks.tryHold('writer')).toBeNull(); expect(cleared).not.toHaveBeenCalled(); } finally { release.resolve(); }
  await expect(running).rejects.toBe(0); expect(cleared).toHaveBeenCalledTimes(1);
});
it('aborts a synchronous clear dispatch failure without durable credit', async () => {
  const h = await harness(), cleared = vi.fn(), put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'profiles') throw 0; return put.apply(this, args); });
  await expect(h.run(cleared)).rejects.toBe(0); expect(cleared).not.toHaveBeenCalled(); expect((await h.db.profile(expected.profile))!.deviceSetup).toBe(expected.reservation);
});
it('refuses old native registry schema without migration', async () => {
  const factory = new IDBFactory();
  await new Promise<void>((resolve, reject) => { const request = factory.open(DEVICE_DB_NAME, 1); request.onupgradeneeded = () => request.result.createObjectStore('profiles', { keyPath: 'id' }); request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error); });
  await expect(clearDeviceSetupReservation({ factory, expected, cleared() {}, check() {} })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(await factory.databases()).toEqual([{ name: DEVICE_DB_NAME, version: 1 }]);
});
