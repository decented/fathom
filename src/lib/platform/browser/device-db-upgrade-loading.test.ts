import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./device-db-upgrade', async original => {
  const implementation = await original<typeof import('./device-db-upgrade')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
it('settles the actual schema module before dispatching native opening or starting an upgrade transaction', async () => {
  const factory = new IDBFactory(), open = vi.spyOn(factory, 'open'), entered = deferred(), release = deferred();
  loading.entered = entered.resolve; loading.release = release.promise;
  const pending = openDeviceDb({ factory, keyRange: IDBKeyRange });
  try {
    await entered.promise; expect(open).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
    release.resolve(); const db = await pending;
    expect(open).toHaveBeenCalledExactlyOnceWith(DEVICE_DB_NAME, 2);
    expect(await db.profiles()).toEqual([]); await db.close();
  } finally { release.resolve(); loading.entered = loading.release = null; await (await pending).close(); }
});
