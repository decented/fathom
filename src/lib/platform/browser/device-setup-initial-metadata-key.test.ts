import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { metaKeyName } from '../../core/keys/meta-seal';
import { inProcessLocks } from '../../core/ports';
import { profileKeyStore, keystoreRowKey } from './keystore';
import { KEYS_DB, VALUES_STORE, idbGraceSlots, memoryGraceSlots } from './keystore-storage';
import type { DeviceSetupInitialMetadataKeyScope } from './device-setup-existing-key';
const profile = 'a'.repeat(32), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness(nativeGrace = false, seed = true) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>();
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (name: string) => map.get(name) ?? null,
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const grace = nativeGrace ? idbGraceSlots(idb) : memoryGraceSlots();
  const config = { idb, locks, strings, grace, profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' } };
  const keys = profileKeyStore(config); cleanup.push(() => keys.lock());
  if (seed) await keys.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => { await scope.put('device-setup:bootstrap', new Uint8Array([4, 5])); scope.preserve(); }, () => {});
  return { keys, idb, locks, map, peer() { const peer = profileKeyStore(config); cleanup.push(() => peer.lock()); return peer; }, run: (work: (scope: DeviceSetupInitialMetadataKeyScope) => Promise<void>, check = () => {}) => keys.withExistingDeviceSetupInitialMetadataKey(work, check) };
}
async function raw(h: Awaited<ReturnType<typeof harness>>, value?: { row: unknown }) {
  const db = await new Promise<IDBDatabase>((yes, no) => { const request = h.idb.open(KEYS_DB); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); });
  try {
    return await new Promise<unknown>((yes, no) => {
      const tx = db.transaction(VALUES_STORE, value ? 'readwrite' : 'readonly'), store = tx.objectStore(VALUES_STORE), name = keystoreRowKey(profile, metaKeyName);
      const request = value ? store.put(value.row, name) : store.get(name);
      tx.oncomplete = () => yes(request.result); tx.onabort = () => no(tx.error);
    });
  } finally { db.close(); }
}
for (const native of [false, true]) it(`adds exactly one absent metadata key and wipes scope-owned plaintext (${native ? 'native' : 'memory'} grace)`, async () => {
  const h = await harness(native), bytes = new Uint8Array(32).fill(9), added = vi.fn(); let retained!: DeviceSetupInitialMetadataKeyScope, read!: Uint8Array;
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await h.run(async scope => { retained = scope; expect(await scope.get(metaKeyName)).toBeNull(); await scope.addMetadataKey(bytes, added); read = (await scope.get(metaKeyName))!; expect(read).toEqual(bytes); });
  expect(added).toHaveBeenCalledTimes(1); expect(h.keys.isLocked()).toBe(true); expect([...read]).toEqual(Array(32).fill(0)); expect(bytes).toEqual(new Uint8Array(32).fill(9));
  expect(put.mock.contexts.filter(context => (context as IDBObjectStore).name === VALUES_STORE)).toHaveLength(0);
  const encrypt = vi.spyOn(crypto.subtle, 'encrypt'); await expect(retained.addMetadataKey(bytes, added)).rejects.toThrow(); expect(encrypt).not.toHaveBeenCalled();
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(metaKeyName)).toEqual(bytes); }, () => {});
});
it('never replaces an already valid actual metadata key, including retry after a positive add', async () => {
  const h = await harness(), first = vi.fn(), next = vi.fn(); await h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), first); }); const before = await raw(h);
  await expect(h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(8), next); })).rejects.toThrow();
  expect(first).toHaveBeenCalledTimes(1); expect(next).not.toHaveBeenCalled(); expect(await raw(h)).toEqual(before);
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(metaKeyName)).toEqual(new Uint8Array(32).fill(9)); }, () => {});
});
for (const row of [undefined, null, false, 0, 'unreadable', new Uint8Array([1])]) it(`retains any existing raw metadata slot rather than treating ${String(row)} as absence`, async () => {
  const h = await harness(), added = vi.fn(); await raw(h, { row });
  await expect(h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), added); })).rejects.toThrow();
  expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toEqual(row); expect(h.keys.isLocked()).toBe(true);
});
for (const operation of ['put', 'delete'] as const) it(`synchronously poisons caught readonly ${operation} before a metadata addition can encrypt or dispatch`, async () => {
  const h = await harness(), encrypt = vi.spyOn(crypto.subtle, 'encrypt'), add = vi.spyOn(IDBObjectStore.prototype, 'add'), added = vi.fn();
  await expect(h.run(async scope => { const rejected = operation === 'put' ? scope.put('device-setup:bootstrap', new Uint8Array([9])) : scope.delete('device-setup:bootstrap'); void rejected.catch(() => {}); await scope.addMetadataKey(new Uint8Array(32).fill(9), added); })).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(encrypt).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toBeUndefined();
});
for (const length of [0, 31, 33]) it(`refuses ${length}-byte metadata input and poisons a subsequent get before protected dispatch`, async () => {
  const h = await harness(), get = vi.spyOn(IDBObjectStore.prototype, 'get'), added = vi.fn();
  await expect(h.run(async scope => { const rejected = scope.addMetadataKey(new Uint8Array(length), added); void rejected.catch(() => {}); await scope.get('device-setup:bootstrap'); })).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(get.mock.contexts.filter(context => (context as IDBObjectStore).name === VALUES_STORE)).toHaveLength(0); expect(added).not.toHaveBeenCalled();
});
it('intrinsically owns metadata bytes before asynchronous encryption while leaving the caller buffer owned by the caller', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), bytes = new Uint8Array(32).fill(9);
  Object.assign(bytes, { slice() { throw Error('untrusted slice'); }, set() { throw Error('untrusted set'); }, fill() { throw Error('untrusted fill'); } });
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
  const running = h.run(async scope => { await scope.addMetadataKey(bytes, () => {}); }); await entered.promise; Uint8Array.prototype.fill.call(bytes, 8); release.resolve(); await running;
  vi.restoreAllMocks(); await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(metaKeyName)).toEqual(new Uint8Array(32).fill(9)); }, () => {});
});
it('drains an abandoned actual encryption under all owners and preserves a first falsy failure without adding a key', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), added = vi.fn(); let settled = false;
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
  const running = h.locks.withLock('actual-native-writer', () => h.run(async scope => { void scope.addMetadataKey(new Uint8Array(32).fill(9), added).catch(() => {}); await entered.promise; throw 0; }));
  void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise; await new Promise(resolve => setImmediate(resolve));
  try { expect(settled).toBe(false); expect(await h.locks.tryHold('actual-native-writer')).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(0); expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toBeUndefined(); expect(h.keys.isLocked()).toBe(true);
});
it('credits actual native addition before a late falsy cancellation guard', async () => {
  const h = await harness(), added = vi.fn(), add = IDBObjectStore.prototype.add; let revoked = false;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = add.apply(this, args); if (this.name === VALUES_STORE) request.addEventListener('success', () => { revoked = true; }); return request; });
  await expect(h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), added); }, () => { if (revoked) throw false; })).rejects.toBe(false);
  expect(added).toHaveBeenCalledTimes(1); expect(await raw(h)).toBeInstanceOf(Uint8Array); revoked = false;
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(metaKeyName)).toEqual(new Uint8Array(32).fill(9)); }, () => {});
});
it('explicitly aborts a conflicting add even when another native error listener prevents default', async () => {
  const h = await harness(), added = vi.fn(), add = IDBObjectStore.prototype.add; await raw(h, { row: undefined });
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = add.apply(this, args); request.addEventListener('error', event => event.preventDefault()); return request; });
  await expect(h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), added); })).rejects.toThrow();
  expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toBeUndefined();
});
it('does not create an absent protected namespace or invoke the mutation callback', async () => {
  const h = await harness(false, false), work = vi.fn(); await expect(h.run(work)).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(work).not.toHaveBeenCalled(); expect(await h.idb.databases()).toEqual([]); expect([...h.map]).toEqual([]);
});

it('refuses native add after cancellation during actual encryption and retains ownership until encryption settles', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), added = vi.fn(), add = vi.spyOn(IDBObjectStore.prototype, 'add'); let revoked = false;
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
  const running = h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), added); }, () => { if (revoked) throw 0; }); void running.catch(() => {});
  await entered.promise; revoked = true; expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); release.resolve(); await expect(running).rejects.toBe(0);
  expect(add).not.toHaveBeenCalled(); expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toBeUndefined();
});
it('retains all writers through delayed native abort after an actual add dispatch throws a falsy failure', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), transaction = IDBDatabase.prototype.transaction, dispatch = IDBObjectStore.prototype.add, added = vi.fn(); let armed = false, settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args);
    if (armed && args[0] === VALUES_STORE) for (const type of ['complete', 'abort'] as const) {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'on' + type, { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener(type, event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    }
    return tx;
  });
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = dispatch.apply(this, args); if (armed && this.name === VALUES_STORE) { armed = false; throw false; } return request; });
  const running = h.locks.withLock('actual-native-writer', () => h.run(async scope => { armed = true; await scope.addMetadataKey(new Uint8Array(32).fill(9), added); }));
  void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  try { expect(settled).toBe(false); expect(await h.locks.tryHold('actual-native-writer')).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toBeUndefined(); expect(h.keys.isLocked()).toBe(true);
});
it('preserves native positive addition when its success callback throws a falsy failure', async () => {
  const h = await harness(), added = vi.fn(() => { throw 0; });
  await expect(h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), added); })).rejects.toBe(0);
  expect(added).toHaveBeenCalledTimes(1); expect(await raw(h)).toBeInstanceOf(Uint8Array);
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(metaKeyName)).toEqual(new Uint8Array(32).fill(9)); }, () => {});
});
it('does not recreate deleted native state while actual encryption is still physically owned', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), added = vi.fn();
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
  const running = h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), added); }); void running.catch(() => {}); await entered.promise;
  const deleted = new Promise<void>((yes, no) => { const request = h.idb.deleteDatabase(KEYS_DB); request.onsuccess = () => yes(); request.onerror = () => no(request.error); });
  await deleted; expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); release.resolve(); await expect(running).rejects.toThrow();
  expect(added).not.toHaveBeenCalled(); expect(await h.idb.databases()).toEqual([]); expect(h.keys.isLocked()).toBe(true);
});

it('serializes competing actual instances and refuses the second candidate without replacing the first durable key', async () => {
  const h = await harness(), peer = h.peer(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), first = vi.fn(), second = vi.fn(); let encryptions = 0, secondEntered = false;
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { if (++encryptions === 1) { entered.resolve(); await release.promise; } return encrypt(...args); });
  const one = h.run(async scope => { await scope.addMetadataKey(new Uint8Array(32).fill(9), first); }); void one.catch(() => {}); await entered.promise;
  const two = peer.withExistingDeviceSetupInitialMetadataKey(async scope => { secondEntered = true; await scope.addMetadataKey(new Uint8Array(32).fill(8), second); }, () => {}); void two.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  try { expect(secondEntered).toBe(false); expect(await h.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); await Promise.allSettled([one, two]); }
  await one; await expect(two).rejects.toThrow(); expect(first).toHaveBeenCalledTimes(1); expect(second).not.toHaveBeenCalled(); expect(secondEntered).toBe(true);
  await h.keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(metaKeyName)).toEqual(new Uint8Array(32).fill(9)); }, () => {});
});

it('admits at most one metadata addition attempt per actual scope and drains an already pending first attempt', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), added = vi.fn(); let rejected = false;
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
  await expect(h.run(async scope => {
    const first = scope.addMetadataKey(new Uint8Array(32).fill(9), added); void first.catch(() => {}); await entered.promise;
    const second = scope.addMetadataKey(new Uint8Array(32).fill(8), added); void second.catch(() => { rejected = true; }); await new Promise(resolve => setImmediate(resolve));
    try { expect(rejected).toBe(true); }
    finally { release.resolve(); await Promise.allSettled([first, second]); }
  })).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(added).not.toHaveBeenCalled(); expect(await raw(h)).toBeUndefined();
});
