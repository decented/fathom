import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./device-db-profile-write', async original => {
  const implementation = await original<typeof import('./device-db-profile-write')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

it('owns label members before actual cold loading without invoking array map or species', async () => {
  const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange });
  const familyId = 'aa'.repeat(16), person = '1'.repeat(64);
  await new Promise<void>((resolve, reject) => {
    const open = factory.open(DEVICE_DB_NAME); open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const raw = open.result, tx = raw.transaction('profiles', 'readwrite');
      tx.objectStore('profiles').add({ id: 'ordinary', person, device: '2'.repeat(64), role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1, familyId, cursor: 0, published: 0 });
      tx.oncomplete = () => { raw.close(); resolve(); };
      tx.onabort = () => { raw.close(); reject(tx.error); };
    };
  });
  const entered = deferred(), release = deferred(); loading.entered = entered.resolve; loading.release = release.promise;
  const members = [{ person, name: 'Captured', colour: 'blue' }];
  Object.defineProperty(members, 'map', { value: () => members });
  const pending = db.syncFamilyLabels({ familyId, version: 1, eventId: '4'.repeat(64), members });
  try {
    await entered.promise; members[0]!.name = 'Mutated'; members[0]!.colour = 'red';
    expect(await db.profile('ordinary')).toMatchObject({ name: 'Ada', colour: 'teal' });
    release.resolve(); expect(await pending).toBe(1);
    expect(await db.profile('ordinary')).toMatchObject({ name: 'Captured', colour: 'blue' });
  } finally { release.resolve(); loading.entered = loading.release = null; await pending.catch(() => {}); await db.close(); }
});
