import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { probeDeviceSetupKeyNamespace } from './device-setup-key-namespace';
import { GRACE_STORE, KEYS_DB, openKeysDb, VALUES_STORE } from './keystore-storage';

const PROFILE = 'ab'.repeat(16), OTHER = 'cd'.repeat(16), namespace = 'fathom-' + PROFILE;
function strings() {
  const names: string[] = [];
  return { names, get length() { return names.length; }, key: (index: number) => names[index] ?? null };
}
async function seed(factory: IDBFactory, store: string, key: string, value: unknown): Promise<void> {
  const db = await openKeysDb(factory);
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value, key); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); }
  finally { db.close(); }
}
async function keys(factory: IDBFactory, store: string): Promise<IDBValidKey[]> {
  const db = await openKeysDb(factory);
  try { return await new Promise((resolve, reject) => { const get = db.transaction(store, 'readonly').objectStore(store).getAllKeys(); get.onsuccess = () => resolve(get.result); get.onerror = () => reject(get.error); }); }
  finally { db.close(); }
}

it('reports absent without creating even the shared key database or changing string names', async () => {
  const factory = new IDBFactory(), names = strings();
  expect(await probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).toBe('absent');
  expect(await factory.databases()).toEqual([]); expect(names.names).toEqual([]);
});

for (const name of ['method', 'unknown-orphan-slot', 'pin.encryptedKey']) it(`holds a raw ${name} footprint without any database/provider repair`, async () => {
  const factory = new IDBFactory(), names = strings(); names.names.push(namespace + '.' + name); const open = vi.spyOn(factory, 'open');
  expect(await probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).toBe('present');
  expect(names.names).toEqual([namespace + '.' + name]); expect(open).not.toHaveBeenCalled();
});

for (const value of [undefined, null, {}, { wrapped: 'malformed' }]) it(`holds raw grace presence (${String(value)}) without decrypting or clearing it`, async () => {
  const factory = new IDBFactory(), names = strings(); await seed(factory, GRACE_STORE, namespace, value);
  expect(await probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).toBe('present');
  expect(await keys(factory, GRACE_STORE)).toEqual([namespace]);
});

it('holds malformed/orphan sealed values by namespace key and preserves unrelated footprints', async () => {
  const factory = new IDBFactory(), names = strings(); await seed(factory, VALUES_STORE, PROFILE + '/root:orphan', Uint8Array.of(9));
  await seed(factory, VALUES_STORE, OTHER + '/device', Uint8Array.of(1));
  expect(await probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).toBe('present');
  expect(await keys(factory, VALUES_STORE)).toEqual([PROFILE + '/root:orphan', OTHER + '/device']);
  expect(await probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: 'ef'.repeat(16), strings: names })).toBe('absent');
});

it('rechecks string footprint after the actual native open provider callback', async () => {
  const factory = new IDBFactory(), names = strings(), native = factory.open.bind(factory); await seed(factory, VALUES_STORE, OTHER + '/device', Uint8Array.of(1));
  vi.spyOn(factory, 'open').mockImplementation((...args) => { const open = native(...args); open.addEventListener('success', () => names.names.push(namespace + '.late-orphan')); return open; });
  expect(await probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).toBe('present');
});

it('refuses unsupported backend schema without upgrade/versionchange or absence authority', async () => {
  const factory = new IDBFactory(), names = strings();
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = factory.open(KEYS_DB, 9); open.onupgradeneeded = () => open.result.createObjectStore('sentinel'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
  const changed = vi.fn(); db.onversionchange = changed;
  try { await expect(probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).rejects.toMatchObject({ name: 'DeviceSetupNamespaceUnreadable' }); expect(changed).not.toHaveBeenCalled(); expect(db.version).toBe(9); }
  finally { db.close(); }
});

it('refuses unstable or oversized name scans and bad profile IDs without namespace mutation', async () => {
  const factory = new IDBFactory();
  await expect(probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: { length: 8193, key: () => 'unrelated' } })).rejects.toMatchObject({ name: 'DeviceSetupNamespaceUnreadable' });
  await expect(probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: { length: 1, key: () => null } })).rejects.toMatchObject({ name: 'DeviceSetupNamespaceUnreadable' });
  await expect(probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: '../bad', strings: strings() })).rejects.toThrow(TypeError);
  expect(await factory.databases()).toEqual([]);
});

for (const variant of ['key-path', 'auto-increment', 'index', 'extra-store'] as const) it(`refuses a v1 lookalike with ${variant} without mutation or upgrade`, async () => {
  const factory = new IDBFactory(), names = strings();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open(KEYS_DB, 1);
    open.onupgradeneeded = () => {
      const values = open.result.createObjectStore(VALUES_STORE, variant === 'key-path' ? { keyPath: 'id' } : variant === 'auto-increment' ? { autoIncrement: true } : undefined);
      open.result.createObjectStore(GRACE_STORE);
      if (variant === 'index') values.createIndex('unknown', 'id');
      if (variant === 'extra-store') open.result.createObjectStore('unknown');
    };
    open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  });
  const stores = [...db.objectStoreNames], changed = vi.fn(); db.onversionchange = changed;
  try {
    await expect(probeDeviceSetupKeyNamespace({ factory, keyRange: IDBKeyRange, profile: PROFILE, strings: names })).rejects.toMatchObject({ name: 'DeviceSetupNamespaceUnreadable' });
    expect(db.version).toBe(1); expect([...db.objectStoreNames]).toEqual(stores); expect(changed).not.toHaveBeenCalled();
  } finally { db.close(); }
});
