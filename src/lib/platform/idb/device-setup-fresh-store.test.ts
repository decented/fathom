import { IDBFactory, IDBDatabase, IDBObjectStore } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { dbName, SCHEMA_VERSION } from '../../core/store/store';
import { claimDeviceSetupStore, probeDeviceSetupStore } from './device-setup-fresh-store';
import { openIdbStore } from './idb-store';

const DEVICE = 'ab'.repeat(32), ALIAS = DEVICE.slice(0, 16) + 'cd'.repeat(24);
async function existing(factory: IDBFactory, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(dbName(DEVICE), version);
    open.onupgradeneeded = () => { open.result.createObjectStore('sentinel').put('untouched', 'value'); };
    open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  });
}
async function sentinel(db: IDBDatabase): Promise<unknown> {
  return new Promise((resolve, reject) => { const get = db.transaction('sentinel', 'readonly').objectStore('sentinel').get('value'); get.onsuccess = () => resolve(get.result); get.onerror = () => reject(get.error); });
}

it('aborts an absent probe without leaving any database, then atomically claims canonical v1 for owned ordinary migration', async () => {
  const factory = new IDBFactory(), open = vi.spyOn(factory, 'open');
  expect(await probeDeviceSetupStore(factory, DEVICE)).toBe('absent'); expect(await factory.databases()).toEqual([]);
  const claim = await claimDeviceSetupStore(factory, DEVICE);
  expect(claim.version).toBe(1); expect([...claim.objectStoreNames]).toEqual(['blobs', 'deleted', 'drafts', 'events', 'meta', 'outbox', 'parked']);
  expect(open.mock.calls.every(args => args.length === 1)).toBe(true); claim.close();
  const store = await openIdbStore({ factory, devicePubkey: DEVICE });
  expect(await store.meta('schema')).toBe(String(SCHEMA_VERSION)); await store.commit({ meta: { 'owned-test': 'yes' } });
  expect(await store.meta('owned-test')).toBe('yes'); await store.close();
});

for (const version of [1, SCHEMA_VERSION, SCHEMA_VERSION + 10]) it(`refuses an existing native v${version} without schema/data mutation or a versionchange notification`, async () => {
  const factory = new IDBFactory(), db = await existing(factory, version), changed = vi.fn(); db.onversionchange = changed;
  try {
    expect(await probeDeviceSetupStore(factory, ALIAS)).toBe('present');
    await expect(claimDeviceSetupStore(factory, ALIAS)).rejects.toMatchObject({ name: 'DeviceSetupStoreCollision' });
    expect(db.version).toBe(version); expect([...db.objectStoreNames]).toEqual(['sentinel']); expect(await sentinel(db)).toBe('untouched'); expect(changed).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('closes the race after an absent probe by refusing a later different full device key with the same database prefix', async () => {
  const factory = new IDBFactory(); expect(await probeDeviceSetupStore(factory, DEVICE)).toBe('absent');
  const other = await claimDeviceSetupStore(factory, ALIAS);
  try { await expect(claimDeviceSetupStore(factory, DEVICE)).rejects.toMatchObject({ name: 'DeviceSetupStoreCollision' }); expect(other.version).toBe(1); }
  finally { other.close(); }
});

it('serializes concurrent fresh claims so exactly one actual native handle is owned', async () => {
  const factory = new IDBFactory(), results = await Promise.allSettled([claimDeviceSetupStore(factory, DEVICE), claimDeviceSetupStore(factory, ALIAS)]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1); expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  for (const result of results) if (result.status === 'fulfilled') result.value.close();
});

it('rolls back an actual failed native schema claim and permits a later fresh retry', async () => {
  const factory = new IDBFactory(), original = IDBDatabase.prototype.createObjectStore;
  const fault = vi.spyOn(IDBDatabase.prototype, 'createObjectStore').mockImplementation(function(this: IDBDatabase, name, options) {
    if (name === 'parked') throw new Error('actual claim upgrade failure'); return original.call(this, name, options);
  });
  try { await expect(claimDeviceSetupStore(factory, DEVICE)).rejects.toThrow('actual claim upgrade failure'); }
  finally { fault.mockRestore(); }
  expect(await factory.databases()).toEqual([]); const retry = await claimDeviceSetupStore(factory, DEVICE); retry.close();
});


const INDEX = 'device-setup:index:v1', JOURNAL = 'device-setup:i1:' + 'aa'.repeat(32);
async function rawMeta(db: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => { const get = db.transaction('meta').objectStore('meta').get(key); get.onsuccess = () => resolve(get.result); get.onerror = () => reject(get.error); });
}
it('seeds only opaque setup metadata atomically with fresh schema creation, retaining it through owned migration', async () => {
  const factory = new IDBFactory(), seed = { [INDEX]: 'm1:opaque-index', [JOURNAL]: 'm1:opaque-journal' };
  const claim = await claimDeviceSetupStore(factory, DEVICE, seed);
  expect(await rawMeta(claim, INDEX)).toBe(seed[INDEX]); expect(await rawMeta(claim, JOURNAL)).toBe(seed[JOURNAL]); claim.close();
  const store = await openIdbStore({ factory, devicePubkey: DEVICE });
  expect(await store.meta(INDEX)).toBe(seed[INDEX]); expect(await store.meta(JOURNAL)).toBe(seed[JOURNAL]); expect(await store.meta('anchor')).toBeNull();
  expect(await store.events()).toEqual([]); expect(await store.outbox()).toEqual([]); await store.close();
});
it('rolls back schema and already dispatched seed writes together on a native seed failure', async () => {
  const factory = new IDBFactory(), original = IDBObjectStore.prototype.add;
  const spy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function(this: IDBObjectStore, value, key) {
    const result = original.call(this, value, key); if (key === JOURNAL) throw new Error('actual seed failure after dispatch'); return result;
  });
  try { await expect(claimDeviceSetupStore(factory, DEVICE, { [INDEX]: 'm1:index', [JOURNAL]: 'm1:journal' })).rejects.toThrow('actual seed failure'); }
  finally { spy.mockRestore(); }
  expect(await factory.databases()).toEqual([]); const retry = await claimDeviceSetupStore(factory, DEVICE, { [INDEX]: 'm1:retry' });
  expect(await rawMeta(retry, INDEX)).toBe('m1:retry'); retry.close();
});
it('never seeds or upgrades a collided namespace, including a different full key with the same prefix', async () => {
  const factory = new IDBFactory(), db = await existing(factory, 1), changed = vi.fn(); db.onversionchange = changed;
  try {
    await expect(claimDeviceSetupStore(factory, ALIAS, { [INDEX]: 'm1:do-not-write' })).rejects.toMatchObject({ name: 'DeviceSetupStoreCollision' });
    expect(await sentinel(db)).toBe('untouched'); expect([...db.objectStoreNames]).toEqual(['sentinel']); expect(changed).not.toHaveBeenCalled();
  } finally { db.close(); }
});
it('owns the seed before native open callbacks can mutate caller data and rejects accessors before native effects', async () => {
  const factory = new IDBFactory(), seed = { [INDEX]: 'm1:owned' }, original = factory.open.bind(factory);
  const open = vi.spyOn(factory, 'open').mockImplementation((...args) => { seed[INDEX] = 'm1:changed'; return original(...args); });
  const claim = await claimDeviceSetupStore(factory, DEVICE, seed); expect(await rawMeta(claim, INDEX)).toBe('m1:owned'); claim.close();
  const getter = vi.fn(() => 'm1:accessor'), accessor = {}; Object.defineProperty(accessor, INDEX, { enumerable: true, get: getter }); open.mockClear();
  expect(() => claimDeviceSetupStore(factory, 'cd'.repeat(32), accessor)).toThrow(); expect(open).not.toHaveBeenCalled(); expect(getter).not.toHaveBeenCalled();
});
it('refuses ordinary/unsealed/unsupported/deleting/incomplete or excessive seed images before native opening', () => {
  const factory = new IDBFactory(), open = vi.spyOn(factory, 'open');
  const excessive = Object.fromEntries(Array.from({ length: 32 }, (_, index) => ['device-setup:i1:' + index.toString(16).padStart(64, '0'), 'm1:value']));
  for (const seed of [
    {}, { [INDEX]: 'plaintext' }, { [INDEX]: 'm1:index', anchor: 'm1:forbidden' }, { [INDEX]: 'm1:index', schema: '3' },
    { [INDEX]: 'm1:index', ['device-setup:i2:' + 'aa'.repeat(32)]: 'm1:unknown' }, { [INDEX]: 'm1:index', [JOURNAL]: null },
    { [INDEX]: 'm1:index', ...excessive }, { [INDEX]: 'm1:' + 'x'.repeat(87424) },
  ]) expect(() => claimDeviceSetupStore(factory, DEVICE, seed as Record<string, string>)).toThrow();
  expect(open).not.toHaveBeenCalled();
});
