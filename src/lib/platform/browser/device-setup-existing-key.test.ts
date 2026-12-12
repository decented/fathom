import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { inProcessLocks, type KeyStore } from '../../core/ports';
import { profileKeyStore } from './keystore';
import { idbGraceSlots, memoryGraceSlots } from './keystore-storage';
const profile = 'a'.repeat(32), prefix = 'fathom-' + profile, cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function env() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>(), grace = memoryGraceSlots();
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (name: string) => map.get(name) ?? null,
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const open = () => { const store = profileKeyStore({ idb, locks, strings, grace, profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); cleanup.push(() => store.lock()); return store; };
  return { idb, locks, map, grace, strings, open };
}
async function seeded() {
  const e = env(); await e.open().withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => { await scope.put('device-setup:bootstrap', new Uint8Array([4, 5])); scope.preserve(); }, () => {});
  return e;
}
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
it('opens only an existing strict grace namespace, preserves storage and retires its returned plaintext view', async () => {
  const e = await seeded(), store = e.open(), before = [...e.map]; let view!: KeyStore, bytes!: Uint8Array;
  expect(await store.withExistingDeviceSetupKey(async scope => { view = scope; bytes = (await scope.get('device-setup:bootstrap'))!; expect([...bytes]).toEqual([4, 5]); return 'audited'; }, () => {})).toBe('audited');
  expect([...bytes]).toEqual([0, 0]); expect(store.isLocked()).toBe(true); expect([...e.map]).toEqual(before); await expect(view.get('device-setup:bootstrap')).rejects.toThrow();
  expect(await store.unlockGrace()).toBe(true); expect(await store.get('device-setup:bootstrap')).toEqual(new Uint8Array([4, 5]));
});
for (const operation of ['put', 'delete'] as const) it(`poisons an actual existing read-only scope on caught ${operation} without protected dispatch`, async () => {
  const e = await seeded(), store = e.open(), encrypt = vi.spyOn(crypto.subtle, 'encrypt'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  await expect(store.withExistingDeviceSetupReadKey(async scope => {
    if (operation === 'put') await expect(scope.put('forbidden', new Uint8Array([9]))).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
    else await expect(scope.delete('device-setup:bootstrap')).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
    await expect(scope.get('device-setup:bootstrap')).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  }, () => {})).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(encrypt).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  expect(await store.unlockGrace()).toBe(true); expect(await store.get('device-setup:bootstrap')).toEqual(new Uint8Array([4, 5])); expect(await store.get('forbidden')).toBeNull();
});
it('refuses an abandoned reentrant protected write from an actual read-only decryption callback', async () => {
  const e = await seeded(), store = e.open(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let view: KeyStore | null = null, attempted = false;
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const value = await decrypt(...args); if (view && value.byteLength === 2) { attempted = true; void view.put('forbidden', new Uint8Array([9])).catch(() => {}); } return value; });
  await expect(store.withExistingDeviceSetupReadKey(async scope => { view = scope; await scope.get('device-setup:bootstrap'); }, () => {})).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(attempted).toBe(true); expect(put).not.toHaveBeenCalled(); view = null;
  expect(await store.unlockGrace()).toBe(true); expect(await store.get('forbidden')).toBeNull();
});
for (const operation of ['put', 'delete'] as const) it(`synchronously poisons read-only ${operation} before an immediate same-turn protected get`, async () => {
  const e = await seeded(), store = e.open(), get = vi.spyOn(IDBObjectStore.prototype, 'get'), encrypt = vi.spyOn(crypto.subtle, 'encrypt'); let first: unknown;
  await expect(store.withExistingDeviceSetupReadKey(async scope => {
    const failed = operation === 'put' ? scope.put('forbidden', new Uint8Array([9])) : scope.delete('device-setup:bootstrap');
    void failed.catch(() => {}); const next = scope.get('device-setup:bootstrap'); void next.catch(() => {});
    await failed.catch(error => { first = error; }); await expect(next).rejects.toBe(first);
  }, () => {})).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(first).toMatchObject({ name: 'DeviceSetupExistingKeyHeld' }); expect(get.mock.contexts.filter(context => (context as IDBObjectStore).name === 'values')).toHaveLength(0); expect(encrypt).not.toHaveBeenCalled();
});
it('refuses a wholly missing key namespace without creating native DBs, wrapping slots or grace keys', async () => {
  const e = env(), work = vi.fn(); await expect(e.open().withExistingDeviceSetupKey(work, () => {})).rejects.toMatchObject({ name: 'DeviceSetupExistingKeyHeld' });
  expect(work).not.toHaveBeenCalled(); expect([...e.map]).toEqual([]); expect(await e.idb.databases()).toEqual([]); expect(await e.grace.slot(prefix).get()).toBeNull();
});
it('aborts an absent native DB even when wrapping strings claim an existing incarnation', async () => {
  const e = env(); e.map.set(prefix + '.method', 'grace'); e.map.set(prefix + '.deviceSetupIncarnation', 'v1'); const before = [...e.map];
  await expect(e.open().withExistingDeviceSetupKey(async () => {}, () => {})).rejects.toThrow(); expect(await e.idb.databases()).toEqual([]); expect([...e.map]).toEqual(before);
});
for (const [slot, value] of [['method', 'pin'], ['unknown', 'retained'], ['pin.encryptedKey', 'retained'], ['deviceSetupIncarnation', 'v2']]) it(`retains and holds incompatible ${slot} wrapping state without grace cleanup`, async () => {
  const e = await seeded(); e.map.set(prefix + '.' + slot, value!); const before = [...e.map], grace = await e.grace.slot(prefix).get(), work = vi.fn();
  await expect(e.open().withExistingDeviceSetupKey(work, () => {})).rejects.toThrow(); expect(work).not.toHaveBeenCalled(); expect([...e.map]).toEqual(before); expect(await e.grace.slot(prefix).get()).toBe(grace);
});
it('holds key-state and shared I/O locks through a physically pending callback and fences ordinary I/O', async () => {
  const e = await seeded(), store = e.open(), entered = deferred(), finish = deferred();
  const running = store.withExistingDeviceSetupKey(async () => { entered.resolve(); await finish.promise; }, () => {}); await entered.promise;
  expect(await e.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await e.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull();
  await expect(store.get('device-setup:bootstrap')).rejects.toMatchObject({ name: 'Busy' }); expect(() => store.profileKeyCopy()).toThrow(); finish.resolve(); await running;
});
it('drains a late actual decrypt under the native writer even when the callback has rejected', async () => {
  const e = await seeded(), store = e.open(), entered = deferred(), finish = deferred(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const value = await decrypt(...args); if (value.byteLength === 2) { entered.resolve(); await finish.promise; } return value; });
  let settled = false; const failure = Error('cancelled actual owner');
  const running = e.locks.withLock('actual-native-writer', () => store.withExistingDeviceSetupKey(async scope => { void scope.get('device-setup:bootstrap').catch(() => {}); await entered.promise; throw failure; }, () => {}));
  void running.then(() => { settled = true; }, () => { settled = true; }); await entered.promise;
  expect(await e.locks.tryHold('actual-native-writer')).toBeNull(); expect(await e.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false);
  finish.resolve(); await expect(running).rejects.toBe(failure); expect(store.isLocked()).toBe(true); expect([...e.map]).toEqual([[prefix + '.deviceSetupIncarnation', 'v1'], [prefix + '.method', 'grace']]);
});
it('retains a caught falsy scoped failure and dispatches no later protected write', async () => {
  const e = await seeded(), store = e.open(); let revoked = false;
  const running = store.withExistingDeviceSetupKey(async scope => { revoked = true; await scope.get('device-setup:bootstrap').catch(() => {}); revoked = false; await expect(scope.put('forbidden', new Uint8Array([1]))).rejects.toBe(0); }, () => { if (revoked) throw 0; });
  await expect(running).rejects.toBe(0); expect(await store.unlockGrace()).toBe(true); expect(await store.get('forbidden')).toBeNull();
});
it('refuses a queued lock epoch without opening protected values or invoking the callback', async () => {
  const e = await seeded(), store = e.open(), hold = await e.locks.tryHold('fathom-keystore-' + profile), work = vi.fn();
  const running = store.withExistingDeviceSetupKey(work, () => {}); store.lock(); hold!.release(); await expect(running).rejects.toMatchObject({ name: 'Locked' }); expect(work).not.toHaveBeenCalled();
});
it('does not recreate the key database when a scoped read queues behind native deletion', async () => {
  const e = await seeded(), store = e.open();
  await expect(store.withExistingDeviceSetupKey(async scope => {
    const deleting = e.idb.deleteDatabase('fathom-keys'), done = new Promise<void>((yes, no) => { deleting.onsuccess = () => yes(); deleting.onerror = () => no(deleting.error); });
    await scope.get('device-setup:bootstrap').catch(() => {}); await done;
  }, () => {})).rejects.toThrow();
  expect(await e.idb.databases()).toEqual([]);
});
it('awaits a delayed actual grace read after cancellation without dispatching decrypt or key import', async () => {
  const e = await seeded(), entered = deferred(), release = deferred(), slot = e.grace.slot(prefix), original = e.grace.slot.bind(e.grace);
  const read = async () => { entered.resolve(); await release.promise; return slot.get(); };
  vi.spyOn(e.grace, 'slot').mockImplementation(namespace => namespace === prefix ? { ...slot, get: read } : original(namespace));
  Object.assign(e.grace, { getExisting: read });
  const store = e.open(), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), imported = vi.spyOn(crypto.subtle, 'importKey'), failure = Error('revoked grace owner'); let revoked = false;
  const running = store.withExistingDeviceSetupKey(async () => {}, () => { if (revoked) throw failure; }); void running.catch(() => {}); await entered.promise;
  revoked = true; expect(await e.locks.tryHold('fathom-keystore-' + profile)).toBeNull(); expect(await e.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull();
  release.resolve(); await expect(running).rejects.toBe(failure); expect(decrypt).not.toHaveBeenCalled(); expect(imported).not.toHaveBeenCalled();
});
it('does not dispatch a native put after logical cancellation during its actual encryption', async () => {
  const e = await seeded(), store = e.open(), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle); let revoked = false;
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { const value = await encrypt(...args); if (args[2].byteLength === 2) { entered.resolve(); await release.promise; } return value; });
  const failure = Error('revoked encryption owner'), running = store.withExistingDeviceSetupKey(async scope => { await scope.put('after-cancel', new Uint8Array([9, 8])); }, () => { if (revoked) throw failure; }); void running.catch(() => {});
  await entered.promise; revoked = true; release.resolve(); await expect(running).rejects.toBe(failure); revoked = false;
  expect(await store.unlockGrace()).toBe(true); expect(await store.get('after-cancel')).toBeNull();
});

for (const operation of ['put', 'delete', 'grace-get'] as const) it(`retains the native writer through terminal settlement after actual ${operation} request dispatch throws`, async () => {
  const e = await seeded(), store = e.open(), failure = Error('actual native dispatch failed'), terminal = deferred(), release = deferred(); let armed = operation === 'grace-get', settled = false;
  if (operation === 'grace-get') Object.assign(e.grace, { getExisting: idbGraceSlots(e.idb).getExisting });
  const transaction = IDBDatabase.prototype.transaction, targetStore = operation === 'grace-get' ? 'grace' : 'values';
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args);
    if (armed && args[0] === targetStore) {
      for (const type of ['complete', 'abort'] as const) {
        let callback: ((event: Event) => void) | null = null;
        Object.defineProperty(tx, 'on' + type, { configurable: true, get: () => null, set(value) { callback = value; } });
        tx.addEventListener(type, event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
      }
    }
    return tx;
  });
  const method = operation === 'grace-get' ? 'get' : operation, dispatch = IDBObjectStore.prototype[method];
  vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    const result = Reflect.apply(dispatch, this, args);
    if (armed && this.name === targetStore) { armed = false; throw failure; }
    return result;
  });
  const running = e.locks.withLock('actual-native-writer', () => store.withExistingDeviceSetupKey(async scope => {
    armed = true;
    if (operation === 'put') await scope.put('after-dispatch', new Uint8Array([1]));
    else if (operation === 'delete') await scope.delete('device-setup:bootstrap');
  }, () => {}));
  void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  try { expect(settled).toBe(false); expect(await e.locks.tryHold('actual-native-writer')).toBeNull(); expect(await e.locks.tryHold('fathom-keystore-io-' + profile)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(failure);
});
