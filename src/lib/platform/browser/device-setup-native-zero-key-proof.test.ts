import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { withNativeDeviceSetupZeroKeys, checkNativeDeviceSetupZeroKeys, type DeviceSetupNativeZeroKeyView } from './device-setup-native-zero-key-proof';
import { KEYS_DB, VALUES_STORE, GRACE_STORE } from './keystore-storage';
const profile = '12'.repeat(16), namespace = 'fathom-' + profile;
const handles: IDBDatabase[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const db of handles.splice(0)) db.close(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), controller = new AbortController();
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(KEYS_DB, 1); request.onupgradeneeded = () => { request.result.createObjectStore(VALUES_STORE).add(new Uint8Array([7]), 'ff'.repeat(16) + '/foreign'); request.result.createObjectStore(GRACE_STORE).add(undefined, 'fathom-' + 'ff'.repeat(16)); }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); handles.push(db);
  const write = async (store: string, name: string, value: unknown) => { await new Promise<void>((resolve, reject) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value, name); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); };
  const run = <T>(work: (view: DeviceSetupNativeZeroKeyView) => Promise<T>, check = () => {}) => withNativeDeviceSetupZeroKeys({ db, profile, signal: controller.signal, check, work });
  return { factory, db, controller, write, run };
}
it('proves exact empty prefix and grace with no reads of foreign values and no writes', async () => {
  const h = await fixture(), get = vi.spyOn(IDBObjectStore.prototype, 'get'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'); const transaction = vi.spyOn(h.db, 'transaction'); let retired!: DeviceSetupNativeZeroKeyView;
  await expect(h.run(async view => { retired = view; expect(Object.keys(view).sort()).toEqual(['check', 'signal']); expect(Object.isFrozen(view)).toBe(true); view.check(); expect(checkNativeDeviceSetupZeroKeys(view, profile, () => {})).toBe(view.signal); return 42; })).resolves.toBe(42);
  expect(transaction).toHaveBeenCalledExactlyOnceWith([VALUES_STORE, GRACE_STORE], 'readonly'); expect(get).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(retired.signal.aborted).toBe(true); expect(() => retired.check()).toThrow(expect.objectContaining({ reason: 'retired' })); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
});
for (const kind of ['value', 'grace'] as const) for (const value of [undefined, null, new Uint8Array([0])]) it('refuses actual present ' + kind + ' even for ' + String(value), async () => {
  const h = await fixture(); await h.write(kind === 'value' ? VALUES_STORE : GRACE_STORE, kind === 'value' ? profile + '/device' : namespace, value); const work = vi.fn(async () => {}), get = vi.spyOn(IDBObjectStore.prototype, 'get');
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'not-empty' }); expect(work).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled(); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
});
for (const value of [false, 0, '']) it('refuses genuine pre-abort before native transaction: ' + String(value), async () => {
  const h = await fixture(), transaction = vi.spyOn(h.db, 'transaction'); h.controller.abort(value); await expect(h.run(async () => {})).rejects.toBe(value); expect(transaction).not.toHaveBeenCalled();
});
it('rejects fake AbortSignal before native transaction', async () => {
  const h = await fixture(), transaction = vi.spyOn(h.db, 'transaction'); await expect(withNativeDeviceSetupZeroKeys({ db: h.db, profile, signal: { aborted: false } as AbortSignal, check() {}, async work() {} })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(transaction).not.toHaveBeenCalled();
});
it('ignores synthetic root abort events while genuinely unrevoked', async () => {
  const h = await fixture(); await expect(h.run(async view => { h.controller.signal.dispatchEvent(new Event('abort')); view.check(); })).resolves.toBeUndefined(); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
});
for (const failure of [false, 0, '', undefined]) it('preserves first falsy callback failure: ' + String(failure), async () => {
  const h = await fixture(); await expect(h.run(async () => { throw failure; })).rejects.toBe(failure); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
});
it('awaits native proof revocation AND actual callback settlement', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); let settled = false, view!: DeviceSetupNativeZeroKeyView;
  const running = h.run(async actual => { view = actual; entered.resolve(); await release.promise; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; h.controller.abort(false); await h.write(VALUES_STORE, profile + '/late', new Uint8Array([8])); expect(view.signal.aborted).toBe(true); expect(settled).toBe(false); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(1); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
});
for (const mode of ['forged', 'copied', 'wrong-profile'] as const) it('refuses ' + mode + ' branded zero proof', async () => {
  const h = await fixture(); let observed: unknown;
  await h.run(async view => { try { checkNativeDeviceSetupZeroKeys(mode === 'forged' ? { check() {}, signal: new AbortController().signal } : mode === 'copied' ? { ...view } : view, mode === 'wrong-profile' ? 'ab'.repeat(16) : profile, () => {}); } catch (error) { observed = error; } });
  expect(observed).toMatchObject({ reason: 'invalid-context' });
});
it('rejects an expired original proof', async () => {
  const h = await fixture(); let expired!: DeviceSetupNativeZeroKeyView; await h.run(async view => { expired = view; }); expect(() => checkNativeDeviceSetupZeroKeys(expired, profile, () => {})).toThrow(expect.objectContaining({ reason: 'retired' }));
});
for (const shape of ['version', 'extra-store', 'index', 'auto-increment', 'key-path'] as const) it('refuses actual unsupported native shape: ' + shape, async () => {
  const h = await fixture(), factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(KEYS_DB, shape === 'version' ? 2 : 1); request.onupgradeneeded = () => { const values = request.result.createObjectStore(VALUES_STORE, shape === 'auto-increment' ? { autoIncrement: true } : shape === 'key-path' ? { keyPath: 'id' } : undefined); if (shape === 'index') values.createIndex('foreign', 'id'); request.result.createObjectStore(GRACE_STORE); if (shape === 'extra-store') request.result.createObjectStore('foreign'); }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); handles.push(db);
  const work = vi.fn(async () => {}); await expect(withNativeDeviceSetupZeroKeys({ db, profile, signal: h.controller.signal, check() {}, work })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(work).not.toHaveBeenCalled();
});
it('rechecks genuine cancellation after count getter and before native dispatch', async () => {
  const h = await fixture(), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'count')!, count = descriptor.value as IDBObjectStore['count']; let calls = 0;
  Object.defineProperty(IDBObjectStore.prototype, 'count', { configurable: true, get() { h.controller.abort(false); return function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['count']>) { calls++; return count.apply(this, args); }; } });
  try { await expect(h.run(async () => {})).rejects.toBe(false); expect(calls).toBe(0); } finally { Object.defineProperty(IDBObjectStore.prototype, 'count', descriptor); }
});
it('bounds actual native count-pump requests and drains child work after revocation', async () => {
  const h = await fixture(), actual = IDBObjectStore.prototype.count, release = deferred(); let calls = 0, childDone = false;
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) { if (++calls === 65538) release.resolve(); return actual.apply(this, args); });
  await expect(h.run(async view => { view.signal.addEventListener('abort', () => release.resolve()); await release.promise; childDone = true; })).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(childDone).toBe(true); expect(calls).toBeLessThanOrEqual(65536);
});
it('holds the actual readonly transaction across complete child work and excludes raw native writers', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), barrier = deferred(); let writing = false, queued = false, completed = false, observed = 0, writer!: Promise<void>;
  const count = IDBObjectStore.prototype.count, transaction = h.db.transaction.bind(h.db);
  vi.spyOn(h.db, 'transaction').mockImplementation((...args) => { const tx = transaction(...args); if (args[1] === 'readonly') tx.addEventListener('complete', () => { completed = true; barrier.resolve(); }); return tx; });
  vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) { const request = count.apply(this, args); if (queued) request.addEventListener('success', () => { if (++observed === 2) barrier.resolve(); }); return request; });
  const running = h.run(async view => { entered.resolve(); await release.promise; view.check(); }); void running.catch(() => {});
  try { await entered.promise; writer = h.write(VALUES_STORE, profile + '/after', undefined).then(() => { writing = true; }); queued = true;
    // Existing-proof count callbacks provide the native task barrier. A newly queued
    // readonly transaction would wait behind the conflicting writer and deadlock.
    await barrier.promise; expect(completed).toBe(false); expect(writing).toBe(false);
  } finally { release.resolve(); }
  await expect(running).resolves.toBeUndefined(); await writer; expect(writing).toBe(true);
});
it('revokes the genuine zero signal without reading a shadowed aborted property', async () => {
  const h = await fixture(), aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!, getter = vi.fn(() => { throw false; }); let observed = false;
  await expect(h.run(async view => { Object.defineProperty(view.signal, 'aborted', { configurable: true, get: getter }); h.controller.abort(0); observed = aborted.call(view.signal) as boolean; })).rejects.toBe(0);
  expect(observed).toBe(true); expect(getter).not.toHaveBeenCalled(); expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
});
it('refuses a different physical database even with identical empty key-store schema', async () => {
  const h = await fixture(), db = await new Promise<IDBDatabase>((resolve, reject) => { const request = h.factory.open('foreign-' + KEYS_DB, 1); request.onupgradeneeded = () => { request.result.createObjectStore(VALUES_STORE); request.result.createObjectStore(GRACE_STORE); }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); handles.push(db);
  const transaction = vi.spyOn(db, 'transaction'), work = vi.fn(async () => {});
  await expect(withNativeDeviceSetupZeroKeys({ db, profile, signal: h.controller.signal, check() {}, work })).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(transaction).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
