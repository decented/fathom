import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { inProcessLocks } from '../../core/ports';
import { profileKeyStore } from './keystore';
import { memoryGraceSlots } from './keystore-storage';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./keystore-given-key', async original => {
  const implementation = await original<typeof import('./keystore-given-key')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
it('owns given bytes before the real import and retains the native key-state lock through cold cancellation', async () => {
  const idb = new IDBFactory(), locks = inProcessLocks(), map = new Map<string, string>(), entered = deferred(), release = deferred();
  const store = profileKeyStore({ idb, locks, profileId: 'kid', grace: memoryGraceSlots(), rp: { rpId: 'fathom.test', rpName: 'Fathom' }, strings: { getItem: key => map.get(key) ?? null, setItem: (key, value) => { map.set(key, value); }, removeItem: key => { map.delete(key); } } });
  const caller = new Uint8Array(32).fill(4), owned = caller.slice(); vi.spyOn(caller, 'slice').mockReturnValue(owned);
  loading.entered = entered.resolve; loading.release = release.promise;
  const pending = store.createWithKey(caller); void pending.catch(() => {});
  try {
    await entered.promise; caller.fill(0); store.lock();
    expect(await locks.tryHold('fathom-keystore-kid')).toBeNull(); expect(await idb.databases()).toEqual([]); expect([...owned]).toEqual(new Array(32).fill(4));
    release.resolve(); await expect(pending).rejects.toMatchObject({ name: 'Locked' });
    expect([...owned]).toEqual(new Array(32).fill(0)); expect(map.size).toBe(0); expect(await idb.databases()).toEqual([]);
    const held = await locks.tryHold('fathom-keystore-kid'); expect(held).not.toBeNull(); held!.release();
  } finally { release.resolve(); loading.entered = loading.release = null; await pending.catch(() => {}); }
});
