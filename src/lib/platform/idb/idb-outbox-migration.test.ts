import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { dbName, META, outboxKeyOf, SCHEMA_VERSION, type OutboxRow } from '../../core/store/store';
import { stepAside } from './step-aside';
import { openIdbStore } from './idb-store';

const device = 'de'.repeat(32);
const hash = 'ab'.repeat(32);
const legacy = (): OutboxRow => ({ id: hash, type: 'event', ref: hash, needs: ['cd'.repeat(32)], relays: { 'wss://r': { state: 'ok', attempts: 4, nextAt: null, note: 'duplicate: held' } }, createdAt: 15 });
const request = <T>(r: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const committed = (tx: IDBTransaction): Promise<void> => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });

/** A genuine old schema: production openIdbStore now creates v2 and cannot seed v1. */
function rawOpen(factory: IDBFactory, version?: number): Promise<IDBDatabase> {
  const r = factory.open(dbName(device), version);
  r.onupgradeneeded = () => {
    const db = r.result;
    const events = db.createObjectStore('events', { keyPath: 'id' });
    for (const name of ['v', 'kind', 'author']) events.createIndex(name, name);
    db.createObjectStore('parked', { keyPath: 'id' }).createIndex('author', 'author');
    db.createObjectStore('outbox', { keyPath: 'id' });
    db.createObjectStore('blobs', { keyPath: 'sha256' });
    db.createObjectStore('deleted', { keyPath: ['type', 'id'] });
    db.createObjectStore('drafts', { keyPath: 'id' });
    db.createObjectStore('meta');
  };
  return request(r);
}

async function seed(factory: IDBFactory, schema: string | null = '1', queue: unknown[] = [legacy()], blobs: unknown[] = [{ sha256: hash, bytes: Uint8Array.of(1, 2, 3), servers: { 'https://media': 'ok' } }]): Promise<void> {
  const db = await rawOpen(factory, 1);
  const tx = db.transaction([...db.objectStoreNames], 'readwrite');
  const done = committed(tx);
  for (const row of queue) tx.objectStore('outbox').put(row);
  for (const row of blobs) tx.objectStore('blobs').put(row);
  tx.objectStore('events').put({ id: 'unchanged', wire: 'exact signed text' });
  tx.objectStore('drafts').put({ id: 'draft', iv: Uint8Array.of(3), data: Uint8Array.of(4), updatedAt: 8 });
  tx.objectStore('meta').put('77', META.counter);
  if (schema !== null) tx.objectStore('meta').put(schema, META.schema);
  await done;
  db.close();
}

async function rawState(db: IDBDatabase): Promise<Record<string, unknown[]>> {
  const tx = db.transaction([...db.objectStoreNames], 'readonly');
  return Object.fromEntries(await Promise.all([...db.objectStoreNames].map(async (name) => [name, await request(tx.objectStore(name).getAll())])));
}

describe('IDB schema 1 to 2 outbox/metadata migration', () => {
  it('atomically preserves queue receipts/dependencies, backfills metadata and leaves all nonqueue bytes alone', async () => {
    const factory = new IDBFactory();
    await seed(factory);
    const old = await rawOpen(factory, 1);
    const before = await rawState(old); old.close();
    const store = await openIdbStore({ factory, devicePubkey: device });
    expect(await store.outbox()).toEqual([{ ...legacy(), id: outboxKeyOf(legacy()) }]);
    expect(await store.meta(META.schema)).toBe(String(SCHEMA_VERSION));
    expect(await store.blobMetadata([hash, 'missing', hash])).toEqual([{ sha256: hash, size: 3, servers: { 'https://media': 'ok' } }]);
    await store.close();
    const db = await rawOpen(factory);
    expect(db.version).toBe(SCHEMA_VERSION);
    const after = await rawState(db);
    for (const name of ['events', 'parked', 'blobs', 'deleted', 'drafts']) expect(after[name]).toEqual(before[name]);
    expect(after['blob-meta']).toEqual([{ sha256: hash, size: 3, servers: { 'https://media': 'ok' } }]);
    db.close();
    const reopened = await openIdbStore({ factory, devicePubkey: device });
    expect(await reopened.outbox()).toEqual([{ ...legacy(), id: outboxKeyOf(legacy()) }]);
    expect(await reopened.meta(META.counter)).toBe('77');
    await reopened.close();
    await expect(rawOpen(factory, 1)).rejects.toMatchObject({ name: 'VersionError' });
  });

  it('preserves raw v1 negative and fractional housekeeping clock values exactly', async () => {
    const factory = new IDBFactory();
    const row = legacy(); row.createdAt = -100.25; row.relays['wss://r']!.nextAt = -20.5;
    await seed(factory, '1', [row]);
    const store = await openIdbStore({ factory, devicePubkey: device });
    expect(await store.outbox()).toEqual([{ ...row, id: outboxKeyOf(row) }]);
    expect(await store.meta(META.schema)).toBe(String(SCHEMA_VERSION));
    await store.close();
  });

  it('handles no old schema marker and equal-ref opposite namespaces without losing either queue', async () => {
    const factory = new IDBFactory();
    const blob: OutboxRow = { ...legacy(), id: `blob:${hash}`, type: 'blob' }; delete blob.needs;
    await seed(factory, null, [legacy(), blob]);
    const store = await openIdbStore({ factory, devicePubkey: device });
    expect((await store.outbox()).map((row) => row.id)).toEqual([`blob:${hash}`, `event:${hash}`]);
    await store.close();
  });

  it.each([String(SCHEMA_VERSION + 1), 'bad'])('does not overwrite higher/corrupt logical schema %s or advance the physical version', async (schema) => {
    const factory = new IDBFactory();
    await seed(factory, schema);
    const old = await rawOpen(factory, 1); const before = await rawState(old); old.close();
    await expect(openIdbStore({ factory, devicePubkey: device })).rejects.toThrow(/schema/);
    const stillOld = await rawOpen(factory, 1);
    expect(stillOld.version).toBe(1);
    expect(await rawState(stillOld)).toEqual(before);
    stillOld.close();
  });

  it('aborts conflicting aliases intact and retries after repairing only the conflict', async () => {
    const factory = new IDBFactory();
    const alias = { ...legacy(), id: outboxKeyOf(legacy()), needs: [] };
    await seed(factory, '1', [legacy(), alias]);
    await expect(openIdbStore({ factory, devicePubkey: device })).rejects.toThrow(/conflicting outbox aliases/);
    const old = await rawOpen(factory, 1);
    expect([...old.objectStoreNames]).not.toContain('blob-meta');
    const tx = old.transaction('outbox', 'readwrite'); const done = committed(tx);
    expect(await request(tx.objectStore('outbox').getAll())).toEqual([legacy(), alias]);
    tx.objectStore('outbox').delete(alias.id);
    await done; old.close();
    const store = await openIdbStore({ factory, devicePubkey: device });
    expect(await store.outbox()).toEqual([{ ...legacy(), id: outboxKeyOf(legacy()) }]);
    await store.close();
  });

  it.each([undefined, { byteLength: 42 }])('rolls back queue/schema/derived-store writes for invalid later ciphertext %s', async (badBytes) => {
    const factory = new IDBFactory();
    await seed(factory, '1', [legacy()], [{ sha256: hash, bytes: Uint8Array.of(1), servers: {} }, { sha256: 'ff'.repeat(32), bytes: badBytes, servers: {} }]);
    const old = await rawOpen(factory, 1); const before = await rawState(old); old.close();
    await expect(openIdbStore({ factory, devicePubkey: device })).rejects.toThrow();
    const db = await rawOpen(factory, 1);
    expect(db.version).toBe(1);
    expect(await rawState(db)).toEqual(before);
    expect([...db.objectStoreNames]).not.toContain('blob-meta');
    db.close();
  });

  it('waits for the old connection to save a late draft and step aside before migration', async () => {
    const factory = new IDBFactory();
    await seed(factory);
    const old = await rawOpen(factory, 1);
    const order: string[] = [];
    old.onversionchange = () => void stepAside(old, async () => {
      order.push('notified');
      const tx = old.transaction('drafts', 'readwrite'); const done = committed(tx);
      tx.objectStore('drafts').put({ id: 'late', iv: Uint8Array.of(8), data: Uint8Array.of(9), updatedAt: 99 });
      await done;
      order.push('saved');
    });
    const store = await openIdbStore({ factory, devicePubkey: device }); order.push('opened-v2');
    expect(order).toEqual(['notified', 'saved', 'opened-v2']);
    expect((await store.drafts()).map((draft) => draft.id)).toEqual(['draft', 'late']);
    expect(() => old.transaction('outbox')).toThrow();
    await store.close();
  });
});
