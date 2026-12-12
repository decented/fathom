import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { deviceDbContract } from '../../app/device-db.contract';
import { assertDeviceSetupProfileAdmission } from '../../app/device-db-profile-policy';
import type { ProfileRow } from '../../app/profiles';
import { DEVICE_DB_NAME, type ChannelPort, openDeviceDb } from './device-db';

// The in-memory stand-in for BroadcastChannel: a message reaches every other port of the same hub, never the sender's own.
export function channelHub(): () => ChannelPort {
  const ports = new Set<ChannelPort>();
  return () => {
    const port: ChannelPort = {
      onmessage: null,
      postMessage(m) {
        for (const p of ports) if (p !== port) p.onmessage?.({ data: m });
      },
      close() {
        ports.delete(port);
      },
    };
    ports.add(port);
    return port;
  };
}

deviceDbContract('IndexedDB (fake-indexeddb)', () => openDeviceDb({ factory: new IDBFactory(), keyRange: IDBKeyRange }));

describe('device-db adapter (spec 05 §4)', () => {
  const targetRow = (id: string) => ({ id, person: '1'.repeat(64), device: '2'.repeat(64), role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 }) as const;

  for (const order of ['ordinary-first', 'target-first', 'two-targets'] as const) it(`serializes ${order} reservations across separate database connections`, async () => {
    const factory = new IDBFactory();
    const a = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    const b = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    try {
      const jobs = order === 'ordinary-first'
        ? [a.addProfile(targetRow('ordinary')), b.reserveDeviceSetupProfile(targetRow('target'), '11'.repeat(16))]
        : [a.reserveDeviceSetupProfile(targetRow('target'), '11'.repeat(16)), order === 'two-targets'
          ? b.reserveDeviceSetupProfile(targetRow('second-target'), '22'.repeat(16)) : b.addProfile(targetRow('ordinary'))];
      const results = await Promise.allSettled(jobs);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      const rows = await b.profiles(); expect(rows).toHaveLength(1);
      expect(await a.profiles()).toEqual(rows);
      expect(rows[0]!.id).toBe(order === 'ordinary-first' ? 'ordinary' : 'target');
    } finally { await a.close(); await b.close(); }
  });

  for (const marker of [undefined, null, '', 'malformed']) it(`holds a stored own reservation field even when its value is ${String(marker)}`, async () => {
    const factory = new IDBFactory();
    const db = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    try {
      await new Promise<void>((resolve, reject) => {
        const open = factory.open(DEVICE_DB_NAME);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const raw = open.result, tx = raw.transaction('profiles', 'readwrite');
          tx.objectStore('profiles').add({ ...targetRow('legacy-target'), cursor: 0, published: 0, deviceSetup: marker });
          tx.oncomplete = () => { raw.close(); resolve(); };
          tx.onabort = () => { raw.close(); reject(tx.error); };
        };
      });
      const before = await db.profiles();
      await expect(db.addProfile(targetRow('ordinary'))).rejects.toMatchObject({ reason: 'target-reserved' });
      await expect(db.addProfile({ ...targetRow('other-person-alias'), person: '3'.repeat(64), device: '2'.repeat(16) + '3'.repeat(48) })).rejects.toMatchObject({ reason: 'target-device-reserved' });
      await expect(db.reserveDeviceSetupProfile(targetRow('new-target'), '11'.repeat(16))).rejects.toMatchObject({ reason: 'person-present' });
      expect(await db.profiles()).toEqual(before);
    } finally { await db.close(); }
  });

  for (const order of ['ordinary-first', 'target-first'] as const) it(`serializes different-person prefix collisions across connections in ${order} order`, async () => {
    const factory = new IDBFactory(), a = await openDeviceDb({ factory, keyRange: IDBKeyRange }), b = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    try {
      const prefix = 'ab'.repeat(8), ordinary = { ...targetRow('ordinary'), device: prefix + '11'.repeat(24) };
      const target = { ...targetRow('target'), person: '3'.repeat(64), device: prefix + '22'.repeat(24) };
      const jobs = order === 'ordinary-first' ? [a.addProfile(ordinary), b.reserveDeviceSetupProfile(target, '11'.repeat(16))]
        : [a.reserveDeviceSetupProfile(target, '11'.repeat(16)), b.addProfile(ordinary)];
      const results = await Promise.allSettled(jobs);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect(await a.profiles()).toHaveLength(1); expect(await b.profiles()).toEqual(await a.profiles());
    } finally { await a.close(); await b.close(); }
  });

  it('keeps ordinary legacy admission compatible while a target holds an unknown stored device namespace', async () => {
    const factory = new IDBFactory(), db = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    try {
      await new Promise<void>((resolve, reject) => {
        const open = factory.open(DEVICE_DB_NAME); open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const raw = open.result, tx = raw.transaction('profiles', 'readwrite');
          tx.objectStore('profiles').add({ ...targetRow('legacy'), device: 'malformed', cursor: 0, published: 0 });
          tx.oncomplete = () => { raw.close(); resolve(); }; tx.onabort = () => { raw.close(); reject(tx.error); };
        };
      });
      expect(await db.addProfile({ ...targetRow('ordinary'), person: '3'.repeat(64) })).toMatchObject({ id: 'ordinary' });
      await expect(db.reserveDeviceSetupProfile({ ...targetRow('target'), person: '4'.repeat(64), device: '5'.repeat(64) }, '11'.repeat(16))).rejects.toThrow();
      expect((await db.profiles()).map(row => row.id).sort()).toEqual(['legacy', 'ordinary']);
    } finally { await db.close(); }
  });

  it('checks reservation field presence without invoking a malformed marker getter', () => {
    const existing = { ...targetRow('existing'), cursor: 0, published: 0 } as ProfileRow;
    Object.defineProperty(existing, 'deviceSetup', { get() { throw new Error('marker value must not be read'); } });
    expect(() => assertDeviceSetupProfileAdmission([existing], targetRow('ordinary'), false)).toThrow(expect.objectContaining({ reason: 'target-reserved' }));
  });

  it('shares one database between two connections, and announces an append to the other tab by channel', async () => {
    const factory = new IDBFactory();
    const port = channelHub();
    const a = await openDeviceDb({ factory, keyRange: IDBKeyRange, channel: port() });
    const b = await openDeviceDb({ factory, keyRange: IDBKeyRange, channel: port() });
    const heardByB: number[] = [];
    const heardByA: number[] = [];
    b.onAppend((h) => heardByB.push(h));
    a.onAppend((h) => heardByA.push(h));
    await a.append([{ kind: 'event', id: 'e1', wire: '{}', tier: 't', by: 'p' }]);
    expect(heardByB).toEqual([1]);
    expect(heardByA).toEqual([1]); // the appending instance is told directly, not by channel
    expect((await b.after(0)).map((r) => r.id)).toEqual(['e1']);
    expect(await b.head()).toBe(1);
    await a.close();
    await b.close();
  });

  it('keeps label stamps across connections and reopen so an older profile or tab cannot regress the picker', async () => {
    const factory = new IDBFactory();
    const a = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    const b = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    const familyId = 'ab'.repeat(16);
    const person = '1'.repeat(64);
    await a.addProfile({ id: 'child', person, device: '2'.repeat(64), familyId, role: 'child', name: 'Sam', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
    const latest = { familyId, version: 5, eventId: '2'.repeat(64), members: [{ person, name: 'Samuel', colour: 'blue' }] };
    const older = { ...latest, version: 4, members: [{ person, name: 'Old name', colour: 'red' }] };
    await Promise.all([a.syncFamilyLabels(latest), b.syncFamilyLabels(older)]);
    expect(await b.profile('child')).toMatchObject({ name: 'Samuel', colour: 'blue' });
    await a.close();
    await b.close();
    const reopened = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    expect(await reopened.syncFamilyLabels(older)).toBe(0);
    expect(await reopened.profile('child')).toMatchObject({ name: 'Samuel', colour: 'blue' });
    await reopened.close();
  });

  it('ignores a channel message that is not a head', async () => {
    const port = channelHub();
    const a = await openDeviceDb({ factory: new IDBFactory(), keyRange: IDBKeyRange, channel: port() });
    const other = port();
    const heard: number[] = [];
    a.onAppend((h) => heard.push(h));
    other.postMessage('hello');
    other.postMessage({ head: 'x' });
    expect(heard).toEqual([]);
    await a.close();
  });

  it('keeps its data across a reopen', async () => {
    const factory = new IDBFactory();
    const a = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    await a.addProfile({ id: 'p', person: '1'.repeat(64), device: '2'.repeat(64), role: 'child', name: 'Sam', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
    await a.append([{ kind: 'event', id: 'e1', wire: '{}', tier: 't', by: 'p' }]);
    await a.putSetting('inactivity-minutes', '20');
    await a.close();
    const b = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    expect((await b.profile('p'))!.name).toBe('Sam');
    expect(await b.head()).toBe(1);
    expect(await b.setting('inactivity-minutes')).toBe('20');
    await b.close();
  });

  it('deletes the bytes of the blob rows it prunes, and only those (spec 05 §4)', async () => {
    const factory = new IDBFactory();
    const db = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    const blob = (id: string) => ({ kind: 'blob', id, bytes: Uint8Array.of(1, 2, 3), tier: 't', by: 'p' }) as const;
    await db.append([blob('h1'), blob('h2'), blob('h3')]);
    await db.deleteThrough(2, new Set([1]));
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const open = factory.open(DEVICE_DB_NAME);
      open.onsuccess = () => {
        const req = open.result.transaction('blobBytes', 'readonly').objectStore('blobBytes').getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      };
      open.onerror = () => reject(open.error);
    });
    expect(keys).toEqual([1, 3]);
    await db.close();
  });

  it('moves a version 1 database\'s blob bytes into their own store and keeps its rows (spec 05 §4)', async () => {
    const factory = new IDBFactory();
    // What version 1 stored: the bytes inside the exchange row, no weight, no held store.
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(DEVICE_DB_NAME, 1);
      open.onupgradeneeded = () => {
        const db = open.result;
        db.createObjectStore('profiles', { keyPath: 'id' });
        db.createObjectStore('settings');
        db.createObjectStore('exchange', { keyPath: 'seq', autoIncrement: true }).createIndex('kindId', ['kind', 'id']);
        db.createObjectStore('meta');
      };
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(['exchange', 'meta'], 'readwrite');
        tx.objectStore('exchange').add({ kind: 'blob', id: 'h1', bytes: Uint8Array.of(1, 2, 3), tier: 't', by: 'p' });
        tx.objectStore('exchange').add({ kind: 'event', id: 'e1', wire: '{"id":"e1"}', tier: 't', by: 'p' });
        tx.objectStore('meta').put(2, 'head');
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
    const db = await openDeviceDb({ factory, keyRange: IDBKeyRange });
    const rows = await db.after(0);
    expect(rows.map((r) => [r.kind, r.id, r.seq])).toEqual([['blob', 'h1', 1], ['event', 'e1', 2]]);
    const b = rows[0]!;
    expect(b.kind === 'blob' && Array.from(b.bytes)).toEqual([1, 2, 3]);
    expect(await db.exchangeSize()).toEqual({ rows: 2, bytes: 3 + 11, oldest: 1 });
    expect(await db.hasBlob('h1', 't')).toBe(true);
    await db.append([{ kind: 'blob', id: 'h2', bytes: Uint8Array.of(9), tier: 't', by: 'p' }]);
    expect((await db.after(2))[0]).toMatchObject({ id: 'h2', seq: 3 });
    await db.close();
  });
});

describe('device-db versionchange (spec 14 §7)', () => {
  it('tells its owner when a newer tab upgrades the database, then lets it', async () => {
    const factory = new IDBFactory();
    let told = 0;
    await openDeviceDb({ factory, keyRange: IDBKeyRange, onVersionChange: () => void told++ });
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open(DEVICE_DB_NAME, 99);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    expect(told).toBe(1);
    upgraded.close();
  });
});
