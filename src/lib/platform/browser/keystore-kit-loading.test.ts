import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { memoryGraceSlots } from './keystore-storage';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
afterEach(() => { vi.doUnmock('keystore-kit'); vi.resetModules(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it.each(['strict', 'grace', 'pin', 'biometric'] as const)('owns the first actual backend load for %s and refuses retirement before provider dispatch', async mode => {
  vi.resetModules(); vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const entered = deferred(), release = deferred(); let pinCalls = 0, biometricCalls = 0;
  vi.doMock('keystore-kit', async () => {
    const implementation = await vi.importActual<typeof import('keystore-kit')>('keystore-kit');
    const pin = implementation.Keystore.prototype.unlockPIN, biometric = implementation.Keystore.prototype.unlockBiometric;
    vi.spyOn(implementation.Keystore.prototype, 'unlockPIN').mockImplementation(function (this: InstanceType<typeof implementation.Keystore>, ...args) { pinCalls++; return pin.apply(this, args); });
    vi.spyOn(implementation.Keystore.prototype, 'unlockBiometric').mockImplementation(function (this: InstanceType<typeof implementation.Keystore>, ...args) { biometricCalls++; return biometric.apply(this, args); });
    entered.resolve(); await release.promise; return implementation;
  });
  const { profileKeyStore } = await import('./keystore');
  const profileId = 'c'.repeat(32), idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>();
  const strings = { get length() { return map.size; }, key: (index: number) => [...map.keys()][index] ?? null, getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } };
  const store = profileKeyStore({ idb, locks, strings, profileId, grace: memoryGraceSlots(), rp: { rpId: 'fathom.test', rpName: 'Fathom' } }), work = vi.fn();
  expect(store.isProtected()).toBe(false);
  const pending = mode === 'strict' ? store.withFreshDeviceSetupKey(new Uint8Array(32), work, () => undefined)
    : mode === 'grace' ? store.unlockGrace() : mode === 'pin' ? store.unlockPin('123456') : store.unlockBiometric();
  void pending.catch(() => {});
  try {
    await entered.promise; store.lock();
    if (mode === 'strict' || mode === 'grace') expect(await locks.tryHold('fathom-keystore-' + profileId)).toBeNull();
    expect(await idb.databases()).toEqual([]); expect(map.size).toBe(0);
    release.resolve(); await expect(pending).rejects.toMatchObject({ name: 'Locked' });
    expect(pinCalls).toBe(0); expect(biometricCalls).toBe(0); expect(work).not.toHaveBeenCalled();
    expect(await idb.databases()).toEqual([]); expect(map.size).toBe(0);
    const held = await locks.tryHold('fathom-keystore-' + profileId); expect(held).not.toBeNull(); held!.release();
  } finally { release.resolve(); await pending.catch(() => {}); }
});
