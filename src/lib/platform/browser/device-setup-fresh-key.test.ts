import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { profileKeyStore, type FreshDeviceSetupKeyScope } from './keystore';
import { memoryGraceSlots, openKeysDb } from './keystore-storage';

const profile = 'a'.repeat(32), rp = { rpId: 'fathom.test', rpName: 'Fathom' };
function env() {
  const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>(), grace = memoryGraceSlots();
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } };
  const open = () => profileKeyStore({ idb, locks, strings, grace, profileId: profile, rp });
  return { idb, locks, map, grace, strings, open };
}
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function rows(idb: IDBFactory) {
  const db = await openKeysDb(idb);
  try { return await new Promise<IDBValidKey[]>((yes, no) => { const request = db.transaction('values').objectStore('values').getAllKeys(); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); }); }
  finally { db.close(); }
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('physically scoped fresh target key creation', () => {
  it('copies caller bytes before the queue, retains only after preserve, and retires/wipes its read view', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open(), input = new Uint8Array(32).fill(7), held = await e.locks.tryHold(`fathom-keystore-${profile}`);
    let view!: FreshDeviceSetupKeyScope, read!: Uint8Array;
    const creating = store.withFreshDeviceSetupKey(input, async scope => {
      view = scope; await scope.put('device', new Uint8Array([4, 5]));
      read = (await scope.get('device'))!; expect([...read]).toEqual([4, 5]); scope.preserve(); return 'pending';
    }, () => undefined);
    input.fill(0); held!.release(); expect(await creating).toBe('pending');
    expect([...read]).toEqual([0, 0]); expect(() => view.preserve()).toThrow('retired');
    await expect(view.get('device')).rejects.toThrow('retired');
    expect(store.isLocked()).toBe(true); expect(await store.unlockGrace()).toBe(true);
    expect([...store.profileKeyCopy()]).toEqual(new Array(32).fill(7)); expect([...(await store.get('device'))!]).toEqual([4, 5]);
  });
  it('cleans an unpreserved callback failure and leaves a collided stale flag untouched', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open();
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32), async scope => { await scope.put('partial', new Uint8Array([1])); throw new Error('cancelled'); }, () => undefined)).rejects.toThrow('cancelled');
    expect(await rows(e.idb)).toEqual([]); expect([...e.map]).toEqual([['fathom-' + profile + '.deviceSetupIncarnation', 'v1']]); expect(await e.grace.slot('fathom-' + profile).get()).toBeNull();
    const collision = e.open(); e.map.set('fathom-' + profile + '.unknown', 'untouched'); const work = vi.fn();
    await expect(collision.withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
    expect(e.map.get('fathom-' + profile + '.unknown')).toBe('untouched'); expect(work).not.toHaveBeenCalled();
  });
  it('preserves actual registry success after logical revocation and before the next current check', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open(), entered = deferred(), commit = deferred(); let revoked = false;
    const creating = store.withFreshDeviceSetupKey(new Uint8Array(32).fill(9), async scope => {
      await scope.put('device', new Uint8Array([2])); entered.resolve();
      await commit.promise; scope.preserve(); return 'pending';
    }, () => { if (revoked) throw new Error('revoked'); });
    await entered.promise; revoked = true; store.lock(); commit.resolve(); await expect(creating).rejects.toThrow();
    expect(await rows(e.idb)).toEqual([profile + '/device']); expect(await e.grace.slot('fathom-' + profile).get()).not.toBeNull();
  });
  it('fences original cached I/O and key copies while the scoped callback owns creation', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open(), entered = deferred(), done = deferred();
    const creating = store.withFreshDeviceSetupKey(new Uint8Array(32), async scope => { entered.resolve(); await done.promise; scope.preserve(); }, () => undefined);
    await entered.promise;
    await expect(store.get('x')).rejects.toMatchObject({ name: 'Busy' }); await expect(store.put('x', new Uint8Array(1))).rejects.toMatchObject({ name: 'Busy' }); await expect(store.delete('x')).rejects.toMatchObject({ name: 'Busy' });
    expect(() => store.profileKeyCopy()).toThrow('device setup');
    done.resolve(); await creating;
  });
  it('drains abandoned physical encryption before owned cleanup and keeps the actual key-store lock', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open(), entered = deferred(), release = deferred();
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { if (args[2] instanceof Uint8Array && args[2].byteLength === 3) { entered.resolve(); await release.promise; } return encrypt(...args); });
    const creating = store.withFreshDeviceSetupKey(new Uint8Array(32), async scope => { void scope.put('late', new Uint8Array(3)); await entered.promise; throw new Error('cancelled'); }, () => undefined);
    await entered.promise; expect(await e.locks.tryHold(`fathom-keystore-${profile}`)).toBeNull();
    release.resolve(); await expect(creating).rejects.toThrow('cancelled'); spy.mockRestore(); expect(await rows(e.idb)).toEqual([]);
  });
  it('does not hide a failed scoped write caught by a callback', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open();
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32), async scope => { await scope.put('', new Uint8Array(1)).catch(() => undefined); await expect(scope.put('after-failure', new Uint8Array([3]))).rejects.toThrow('KeyStore name'); }, () => undefined)).rejects.toThrow('KeyStore name');
    expect(await rows(e.idb)).toEqual([]); expect([...e.map]).toEqual([['fathom-' + profile + '.deviceSetupIncarnation', 'v1']]);
  });
  it('refuses a queued lock epoch without touching an existing cached key', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open(); await store.unlockGrace(); const before = store.profileKeyCopy();
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32), async () => undefined, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
    expect(store.profileKeyCopy()).toEqual(before);
    store.lock(); const held = await e.locks.tryHold(`fathom-keystore-${profile}`);
    const creating = store.withFreshDeviceSetupKey(new Uint8Array(32), async () => undefined, () => undefined); store.lock(); held!.release();
    await expect(creating).rejects.toMatchObject({ name: 'Locked' }); expect(await store.unlockGrace()).toBe(true); expect(store.profileKeyCopy()).toEqual(before);
  });
  it('fences stale second objects through actual shared locks, retaining the incarnation after cleanup', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), stale = e.open(), remover = e.open();
    await stale.unlockGrace(); const oldKey = stale.profileKeyCopy(); await remover.destroy();
    const creator = e.open(), entered = deferred(), release = deferred();
    const creating = creator.withFreshDeviceSetupKey(new Uint8Array(32).fill(11), async () => { entered.resolve(); await release.promise; throw new Error('cancelled'); }, () => undefined);
    await entered.promise;
    let settled = false;
    const late = stale.delete('stale'); void late.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    await expect(stale.put('stale', new Uint8Array([8]))).rejects.toThrow('incarnation');
    release.resolve(); await expect(creating).rejects.toThrow('cancelled'); await expect(late).rejects.toThrow('incarnation');
    expect(await rows(e.idb)).toEqual([]); expect(() => stale.profileKeyCopy()).toThrow('incarnation');
    expect(oldKey.some(byte => byte !== 0)).toBe(true);
    const retry = e.open(); await expect(retry.withFreshDeviceSetupKey(new Uint8Array(32), async () => undefined, () => undefined)).rejects.toMatchObject({ name: 'DeviceSetupKeyCollision' });
    await expect(retry.unlockGrace()).rejects.toMatchObject({ name: 'KeyLost' }); expect(await retry.createWithKey(oldKey)).toBe(false);
  });
  it('preserves the claim through ordinary destruction and refuses a stale cached destroy', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), stale = e.open(), creator = e.open();
    await creator.withFreshDeviceSetupKey(new Uint8Array(32), async scope => { await scope.put('keep', new Uint8Array([9])); scope.preserve(); }, () => undefined);
    await expect(stale.destroy()).rejects.toThrow('incarnation'); expect(await rows(e.idb)).toEqual([profile + '/keep']);
    await creator.destroy(); expect(await rows(e.idb)).toEqual([]); expect(e.map.has('fathom-' + profile + '.deviceSetupIncarnation')).toBe(true);
  });

  it('stops setup dispatch after logical cancellation during the actual profile-key import', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), entered = deferred(), release = deferred(), saved = vi.fn(); let cancelled = false;
    const slot = e.grace.slot.bind(e.grace);
    e.grace.slot = namespace => { const original = slot(namespace); return { ...original, async save(record) { saved(); await original.save(record); } }; };
    const store = e.open(), original = crypto.subtle.importKey.bind(crypto.subtle); let first = true;
    vi.spyOn(crypto.subtle, 'importKey').mockImplementation(async (...args: Parameters<typeof original>) => { const imported = await original(...args); if (first) { first = false; entered.resolve(); await release.promise; } return imported; });
    const creating = store.withFreshDeviceSetupKey(new Uint8Array(32), async () => undefined, () => { if (cancelled) throw new Error('cancelled'); });
    await entered.promise; cancelled = true;
    expect(await e.locks.tryHold(`fathom-keystore-${profile}`)).toBeNull(); expect(await e.locks.tryHold(`fathom-keystore-io-${profile}`)).toBeNull();
    release.resolve(); await expect(creating).rejects.toThrow('cancelled'); expect(saved).not.toHaveBeenCalled();
    expect(await e.grace.slot('fathom-' + profile).get()).toBeNull(); expect([...e.map]).toEqual([['fathom-' + profile + '.deviceSetupIncarnation', 'v1']]);
  });
  it('becomes permanently dead on uncertain owned cleanup and never schedules a later deletion', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), slot = e.grace.slot.bind(e.grace); let clears = 0;
    e.grace.slot = namespace => ({ ...slot(namespace), async clear() { clears++; throw new Error('cleanup uncertain'); } });
    const store = e.open();
    await expect(store.withFreshDeviceSetupKey(new Uint8Array(32), async scope => { await scope.put('partial', new Uint8Array([1])); }, () => undefined)).rejects.toThrow('cleanup uncertain');
    expect(clears).toBe(1); await expect(store.destroy()).rejects.toMatchObject({ name: 'Destroyed' }); expect(clears).toBe(1);
    expect(await e.grace.slot('fathom-' + profile).get()).not.toBeNull();
  });
  it('uses intrinsic key bytes without invoking caller length, slice or iteration', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), store = e.open(), key = new Uint8Array(32).fill(13), override = vi.fn(() => { throw new Error('override invoked'); });
    Object.defineProperties(key, { length: { get: override }, slice: { value: override }, [Symbol.iterator]: { value: override } });
    await store.withFreshDeviceSetupKey(key, async scope => { scope.preserve(); }, () => undefined);
    expect(override).not.toHaveBeenCalled(); expect(await store.unlockGrace()).toBe(true); expect(store.profileKeyCopy()).toEqual(new Uint8Array(32).fill(13));
  });

  it('refuses an old PIN key adoption that physically finishes after a new strict incarnation', async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const e = env(), old = e.open(); await old.unlockGrace(); await old.put('device', new Uint8Array([1])); await old.setPin('123456', 'pin'); old.lock();
    const stale = e.open(), entered = deferred(), release = deferred(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => { const bytes = await decrypt(...args); entered.resolve(); await release.promise; return bytes; });
    const unlocking = stale.unlockPin('123456'); void unlocking.catch(() => {}); await entered.promise;
    await old.destroy(); const fresh = e.open();
    await fresh.withFreshDeviceSetupKey(new Uint8Array(32).fill(21), async scope => { await scope.put('device', new Uint8Array([2])); scope.preserve(); }, () => undefined);
    release.resolve(); await expect(unlocking).rejects.toThrow('incarnation');
    expect(stale.isLocked()).toBe(true); expect(await fresh.unlockGrace()).toBe(true); expect(await fresh.get('device')).toEqual(new Uint8Array([2]));
  });

});
