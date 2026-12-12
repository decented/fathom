import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { openDeviceDb } from './device-db';

const loading = vi.hoisted(() => ({ entered: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('./device-db-exchange-write', async original => {
  const implementation = await original<typeof import('./device-db-exchange-write')>();
  loading.entered?.(); if (loading.release) await loading.release; return implementation;
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }

it('holds actual cold append before writes/notifications and commits captured row bytes/checkpoint after settlement', async () => {
  const channel = { postMessage: vi.fn(), onmessage: null, close: vi.fn() };
  const db = await openDeviceDb({ factory: new IDBFactory(), keyRange: IDBKeyRange, channel });
  await db.addProfile({ id: 'ordinary', person: '1'.repeat(64), device: '2'.repeat(64), role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
  const heard = vi.fn(); db.onAppend(heard);
  const entered = deferred(), release = deferred(); loading.entered = entered.resolve; loading.release = release.promise;
  const bytes = Uint8Array.of(1, 2, 3), event = { kind: 'event' as const, id: 'original', wire: 'signed-original', tier: 't', by: 'ordinary' };
  const media = { kind: 'blob' as const, id: 'media', bytes, tier: 't', by: 'ordinary' }, checkpoint = { profile: 'ordinary', from: 0, to: 2 };
  const pending = db.append([event, media], checkpoint);
  try {
    await entered.promise; event.wire = 'changed'; bytes.fill(9); checkpoint.to = 99; checkpoint.profile = 'missing';
    expect(await db.after(0)).toEqual([]); expect(await db.head()).toBe(0); expect(await db.profile('ordinary')).toMatchObject({ published: 0 });
    expect(channel.postMessage).not.toHaveBeenCalled(); expect(heard).not.toHaveBeenCalled();
    release.resolve(); expect((await pending)?.map(row => row.id)).toEqual(['original', 'media']);
    const rows = await db.after(0); expect(rows[0]).toMatchObject({ wire: 'signed-original' });
    const blob = rows[1]!; expect(blob.kind === 'blob' && [...blob.bytes]).toEqual([1, 2, 3]);
    expect(await db.head()).toBe(2); expect(await db.profile('ordinary')).toMatchObject({ published: 2 });
    expect(channel.postMessage).toHaveBeenCalledExactlyOnceWith({ head: 2 }); expect(heard).toHaveBeenCalledExactlyOnceWith(2);
  } finally { release.resolve(); loading.entered = loading.release = null; await pending.catch(() => {}); await db.close(); }
});
