import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { DEVICE_DB_NAME, openDeviceDb } from './device-db';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./device-db-profile-write', async original => {
  const implementation = await original<typeof import('./device-db-profile-write')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

it('owns input before actual cold loading, then admits against current profiles inside a new native transaction', async () => {
  const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange });
  const entered = deferred(), release = deferred(); loading.entered = entered.resolve; loading.release = release.promise;
  const row = { id: 'target', person: '1'.repeat(64), device: '2'.repeat(64), role: 'adult' as const, name: 'Ada', colour: 'teal', lock: 'none' as const, lockRequired: false, setup: null, createdAt: 1, familyId: 'aa'.repeat(16) };
  const original = { ...row };
  const pending = db.reserveDeviceSetupProfile(row, '11'.repeat(16)); void pending.catch(() => {});
  try {
    await entered.promise; row.id = 'mutated'; row.person = '3'.repeat(64);
    // Another tab may commit while the cold module loads. Admission must happen after
    // settlement, against that actual transaction, rather than the earlier empty view.
    expect(await db.profiles()).toEqual([]);
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(DEVICE_DB_NAME); open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const raw = open.result, tx = raw.transaction('profiles', 'readwrite');
        tx.objectStore('profiles').add({ ...original, id: 'ordinary', cursor: 0, published: 0 });
        tx.oncomplete = () => { raw.close(); resolve(); };
        tx.onabort = () => { raw.close(); reject(tx.error); };
      };
    });
    release.resolve(); await expect(pending).rejects.toMatchObject({ reason: 'person-present' });
    expect((await db.profiles()).map(profile => profile.id)).toEqual(['ordinary']);
  } finally { release.resolve(); loading.entered = loading.release = null; await pending.catch(() => {}); await db.close(); }
});
