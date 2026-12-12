import { IDBDatabase, IDBFactory, IDBObjectStore, type IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from '../../core/bytes';
import { dbName } from '../../core/store/store';
import { readDeviceSetupRemovalImage } from './device-setup-removal-image';
import { claimAbsentDeviceSetupStore, deviceSetupAbsentStoreCommitment, DEVICE_SETUP_REMOVAL_STORE, removeDeviceSetupStore,
  type DeviceSetupAbsentRemovalShell, type DeviceSetupRemovalShell, type DeviceSetupRemovalStoreStatus } from './device-setup-removal-store';

const device = 'ab'.repeat(32), person = 'cd'.repeat(32);
afterEach(() => { vi.restoreAllMocks(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
function fixture() {
  const factory = new IDBFactory(), known: DeviceSetupRemovalStoreStatus[] = [];
  const shell: DeviceSetupAbsentRemovalShell = { purpose: 'fathom-device-setup-removal-absent', version: 1, profile: '12'.repeat(16), reservation: '34'.repeat(16), person, device,
    bootstrapSha256: '56'.repeat(32), keyManifestSha256: '78'.repeat(32), receiptSha256: '9a'.repeat(32), imageSha256: deviceSetupAbsentStoreCommitment(device), nativeVersion: 0 };
  const run = (check = () => {}, expected = shell) => claimAbsentDeviceSetupStore({ factory, shell: expected, check, known(status) { known.push(status); } });
  return { factory, known, shell, run };
}
async function open(factory: IDBFactory, version?: number, upgrade?: (db: IDBDatabase, tx: IDBTransaction) => void) {
  return await new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(dbName(device), version);
    request.onupgradeneeded = () => upgrade?.(request.result, request.transaction!); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
}
async function write(db: IDBDatabase, run: (store: IDBObjectStore) => void, name = DEVICE_SETUP_REMOVAL_STORE) {
  await new Promise<void>((resolve, reject) => { const tx = db.transaction(name, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); run(tx.objectStore(name)); });
}
async function dump(factory: IDBFactory) {
  const db = await open(factory);
  try { return await new Promise<{ version: number; rows: Record<string, unknown[]> }>((resolve, reject) => {
    const names = [...db.objectStoreNames], rows: Record<string, unknown[]> = {}, tx = db.transaction(names);
    tx.oncomplete = () => resolve({ version: db.version, rows }); tx.onabort = () => reject(tx.error);
    for (const name of names) { const cells: unknown[] = []; rows[name] = cells; const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { const cursor = request.result; if (cursor) { cells.push([cursor.key, cursor.value]); cursor.continue(); } }; }
  }); } finally { db.close(); }
}
it('claims actual absent oldVersion0 as a distinct permanent native4 singleton without ordinary metadata', async () => {
  const h = fixture(), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore'), erased = vi.spyOn(h.factory, 'deleteDatabase');
  expect(await h.run()).toBe('removed'); expect(h.known).toEqual(['removed']); expect(drop).not.toHaveBeenCalled(); expect(erased).not.toHaveBeenCalled();
  expect(await dump(h.factory)).toEqual({ version: 4, rows: { [DEVICE_SETUP_REMOVAL_STORE]: [['removed', h.shell]] } });
  await expect(readDeviceSetupRemovalImage({ factory: h.factory, device, check() {} })).rejects.toMatchObject({ reason: 'unsupported-schema' });
  const ordinary = h.factory.open(dbName(device), 3); await expect(new Promise((resolve, reject) => { ordinary.onsuccess = resolve; ordinary.onerror = () => reject(ordinary.error); })).rejects.toMatchObject({ name: 'VersionError' });
});
it('uses an exact device-bound domain-separated absent commitment', () => {
  expect(deviceSetupAbsentStoreCommitment(device)).toBe(toHex(sha256(utf8('fathom-device-setup-removal-absent-v1\u0000' + device))));
  expect(deviceSetupAbsentStoreCommitment(person)).not.toBe(deviceSetupAbsentStoreCommitment(device));
  for (const value of ['', device + '\n', device.toUpperCase(), 0, null]) expect(() => deviceSetupAbsentStoreCommitment(value as string)).toThrow();
});
it('does not use an earlier database listing as absence authority', async () => {
  const h = fixture(), list = vi.spyOn(h.factory, 'databases').mockRejectedValue(new Error('no probe'));
  expect(await h.run()).toBe('removed'); expect(list).not.toHaveBeenCalled();
});
it('retries exact own4 with zero native writes', async () => {
  const h = fixture(); await h.run(); h.known.length = 0;
  const drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore'), create = vi.spyOn(IDBDatabase.prototype, 'createObjectStore'), add = vi.spyOn(IDBObjectStore.prototype, 'add'), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  expect(await h.run()).toBe('already-removed'); expect(h.known).toEqual(['already-removed']);
  expect(drop).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
});
for (const version of [1, 2, 3] as const) it('preserves every existing native' + version + ' without collecting or dropping its image', async () => {
  const h = fixture(), db = await open(h.factory, version, db => { db.createObjectStore('foreign').add({ secret: 'untouched' }, 'entry'); }); db.close();
  const before = await dump(h.factory), cursor = vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor'), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore'), create = vi.spyOn(IDBDatabase.prototype, 'createObjectStore');
  await expect(h.run()).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(h.known).toEqual([]); expect(cursor).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(await dump(h.factory)).toEqual(before);
});
it('keeps the existing-only API closed to absent origin and does not create a database', async () => {
  const h = fixture(); await expect(removeDeviceSetupStore({ factory: h.factory, shell: h.shell as unknown as DeviceSetupRemovalShell, check() {}, known() {} })).rejects.toMatchObject({ reason: 'invalid-context' });
  const existing = { ...h.shell, purpose: 'fathom-device-setup-removal', nativeVersion: 1 } as DeviceSetupRemovalShell;
  await expect(removeDeviceSetupStore({ factory: h.factory, shell: existing, check() {}, known() {} })).rejects.toMatchObject({ reason: 'absent' }); expect(await h.factory.databases()).toEqual([]);
});
it('refuses an existing-origin shell through the absent-only API before native open', async () => {
  const h = fixture(), opened = vi.spyOn(h.factory, 'open');
  await expect(h.run(() => {}, { ...h.shell, purpose: 'fathom-device-setup-removal', nativeVersion: 1 } as unknown as DeviceSetupAbsentRemovalShell)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened).not.toHaveBeenCalled();
});
for (const alteration of ['existing-origin', 'extra-row', 'unknown-field', 'wrong-key', 'extra-store', 'index', 'key-path', 'auto-increment', 'higher-version'] as const) it('preserves foreign or malformed native4: ' + alteration, async () => {
  const h = fixture(), db = await open(h.factory, alteration === 'higher-version' ? 5 : 4, db => {
    const options = alteration === 'key-path' ? { keyPath: 'id' } : alteration === 'auto-increment' ? { autoIncrement: true } : undefined;
    const store = db.createObjectStore(DEVICE_SETUP_REMOVAL_STORE, options);
    const value = alteration === 'existing-origin' ? { ...h.shell, purpose: 'fathom-device-setup-removal', nativeVersion: 1 } : alteration === 'unknown-field' ? { ...h.shell, foreign: true } : h.shell;
    if (alteration === 'key-path') store.add({ ...value, id: 'removed' }); else store.add(value, alteration === 'wrong-key' ? 'foreign' : 'removed');
    if (alteration === 'extra-row') store.add(h.shell, 'foreign'); if (alteration === 'extra-store') db.createObjectStore('foreign'); if (alteration === 'index') store.createIndex('foreign', 'profile');
  }); db.close(); const before = await dump(h.factory), drop = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore');
  await expect(h.run()).rejects.toBeDefined(); expect(h.known).toEqual([]); expect(drop).not.toHaveBeenCalled(); expect(await dump(h.factory)).toEqual(before);
});
for (const field of ['profile', 'reservation', 'person', 'device', 'bootstrapSha256', 'keyManifestSha256', 'receiptSha256', 'imageSha256'] as const) it('requires exact own4 retry binding ' + field, async () => {
  const h = fixture(); await h.run(); h.known.length = 0; const db = await open(h.factory);
  try { await write(db, store => store.put({ ...h.shell, [field]: field === 'profile' || field === 'reservation' ? 'ef'.repeat(16) : 'ef'.repeat(32) }, 'removed')); } finally { db.close(); }
  const before = await dump(h.factory); await expect(h.run()).rejects.toBeDefined(); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
it('rejects a false absent commitment before any native open', async () => {
  const h = fixture(), opened = vi.spyOn(h.factory, 'open');
  await expect(h.run(() => {}, { ...h.shell, imageSha256: 'ef'.repeat(32) })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened).not.toHaveBeenCalled();
});
it('captures context before native dispatch and ignores subsequent caller mutation', async () => {
  const h = fixture(), supplied = { ...h.shell }, actual = h.factory.open.bind(h.factory);
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { supplied.receiptSha256 = 'ef'.repeat(32); supplied.profile = 'ef'.repeat(16); return actual(...args); });
  expect(await h.run(() => {}, supplied)).toBe('removed'); expect(await dump(h.factory)).toEqual({ version: 4, rows: { [DEVICE_SETUP_REMOVAL_STORE]: [['removed', h.shell]] } });
});
it('does not invoke context getters or open native storage', async () => {
  const h = fixture(), supplied = { ...h.shell }, getter = vi.fn(() => h.shell.profile), opened = vi.spyOn(h.factory, 'open'); Object.defineProperty(supplied, 'profile', { enumerable: true, get: getter });
  await expect(h.run(() => {}, supplied)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('refuses an old0 upgrade contaminated by an earlier native listener and rolls it back', async () => {
  const h = fixture(), actual = h.factory.open.bind(h.factory);
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('upgradeneeded', () => { request.result.createObjectStore('foreign').add('untouched', 'entry'); }); return request; });
  await expect(h.run()).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(h.known).toEqual([]); expect(await h.factory.databases()).toEqual([]);
});
it('retains blocked existing storage until actual upgrade refusal after cancellation', async () => {
  const h = fixture(), blocker = await open(h.factory, 1, db => { db.createObjectStore('foreign').add('keep', 'entry'); }), blocked = deferred(); blocker.onversionchange = () => {};
  const actual = h.factory.open.bind(h.factory); vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('blocked', () => blocked.resolve()); return request; });
  let cancelled = false, settled = false; const running = h.run(() => { if (cancelled) throw false; }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await blocked.promise; cancelled = true; await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); } finally { blocker.close(); }
  await expect(running).rejects.toBe(false); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual({ version: 1, rows: { foreign: [['entry', 'keep']] } });
});
it('refuses actual existing version after a competing opener wins an earlier absence observation', async () => {
  const h = fixture(); expect(await h.factory.databases()).toEqual([]); const db = await open(h.factory, 2, db => { db.createObjectStore('foreign').add('late', 'entry'); }); db.close();
  await expect(h.run()).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual({ version: 2, rows: { foreign: [['entry', 'late']] } });
});
it('reports actual successful absent claim before a late falsy guard', async () => {
  const h = fixture(), actual = h.factory.open.bind(h.factory); let cancelled = false;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('success', () => { cancelled = true; }); return request; });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toEqual(['removed']); expect((await dump(h.factory)).version).toBe(4);
});
it('reports exact retry at actual readonly complete before a late falsy guard', async () => {
  const h = fixture(); await h.run(); h.known.length = 0; const actual = IDBDatabase.prototype.transaction; let cancelled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) { const tx = actual.call(this, ...args); if (args[0] === DEVICE_SETUP_REMOVAL_STORE && args[1] === 'readonly') tx.addEventListener('complete', () => { cancelled = true; }); return tx; });
  await expect(h.run(() => { if (cancelled) throw 0; })).rejects.toBe(0); expect(h.known).toEqual(['already-removed']);
});
it('rejects cancellation queued by final native close with actual positive knowledge retained', async () => {
  const h = fixture(), actual = IDBDatabase.prototype.close; let cancelled = false;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); queueMicrotask(() => { cancelled = true; }); });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toEqual(['removed']);
});
it('preserves the first falsy known failure through actual close failure', async () => {
  const h = fixture(), actual = IDBDatabase.prototype.close, known = vi.fn(() => { throw 0; });
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { actual.call(this); throw new Error('close'); });
  await expect(claimAbsentDeviceSetupStore({ factory: h.factory, shell: h.shell, check() {}, known })).rejects.toBe(0); expect(known).toHaveBeenCalledWith('removed');
});
it('checks cancellation at actual missing upgrade and awaits abort with no retained database', async () => {
  const h = fixture(), actual = h.factory.open.bind(h.factory); let cancelled = false;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = actual(...args); request.addEventListener('upgradeneeded', () => { cancelled = true; }); return request; });
  await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); expect(h.known).toEqual([]); expect(await h.factory.databases()).toEqual([]);
});
for (const operation of ['create', 'add'] as const) it('checks native ' + operation + ' getter before dispatch and aborts absent claim', async () => {
  const h = fixture(), prototype = operation === 'create' ? IDBDatabase.prototype : IDBObjectStore.prototype, name = operation === 'create' ? 'createObjectStore' : 'add', descriptor = Object.getOwnPropertyDescriptor(prototype, name)!; let cancelled = false, calls = 0;
  try { Object.defineProperty(prototype, name, { configurable: true, get() { cancelled = true; return function (this: unknown, ...args: unknown[]) { calls++; return descriptor.value.apply(this, args); }; } }); await expect(h.run(() => { if (cancelled) throw false; })).rejects.toBe(false); }
  finally { Object.defineProperty(prototype, name, descriptor); }
  expect(calls).toBe(0); expect(h.known).toEqual([]); expect(await h.factory.databases()).toEqual([]);
});
for (const operation of ['create', 'add'] as const) it('rolls back actual absent ' + operation + ' when its native call throws afterwards', async () => {
  const h = fixture(), error = new Error('after ' + operation);
  if (operation === 'create') { const actual = IDBDatabase.prototype.createObjectStore; vi.spyOn(IDBDatabase.prototype, 'createObjectStore').mockImplementation(function (this: IDBDatabase, ...args) { actual.call(this, ...args); throw error; }); }
  else { const actual = IDBObjectStore.prototype.add; vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { actual.call(this, ...args); throw error; }); }
  await expect(h.run()).rejects.toBe(error); expect(h.known).toEqual([]); expect(await h.factory.databases()).toEqual([]);
});
it('explicitly aborts a prevented native add error with no durable claim credit', async () => {
  const h = fixture(), actual = IDBObjectStore.prototype.add; let prevented = false;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { actual.call(this, ...args); const duplicate = actual.call(this, ...args); duplicate.addEventListener('error', event => { event.preventDefault(); prevented = true; }); return duplicate; });
  await expect(h.run()).rejects.toMatchObject({ name: 'ConstraintError' }); expect(prevented).toBe(true); expect(h.known).toEqual([]); expect(await h.factory.databases()).toEqual([]);
});
for (const version of [1, 2, 3] as const) it('refuses even an empty existing native' + version + ' namespace without creating a shell', async () => {
  const h = fixture(), db = await open(h.factory, version); db.close();
  await expect(h.run()).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(h.known).toEqual([]);
  const after = await open(h.factory); try { expect(after.version).toBe(version); expect([...after.objectStoreNames]).toEqual([]); } finally { after.close(); }
});
it('requires the distinct absent purpose even with otherwise valid absent context', async () => {
  const h = fixture(), opened = vi.spyOn(h.factory, 'open');
  await expect(h.run(() => {}, { ...h.shell, purpose: 'fathom-device-setup-removal' } as unknown as DeviceSetupAbsentRemovalShell)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened).not.toHaveBeenCalled();
});
it('requires nativeVersion0 in the absent context before open', async () => {
  const h = fixture(), opened = vi.spyOn(h.factory, 'open');
  await expect(h.run(() => {}, { ...h.shell, nativeVersion: 1 } as unknown as DeviceSetupAbsentRemovalShell)).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened).not.toHaveBeenCalled();
});
it('does not admit an absent shell retry through the existing-only removal API', async () => {
  const h = fixture(); await h.run(); h.known.length = 0; const before = await dump(h.factory), known = vi.fn();
  await expect(removeDeviceSetupStore({ factory: h.factory, shell: { ...h.shell, purpose: 'fathom-device-setup-removal', nativeVersion: 1 } as DeviceSetupRemovalShell, check() {}, known })).rejects.toBeDefined();
  expect(known).not.toHaveBeenCalled(); expect(await dump(h.factory)).toEqual(before);
});
it('rejects negative zero as an absent native version before opening storage', async () => {
  const h = fixture(), opened = vi.spyOn(h.factory, 'open');
  await expect(h.run(() => {}, { ...h.shell, nativeVersion: -0 })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(opened).not.toHaveBeenCalled();
});
it('holds a stored negative zero absent version lookalike untouched on retry', async () => {
  const h = fixture(); await h.run(); h.known.length = 0; const db = await open(h.factory);
  try { await write(db, store => store.put({ ...h.shell, nativeVersion: -0 }, 'removed')); } finally { db.close(); }
  const before = await dump(h.factory); await expect(h.run()).rejects.toBeDefined(); expect(h.known).toEqual([]); expect(await dump(h.factory)).toEqual(before);
});
