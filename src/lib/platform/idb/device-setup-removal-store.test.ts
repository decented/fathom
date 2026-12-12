import { IDBDatabase, IDBFactory, IDBObjectStore, type IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from '../../core/bytes';
import { DEVICE_SETUP_INDEX_META_NAME } from '../../core/keys/meta-seal';
import { dbName, META } from '../../core/store/store';
import { createV1 } from './idb-store';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from './device-setup-removal-image';
import { DEVICE_SETUP_REMOVAL_STORE, removeDeviceSetupStore, type DeviceSetupRemovalShell, type DeviceSetupRemovalStoreStatus } from './device-setup-removal-store';

const device = 'ab'.repeat(32), person = 'cd'.repeat(32);
afterEach(() => { vi.restoreAllMocks(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function existing(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(dbName(device)); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function transaction(db: IDBDatabase, stores: string | string[], run: (tx: IDBTransaction) => void) {
  await new Promise<void>((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); run(tx); });
}
async function dump(factory: IDBFactory) {
  const db = await existing(factory);
  try { return await new Promise<{ version: number; rows: Record<string, unknown[]> }>((resolve, reject) => {
    const names = [...db.objectStoreNames], rows: Record<string, unknown[]> = {}, tx = db.transaction(names);
    tx.oncomplete = () => resolve({ version: db.version, rows }); tx.onabort = () => reject(tx.error);
    for (const name of names) { const cells: unknown[] = []; rows[name] = cells; const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { const cursor = request.result; if (cursor) { cells.push([cursor.key, cursor.value]); cursor.continue(); } }; }
  }); } finally { db.close(); }
}
async function fixture(version: 1 | 2 | 3 = 3, ordinary?: string) {
  const factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(dbName(device), version);
    request.onupgradeneeded = () => { const db = request.result, tx = request.transaction!; createV1(db);
      if (version >= 2) db.createObjectStore('blob-meta', { keyPath: 'sha256' });
      if (version >= 3) db.createObjectStore('fact-meta', { keyPath: ['source', 'id'] }).add({ source: 'state', id: 'revision', value: 42 });
      tx.objectStore('meta').add('m1:index', DEVICE_SETUP_INDEX_META_NAME); if (version >= 2) tx.objectStore('meta').add(String(version), META.schema);
      if (ordinary !== undefined) tx.objectStore('meta').add('m1:' + ordinary, META.records);
    }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  }); db.close();
  const image = await readDeviceSetupRemovalImage({ factory, device, check() {} }), imageSha256 = deviceSetupRemovalImageDigest(image, () => {});
  const shell: DeviceSetupRemovalShell = { purpose: 'fathom-device-setup-removal', version: 1, profile: '12'.repeat(16), reservation: '34'.repeat(16), person, device,
    bootstrapSha256: '56'.repeat(32), keyManifestSha256: '78'.repeat(32), receiptSha256: '9a'.repeat(32), imageSha256, nativeVersion: version };
  const known: DeviceSetupRemovalStoreStatus[] = [];
  const run = (check = () => {}, expected = shell) => removeDeviceSetupStore({ factory, shell: expected, check, known(status) { known.push(status); } });
  return { factory, image, shell, known, run };
}
for (const version of [1, 2, 3] as const) it('atomically replaces exact native' + version + ' with a permanent bound native4 shell', async () => {
  const h = await fixture(version); expect(await h.run()).toBe('removed'); expect(h.known).toEqual(['removed']);
  expect(await dump(h.factory)).toEqual({ version: 4, rows: { [DEVICE_SETUP_REMOVAL_STORE]: [['removed', h.shell]] } });
  await expect(readDeviceSetupRemovalImage({ factory: h.factory, device, check() {} })).rejects.toMatchObject({ reason: 'unsupported-schema' });
});
it('commits the shell strictly: an upgrade takes no durability option, so a strict write after it puts the shell on disk before the erase that relies on it (14 §4)', async () => {
  const h = await fixture(3), seen: unknown[] = [], original = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof original>) { if (args[1] === 'readwrite') seen.push(args[2]); return original.apply(this, args); });
  expect(await h.run()).toBe('removed'); expect(seen).toEqual([{ durability: 'strict' }]);
  expect(await dump(h.factory)).toEqual({ version: 4, rows: { [DEVICE_SETUP_REMOVAL_STORE]: [['removed', h.shell]] } });
});
it('hashes one owned lossless image with a fixed domain and surrogate-safe streaming JSON', async () => {
  const text = 'x'.repeat(1020) + '\ud83d\ude00' + '\ud800' + '\n\u0001"\\' + 'y'.repeat(2048), h = await fixture(3, text);
  expect(h.shell.imageSha256).toBe(toHex(sha256(utf8('fathom-device-setup-removal-image-v1\u0000' + JSON.stringify(h.image)))));
  expect(() => deviceSetupRemovalImageDigest(Object.freeze({ ...h.image }), () => {})).toThrow();
  const encode = vi.spyOn(TextEncoder.prototype, 'encode'), stringify = JSON.stringify; let aggregate = 0;
  vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown) => { if (value !== null && typeof value === 'object') aggregate++; return stringify(value); });
  expect(deviceSetupRemovalImageDigest(h.image, () => {})).toBe(h.shell.imageSha256);
  expect(aggregate).toBe(0);
  expect(encode.mock.calls.every(([value]) => typeof value === 'string' && value.length < 8192)).toBe(true);
});
it('does not consult inherited object toJSON hooks when hashing the captured image', async () => {
  const h = await fixture(), previous = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON'); let calls = 0, digest = '';
  try { Object.defineProperty(Object.prototype, 'toJSON', { configurable: true, value() { calls++; return 'hooked'; } }); digest = deviceSetupRemovalImageDigest(h.image, () => {}); }
  finally { if (previous) Object.defineProperty(Object.prototype, 'toJSON', previous); else Reflect.deleteProperty(Object.prototype, 'toJSON'); }
  expect(calls).toBe(0); expect(digest).toBe(h.shell.imageSha256);
});
it('retries only an exact physical shell and makes no native mutation', async () => {
  const h = await fixture(); await h.run(); h.known.length = 0;
  const drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore'), create = vi.spyOn(IDBDatabase.prototype, 'createObjectStore'), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  expect(await h.run()).toBe('already-removed'); expect(h.known).toEqual(['already-removed']); expect(drop).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
});
for (const field of ['profile', 'reservation', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'receiptSha256', 'imageSha256', 'nativeVersion'] as const) it('holds an existing shell with changed binding ' + field, async () => {
  const h = await fixture(); await h.run(); h.known.length = 0; const before = await dump(h.factory);
  const changed = { ...h.shell, [field]: field === 'nativeVersion' ? 2 : field === 'profile' || field === 'reservation' ? 'ef'.repeat(16) : 'ef'.repeat(32) } as DeviceSetupRemovalShell;
  // Device selects a namespace, so retain the physical namespace and alter its stored binding for this case.
  if (field === 'device') { const db = await existing(h.factory); try { await transaction(db, DEVICE_SETUP_REMOVAL_STORE, tx => tx.objectStore(DEVICE_SETUP_REMOVAL_STORE).put(changed, 'removed')); } finally { db.close(); }
    const altered = await dump(h.factory); await expect(h.run()).rejects.toBeDefined(); expect(await dump(h.factory)).toEqual(altered);
  } else { await expect(h.run(() => {}, changed)).rejects.toBeDefined(); expect(await dump(h.factory)).toEqual(before); }
  expect(h.known).toEqual([]);
});
it('refuses a changed full image before dropping any store', async () => {
  const h = await fixture(), db = await existing(h.factory); try { await transaction(db, 'meta', tx => tx.objectStore('meta').put('m1:changed', DEVICE_SETUP_INDEX_META_NAME)); } finally { db.close(); }
  const before = await dump(h.factory), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore');
  await expect(h.run()).rejects.toMatchObject({ reason: 'changed-image' }); expect(drop).not.toHaveBeenCalled(); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
it('uses the actual old native version before admitting any collection or destruction', async () => {
  const h = await fixture(2), before = await dump(h.factory), cursor = vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor'), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore');
  await expect(h.run(() => {}, { ...h.shell, nativeVersion: 3 })).rejects.toMatchObject({ reason: 'changed-image' }); expect(cursor).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled(); expect(await dump(h.factory)).toEqual(before);
});
it('compares late writes made by an existing connection while the upgrade is blocked', async () => {
  const h = await fixture(), blocker = await existing(h.factory), blocked = deferred(); blocker.onversionchange = () => {};
  const actual = h.factory.open.bind(h.factory); vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('blocked', () => blocked.resolve()); return request; });
  let settled = false; const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); let changed: unknown;
  try { await blocked.promise; await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false);
    await transaction(blocker, 'meta', tx => tx.objectStore('meta').put('m1:late-write', DEVICE_SETUP_INDEX_META_NAME)); changed = 'm1:late-write';
  } finally { blocker.close(); }
  await expect(running).rejects.toMatchObject({ reason: 'changed-image' }); expect(h.known).toEqual([]); const after = await dump(h.factory); expect(after.version).toBe(3); expect(after.rows.meta).toContainEqual([DEVICE_SETUP_INDEX_META_NAME, changed]);
});
it('retains blocked ownership after cancellation until the actual upgrade can abort', async () => {
  const h = await fixture(), before = await dump(h.factory), blocker = await existing(h.factory), blocked = deferred(); blocker.onversionchange = () => {};
  const actual = h.factory.open.bind(h.factory); vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('blocked', () => blocked.resolve()); return request; });
  let cancelled = false, settled = false; const running = h.run(() => { if (cancelled) throw false; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await blocked.promise; cancelled = true; await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); }
  finally { blocker.close(); }
  await expect(running).rejects.toBe(false); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
it('aborts missing native creation without retaining a database', async () => {
  const h = await fixture(), factory = new IDBFactory(), known = vi.fn();
  await expect(removeDeviceSetupStore({ factory, shell: h.shell, known, check() {} })).rejects.toMatchObject({ reason: 'absent' }); expect(known).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
});
it('credits actual upgrade durability before a cancellation observed at native open success', async () => {
  const h = await fixture(); let cancelled = false; const actual = h.factory.open.bind(h.factory);
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('success', () => { cancelled = true; }); return request; });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toEqual(['removed']); expect((await dump(h.factory)).version).toBe(4);
});
it('rejects cancellation queued by actual final close after retaining positive removal knowledge', async () => {
  const h = await fixture(); let cancelled = false; const actual = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); queueMicrotask(() => { cancelled = true; }); });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toEqual(['removed']); expect((await dump(h.factory)).version).toBe(4);
});
it('preserves the first falsy positive-credit callback failure through native close failure', async () => {
  const h = await fixture(), actual = IDBDatabase.prototype.close, known: DeviceSetupRemovalStoreStatus[] = [];
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); throw new Error('close failed'); });
  await expect(removeDeviceSetupStore({ factory: h.factory, shell: h.shell, check() {}, known(status) { known.push(status); throw 0; } })).rejects.toBe(0); expect(known).toEqual(['removed']);
});
it('checks the actual native drop getter before dispatch and rolls back the whole upgrade', async () => {
  const h = await fixture(), before = await dump(h.factory), descriptor = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, 'deleteObjectStore')!; let cancelled = false, calls = 0;
  try {
    Object.defineProperty(IDBDatabase.prototype, 'deleteObjectStore', { configurable: true, get() { cancelled = true; return function (this: IDBDatabase, name: string) { calls++; return descriptor.value.call(this, name); }; } });
    await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false);
  } finally { Object.defineProperty(IDBDatabase.prototype, 'deleteObjectStore', descriptor); }
  expect(calls).toBe(0); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
for (const operation of ['create', 'add'] as const) it('rolls back all dropped stores after a synchronous throw following native ' + operation, async () => {
  const h = await fixture(), before = await dump(h.factory), error = new Error('after actual ' + operation);
  if (operation === 'create') { const actual = IDBDatabase.prototype.createObjectStore; vi.spyOn(IDBDatabase.prototype, 'createObjectStore').mockImplementation(function (this: IDBDatabase, ...args) { const store = actual.call(this, ...args); if (args[0] === DEVICE_SETUP_REMOVAL_STORE) throw error; return store; }); }
  else { const actual = IDBObjectStore.prototype.add; vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { const request = actual.call(this, ...args); if (this.name === DEVICE_SETUP_REMOVAL_STORE) throw error; return request; }); }
  await expect(h.run()).rejects.toBe(error); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
it('explicitly aborts a prevented native request error and restores every old store and row', async () => {
  const h = await fixture(), before = await dump(h.factory), actual = IDBObjectStore.prototype.add; let prevented = false;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
    if (this.name === DEVICE_SETUP_REMOVAL_STORE) {
      actual.call(this, ...args); const duplicate = actual.call(this, ...args);
      duplicate.addEventListener('error', event => { prevented = true; event.preventDefault(); }); return duplicate;
    } return actual.call(this, ...args);
  });
  await expect(h.run()).rejects.toMatchObject({ name: 'ConstraintError' }); expect(prevented).toBe(true); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
for (const alteration of ['extra-row', 'unknown-field', 'unknown-purpose', 'wrong-version'] as const) it('holds native4 shell lookalike ' + alteration + ' untouched', async () => {
  const h = await fixture(); await h.run(); h.known.length = 0; const db = await existing(h.factory);
  try { await transaction(db, DEVICE_SETUP_REMOVAL_STORE, tx => {
    const store = tx.objectStore(DEVICE_SETUP_REMOVAL_STORE);
    if (alteration === 'extra-row') store.put(h.shell, 'foreign');
    else store.put(alteration === 'unknown-field' ? { ...h.shell, unknown: true } : alteration === 'unknown-purpose' ? { ...h.shell, purpose: 'foreign' } : { ...h.shell, version: 2 }, 'removed');
  }); } finally { db.close(); }
  const before = await dump(h.factory); await expect(h.run()).rejects.toBeDefined(); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
it('credits exact shell retry at the actual readonly terminal before late cancellation', async () => {
  const h = await fixture(); await h.run(); h.known.length = 0; let cancelled = false; const actual = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const tx = actual.call(this, ...args); if (args[0] === DEVICE_SETUP_REMOVAL_STORE && args[1] === 'readonly') tx.addEventListener('complete', () => { cancelled = true; }); return tx;
  });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toEqual(['already-removed']);
});
it('refuses invalid context descriptors before any native open or getter invocation', async () => {
  const h = await fixture(), opened = vi.spyOn(h.factory, 'open'), getter = vi.fn(() => h.shell.profile), raw = { ...h.shell };
  Object.defineProperty(raw, 'profile', { enumerable: true, get: getter }); await expect(h.run(() => {}, raw)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('bounds visible context names and never copies hidden input getters into the permanent shell', async () => {
  const h = await fixture(), getter = vi.fn(() => { throw new Error('hidden'); }), raw = { ...h.shell };
  Object.defineProperty(raw, 'hidden', { get: getter }); expect(await h.run(() => {}, raw)).toBe('removed'); expect(getter).not.toHaveBeenCalled(); expect(await dump(h.factory)).toEqual({ version: 4, rows: { [DEVICE_SETUP_REMOVAL_STORE]: [['removed', h.shell]] } });
});
it('charges inherited enumeration visits when a proxy changes its prototype during key capture', async () => {
  const h = await fixture(), opened = vi.spyOn(h.factory, 'open'), inherited: Record<string, unknown> = Object.create(null), raw = Object.assign(Object.create(null), h.shell);
  for (let index = 0; index < 8193; index++) inherited['foreign' + index] = true;
  const proxy = new Proxy(raw, { ownKeys(target) { Object.setPrototypeOf(target, inherited); return Reflect.ownKeys(target); } }); let checks = 0;
  await expect(h.run(() => { checks++; }, proxy)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened).not.toHaveBeenCalled(); expect(checks).toBeLessThan(80);
});
for (const field of ['profile', 'reservation', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'receiptSha256', 'imageSha256'] as const) it('refuses trailing line terminators in exact context ' + field + ' before native open', async () => {
  const h = await fixture(), opened = vi.spyOn(h.factory, 'open');
  for (const ending of ['\n', '\r', '\u2028', '\u2029']) await expect(h.run(() => {}, { ...h.shell, [field]: h.shell[field] + ending })).rejects.toMatchObject({ reason: 'invalid-context' });
  expect(opened).not.toHaveBeenCalled(); expect(h.known).toEqual([]);
});
for (const variant of ['extra-store', 'wrong-name', 'key-path', 'auto-increment', 'index', 'higher-version'] as const) it('preserves unsupported native shell schema ' + variant, async () => {
  const h = await fixture(), factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(dbName(device), variant === 'higher-version' ? 5 : 4);
    request.onupgradeneeded = () => {
      const db = request.result, store = db.createObjectStore(variant === 'wrong-name' ? 'foreign' : DEVICE_SETUP_REMOVAL_STORE,
        variant === 'key-path' ? { keyPath: 'id' } : variant === 'auto-increment' ? { autoIncrement: true } : undefined);
      if (variant === 'extra-store') db.createObjectStore('foreign');
      if (variant === 'index') store.createIndex('foreign', 'profile');
      if (variant === 'key-path') store.add({ ...h.shell, id: 'removed' }); else store.add(h.shell, 'removed');
    }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  }); db.close();
  const before = await dump(factory), known = vi.fn(), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore');
  await expect(removeDeviceSetupStore({ factory, shell: h.shell, known, check() {} })).rejects.toBeDefined(); expect(known).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled(); expect(await dump(factory)).toEqual(before);
});
it('owns every receipt binding before a blocked native open and ignores later caller mutation', async () => {
  const h = await fixture(), blocker = await existing(h.factory), blocked = deferred(), expected = { ...h.shell }; blocker.onversionchange = () => {};
  const actual = h.factory.open.bind(h.factory); vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('blocked', () => blocked.resolve()); return request; });
  const running = h.run(() => {}, expected); void running.catch(() => {});
  try { await blocked.promise; expected.receiptSha256 = 'ef'.repeat(32); expected.imageSha256 = 'ef'.repeat(32); }
  finally { blocker.close(); }
  expect(await running).toBe('removed'); expect(await dump(h.factory)).toEqual({ version: 4, rows: { [DEVICE_SETUP_REMOVAL_STORE]: [['removed', h.shell]] } });
});

it('never lets a caller authorize foreign Store changes by mutating a blocked admitted digest', async () => {
  const h = await fixture(), foreign = await fixture(3, 'foreign'), blocker = await existing(h.factory), blocked = deferred(), expected = { ...h.shell }; blocker.onversionchange = () => {};
  const actual = h.factory.open.bind(h.factory); vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('blocked', () => blocked.resolve()); return request; });
  const running = h.run(() => {}, expected); void running.catch(() => {});
  try { await blocked.promise; await transaction(blocker, 'meta', tx => tx.objectStore('meta').put('m1:foreign', META.records)); expected.imageSha256 = foreign.shell.imageSha256; }
  finally { blocker.close(); }
  await expect(running).rejects.toMatchObject({ reason: 'changed-image' }); expect(h.known).toEqual([]); const after = await dump(h.factory); expect(after.version).toBe(3); expect(after.rows.meta).toContainEqual([META.records, 'm1:foreign']);
});
it('streams large admitted metadata without aggregate JSON or large UTF8 allocation', async () => {
  const h = await fixture(3, 'x'.repeat(70000)), actual = JSON.stringify, encode = vi.spyOn(TextEncoder.prototype, 'encode'); let aggregate = 0;
  vi.spyOn(JSON, 'stringify').mockImplementation((value: unknown) => { if (value !== null && typeof value === 'object') aggregate++; return actual(value); });
  expect(deviceSetupRemovalImageDigest(h.image, () => {})).toBe(h.shell.imageSha256); expect(aggregate).toBe(0); expect(encode.mock.calls.every(([value]) => typeof value === 'string' && value.length < 8192)).toBe(true);
});
