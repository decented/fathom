import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import type { WebAuthnProvider } from 'keystore-kit';
import { inProcessLocks } from '../../core/ports';
import { profileKeyStore, type ProfileKeyStore } from './keystore';
import { idbGraceSlots, KEYS_DB, VALUES_STORE } from './keystore-storage';

const profile = 'ab'.repeat(16), stamp = 'fathom-' + profile + '.deviceSetupIncarnation';
const cleanup: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>(), grace = idbGraceSlots(idb);
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (name: string) => map.get(name) ?? null,
    setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const open = (webauthn?: WebAuthnProvider) => { const store = profileKeyStore({ idb, locks, strings, grace, profileId: profile, rp: { rpId: 'fathom.test', rpName: 'Fathom' }, webauthn }); cleanup.push(() => store.lock()); return store; };
  const original = open(); await original.withFreshDeviceSetupKey(new Uint8Array(32).fill(7), async scope => { await scope.put('device', new Uint8Array([4, 5, 6])); scope.preserve(); }, () => {});
  const before = open(); await before.unlockGrace(); const key = before.profileKeyCopy(); cleanup.push(() => key.fill(0));
  return { idb, locks, map, grace, open, before, key };
}
const actions: [string, (store: ProfileKeyStore, key: Uint8Array) => unknown][] = [
  ['grace', store => store.unlockGrace()], ['PIN', store => store.unlockPin('123456')], ['biometric', store => store.unlockBiometric()],
  ['given-key', (store, key) => store.unlockWithKey(key)], ['create-given-key', (store, key) => store.createWithKey(key)], ['state', store => store.keyState()],
  ['get', store => store.get('device')], ['put', store => store.put('new', new Uint8Array([9]))], ['delete', store => store.delete('device')],
  ['set-PIN', store => store.setPin('123456', 'pin')], ['change-PIN', store => store.changePin('123456', '654321', 'pin')], ['clear-PIN', store => store.clearPin()],
  ['enable-biometric', store => store.enableBiometric('123456')], ['biometric-availability', store => store.biometricAvailable()], ['destroy', store => store.destroy()],
  ['copy', store => store.profileKeyCopy()], ['protected-query', store => store.isProtected()], ['biometric-query', store => store.biometricEnabled()],
];
for (const timing of ['old-unlocked', 'new'] as const) for (const [name, action] of actions) it(`rejects ${name} for ${timing} objects at a removing incarnation before native/provider work`, async () => {
  const h = await harness(); h.map.set(stamp, 'removing-v1'); const store = timing === 'new' ? h.open() : h.before;
  const open = vi.spyOn(h.idb, 'open'), get = vi.spyOn(IDBObjectStore.prototype, 'get'), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), decrypt = vi.spyOn(crypto.subtle, 'decrypt'), imported = vi.spyOn(crypto.subtle, 'importKey');
  await expect(Promise.resolve().then(() => action(store, h.key))).rejects.toMatchObject({ name: 'Locked' });
  expect(open).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(decrypt).not.toHaveBeenCalled(); expect(imported).not.toHaveBeenCalled(); expect(h.map.get(stamp)).toBe('removing-v1');
});
for (const marker of ['removed-v1', 'v2', '', 'unknown']) it(`rejects a cold object with unsupported stamp ${JSON.stringify(marker)} without native key access`, async () => {
  const h = await harness(); h.map.set(stamp, marker); const store = h.open(), open = vi.spyOn(h.idb, 'open');
  await expect(store.unlockGrace()).rejects.toMatchObject({ name: 'Locked' }); expect(open).not.toHaveBeenCalled(); expect(h.map.get(stamp)).toBe(marker);
});
it('admits unchanged legacy absence and canonical v1 without weakening ordinary key behavior', async () => {
  const h = await harness(); h.before.lock(); const normal = h.open(); expect(await normal.unlockGrace()).toBe(true); expect(await normal.get('device')).toEqual(new Uint8Array([4, 5, 6])); normal.lock();
  h.map.delete(stamp); const legacy = h.open(); expect(await legacy.unlockGrace()).toBe(true); expect(await legacy.get('device')).toEqual(new Uint8Array([4, 5, 6]));
});
it('fences two cold removing objects and queued I/O after actual native erasure without resurrection', async () => {
  const h = await harness(); h.map.set(stamp, 'removing-v1'); const first = h.open(), second = h.open();
  await expect(first.unlockGrace()).rejects.toMatchObject({ name: 'Locked' }); await expect(second.unlockWithKey(h.key)).rejects.toMatchObject({ name: 'Locked' });
  const held = deferred(), release = deferred();
  const erasing = h.locks.withLock('fathom-keystore-io-' + profile, async () => {
    held.resolve(); await release.promise;
    const db = await new Promise<IDBDatabase>((yes, no) => { const request = h.idb.open(KEYS_DB); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); });
    try { await new Promise<void>((yes, no) => { const tx = db.transaction([VALUES_STORE, 'grace'], 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); tx.objectStore(VALUES_STORE).delete(profile + '/device'); tx.objectStore('grace').delete('fathom-' + profile); }); }
    finally { db.close(); }
  });
  await held.promise; const pending = [first.get('device'), second.delete('device'), Promise.resolve().then(() => first.put('resurrection', new Uint8Array([9])))];
  for (const work of pending) void work.catch(() => {}); release.resolve(); await erasing;
  for (const work of pending) await expect(work).rejects.toMatchObject({ name: 'Locked' });
  const db = await new Promise<IDBDatabase>((yes, no) => { const request = h.idb.open(KEYS_DB); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); });
  try { const keys = await new Promise<IDBValidKey[]>((yes, no) => { const request = db.transaction(VALUES_STORE).objectStore(VALUES_STORE).getAllKeys(); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); }); expect(keys).toEqual([]); }
  finally { db.close(); }
  expect(h.map.get(stamp)).toBe('removing-v1');
});
it('rechecks incarnation after cold import before dispatching the actual biometric availability provider', async () => {
  const h = await harness(), isAvailable = vi.fn(async () => true), webauthn: WebAuthnProvider = { isAvailable, createCredential: async () => null, getPRF: async () => null, assert: async () => false };
  const store = h.open(webauthn), checking = store.biometricAvailable(); h.map.set(stamp, 'removing-v1');
  await expect(checking).rejects.toMatchObject({ name: 'Locked' }); expect(isAvailable).not.toHaveBeenCalled();
});
it('physically awaits the actual biometric probe and rejects its late result after the stamp changes', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), isAvailable = vi.fn(async () => { entered.resolve(); await release.promise; return true; });
  const store = h.open({ isAvailable, createCredential: async () => null, getPRF: async () => null, assert: async () => false }); let settled = false;
  const checking = store.biometricAvailable(); void checking.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; h.map.set(stamp, 'removing-v1'); await Promise.resolve(); expect(settled).toBe(false); }
  finally { release.resolve(); }
  await expect(checking).rejects.toMatchObject({ name: 'Locked' });
});
for (const create of [false, true]) it(`rejects cold unsupported given-key ${create ? 'creation' : 'unlock'} before invoking caller copy code`, async () => {
  const h = await harness(); h.map.set(stamp, 'removing-v1'); const store = h.open(), slice = vi.fn(() => { throw new Error('caller copy code'); }); Object.defineProperty(h.key, 'slice', { value: slice });
  await expect(create ? store.createWithKey(h.key) : store.unlockWithKey(h.key)).rejects.toMatchObject({ name: 'Locked' }); expect(slice).not.toHaveBeenCalled();
});
for (const method of ['PIN', 'biometric'] as const) for (const timing of ['delayed', 'queued-release', 'falsy-release'] as const) it(`rejects a successful ${method} adoption across ${timing} actual repair ownership`, async () => {
  const h = await harness(), record = (await h.grace.slot('fathom-' + profile).get())!, webauthn: WebAuthnProvider = {
    isAvailable: async () => true, createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: true }), getPRF: async () => new Uint8Array(32).fill(7).buffer, assert: async () => true,
  };
  const store = h.open(webauthn); await store.unlockGrace(); await store.setPin('123456', 'pin');
  if (method === 'biometric') expect(await store.enableBiometric('123456')).toEqual({ ok: true }); store.lock();
  await h.grace.slot('fathom-' + profile).save(record);
  const entered = deferred(), release = deferred(), acquire = h.locks.tryHold.bind(h.locks); let intercepted = false;
  h.locks.tryHold = async name => {
    const held = await acquire(name);
    if (name !== 'fathom-keystore-' + profile || intercepted || !held) return held;
    intercepted = true; entered.resolve(); if (timing !== 'queued-release') await release.promise;
    return { release() { held.release(); if (timing === 'queued-release') queueMicrotask(() => h.map.set(stamp, 'removing-v1')); if (timing === 'falsy-release') throw false; } };
  };
  const remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), unlocking = method === 'PIN' ? store.unlockPin('123456') : store.unlockBiometric();
  void unlocking.catch(() => {});
  try { await entered.promise; if (timing !== 'queued-release') h.map.set(stamp, 'removing-v1'); }
  finally { release.resolve(); }
  await expect(unlocking).rejects.toMatchObject({ name: 'Locked' });
  expect(remove.mock.contexts.filter(value => (value as IDBObjectStore).name === 'grace')).toHaveLength(timing === 'queued-release' ? 1 : 0);
  expect(await h.grace.slot('fathom-' + profile).get()).toEqual(timing === 'queued-release' ? null : record);
  const held = await acquire('fathom-keystore-' + profile); expect(held).not.toBeNull(); held?.release();
});
it('awaits a pending biometric refusal and rejects the null result after removal stamping', async () => {
  const h = await harness(), entered = deferred(), release = deferred(); let pending = false;
  const webauthn: WebAuthnProvider = { isAvailable: async () => true, createCredential: async () => ({ credId: 'Y3JlZA==', prfEnabled: true }),
    getPRF: async () => { if (pending) { entered.resolve(); await release.promise; return null; } return new Uint8Array(32).fill(7).buffer; }, assert: async () => true };
  const store = h.open(webauthn); await store.unlockGrace(); await store.setPin('123456', 'pin'); expect(await store.enableBiometric('123456')).toEqual({ ok: true }); store.lock(); pending = true;
  let settled = false; const unlocking = store.unlockBiometric(); void unlocking.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; h.map.set(stamp, 'removing-v1'); await Promise.resolve(); expect(settled).toBe(false); }
  finally { release.resolve(); }
  await expect(unlocking).rejects.toMatchObject({ name: 'Locked' });
});
