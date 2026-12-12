import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { DEVICE_SETUP_INDEX_META_NAME } from '../../core/keys/meta-seal';
import { inProcessLocks } from '../../core/ports';
import { dbName, META } from '../../core/store/store';
import { createV1 } from './idb-store';
import { migrateDeviceSetupTargetSeed } from './device-setup-seed-migration';
const device = '12'.repeat(32), journal = 'device-setup:i1:' + '34'.repeat(32), proof = 'device-setup:p1:' + '56'.repeat(32);
afterEach(() => { vi.restoreAllMocks(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
function seed(version: 1 | 2): Record<string, string> { return { [DEVICE_SETUP_INDEX_META_NAME]: 'm1:index', [journal]: 'm1:journal', [proof]: 'm1:proof', ...(version === 2 ? { [META.schema]: '2' } : {}) }; }
async function existing(factory: IDBFactory) {
  return new Promise<IDBDatabase>((yes, no) => { const open = factory.open(dbName(device)); open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error); });
}
async function fixture(version: 1 | 2, alter?: (db: IDBDatabase, tx: IDBTransaction) => void) {
  const factory = new IDBFactory(), meta = seed(version);
  const db = await new Promise<IDBDatabase>((yes, no) => {
    const open = factory.open(dbName(device), version); open.onupgradeneeded = () => { createV1(open.result); if (version === 2) open.result.createObjectStore('blob-meta', { keyPath: 'sha256' }); alter?.(open.result, open.transaction!); for (const [name, value] of Object.entries(meta)) open.transaction!.objectStore('meta').add(value, name); };
    open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error);
  }); db.close(); return { factory, meta, version, migrated: vi.fn() };
}
async function snapshot(factory: IDBFactory) {
  const db = await existing(factory);
  try {
    const names = Array.from(db.objectStoreNames), tx = db.transaction(names), values: Record<string, unknown> = {};
    const result = new Promise<void>((yes, no) => { tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); });
    for (const name of names) { const store = tx.objectStore(name), rows: unknown[] = []; values[name] = rows; const cursor = store.openCursor(); cursor.onsuccess = () => { const row = cursor.result; if (row) { rows.push([row.key, row.value]); row.continue(); } }; }
    await result; return { version: db.version, names, values };
  } finally { db.close(); }
}
async function write(factory: IDBFactory, store: string, value: unknown, key?: string) {
  const db = await existing(factory);
  try { await new Promise<void>((yes, no) => { const tx = db.transaction(store, 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); if (key === undefined) tx.objectStore(store).put(value); else tx.objectStore(store).put(value, key); }); }
  finally { db.close(); }
}
for (const version of [1, 2] as const) it(`migrates only the exact otherwise empty native v${version} seed while preserving all sealed bytes`, async () => {
  const h = await fixture(version); await migrateDeviceSetupTargetSeed({ ...h, device, check() {} }); expect(h.migrated).toHaveBeenCalledTimes(1);
  const after = await snapshot(h.factory); expect(after.version).toBe(3); expect(after.names).toContain('blob-meta'); expect(after.names).toContain('fact-meta');
  expect(after.values['fact-meta']).toEqual([[['state', 'revision'], { source: 'state', id: 'revision', value: 0 }]]);
  expect(Object.fromEntries(after.values.meta as [string, string][])).toEqual({ ...h.meta, [META.schema]: '3' });
  for (const name of after.names) if (!['meta', 'fact-meta'].includes(name)) expect(after.values[name]).toEqual([]);
});
it('aborts missing-database creation without retaining any schema or invoking migrated', async () => {
  const factory = new IDBFactory(), migrated = vi.fn(); await expect(migrateDeviceSetupTargetSeed({ factory, device, version: 1, meta: seed(1), migrated, check() {} })).rejects.toThrow();
  expect(migrated).not.toHaveBeenCalled(); expect(await factory.databases()).toEqual([]);
});
for (const version of [1, 2] as const) it(`refuses a changed expected old version for native${version}`, async () => {
  const h = await fixture(version), before = await snapshot(h.factory), expected = version === 1 ? 2 : 1;
  await expect(migrateDeviceSetupTargetSeed({ ...h, version: expected, meta: seed(expected), device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
for (const [store, row] of [
  ['events', { id: 'retained', author: '', v: null, kind: 1 }], ['parked', { id: 'retained', author: '' }], ['outbox', { id: 'retained' }], ['blobs', { sha256: 'retained', bytes: new Uint8Array(1024) }],
  ['deleted', { type: 'event', id: 'retained' }], ['drafts', { id: 'retained', data: new Uint8Array(1024) }], ['blob-meta', { sha256: 'retained' }],
] as const) it(`preserves a hidden ${store} row and refuses all schema effects`, async () => {
  const h = await fixture(2); await write(h.factory, store, row); const before = await snapshot(h.factory);
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
for (const change of ['different', 'undefined', 'orphan', 'missing'] as const) it(`refuses ${change} whole-seed metadata without changing the old namespace`, async () => {
  const h = await fixture(1);
  if (change === 'missing') { const db = await existing(h.factory); await new Promise<void>((yes, no) => { const tx = db.transaction('meta', 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); tx.objectStore('meta').delete(proof); }); db.close(); }
  else await write(h.factory, 'meta', change === 'undefined' ? undefined : 'm1:changed', change === 'orphan' ? 'device-setup:p1:' + '78'.repeat(32) : proof);
  const before = await snapshot(h.factory); await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('refuses unknown huge metadata by key without requesting its native value', async () => {
  const h = await fixture(1); await write(h.factory, 'meta', new Uint8Array(1024 * 1024), 'unknown'); const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow();
  expect(get.mock.calls.some(args => args[0] === 'unknown')).toBe(false); expect(h.migrated).not.toHaveBeenCalled(); expect((await snapshot(h.factory)).version).toBe(1);
});
for (const version of [1, 2] as const) it(`refuses incoherent native${version} schema marker admission before opening`, async () => {
  const h = await fixture(version), open = vi.spyOn(h.factory, 'open'), meta = { ...h.meta, [META.schema]: version === 1 ? '1' : '3' };
  expect(() => migrateDeviceSetupTargetSeed({ ...h, meta, device, check() {} })).toThrow(); expect(open).not.toHaveBeenCalled();
});
it('captures expected seed strings before a native open getter mutates the borrowed object', async () => {
  const h = await fixture(1), open = h.factory.open.bind(h.factory), original = { ...h.meta };
  Object.defineProperty(h.factory, 'open', { configurable: true, get() { h.meta[proof] = 'm1:borrowed changed'; return open; } });
  await migrateDeviceSetupTargetSeed({ ...h, device, check() {} }); expect(h.migrated).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries((await snapshot(h.factory)).values.meta as [string, string][])).toEqual({ ...original, [META.schema]: '3' });
});
it('holds cancellation during an actual native key scan with complete upgrade rollback', async () => {
  const h = await fixture(1), before = await snapshot(h.factory), cursor = IDBObjectStore.prototype.openKeyCursor; let revoked = false;
  vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor').mockImplementation(function (this: IDBObjectStore, ...args) { const request = cursor.apply(this, args); if (this.name === 'drafts') request.addEventListener('success', () => { revoked = true; }); return request; });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() { if (revoked) throw 0; } })).rejects.toBe(0);
  expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('credits actual successful migration before late falsy cancellation and retains committed native3', async () => {
  const h = await fixture(1), open = h.factory.open.bind(h.factory); let revoked = false;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = open(...args); if (args[1] === 3) request.addEventListener('success', () => { revoked = true; }); return request; });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() { if (revoked) throw false; } })).rejects.toBe(false);
  expect(h.migrated).toHaveBeenCalledTimes(1); expect((await snapshot(h.factory)).version).toBe(3);
});
it('preserves native success when the migrated callback throws a falsy failure', async () => {
  const h = await fixture(2); h.migrated.mockImplementation(() => { throw 0; });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toBe(0); expect(h.migrated).toHaveBeenCalledTimes(1); expect((await snapshot(h.factory)).version).toBe(3);
});
it('aborts all derived schema and queued marker writes on a native throw after dispatch', async () => {
  const h = await fixture(1), before = await snapshot(h.factory), put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta' && args[1] === META.schema) throw false; return request; });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toBe(false); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('aborts a genuine marker request failure even when another error listener prevents default', async () => {
  const h = await fixture(2), before = await snapshot(h.factory), put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    if (this.name !== 'meta' || args[1] !== META.schema) return put.apply(this, args);
    const request = this.add(args[0], args[1]); request.addEventListener('error', event => event.preventDefault()); return request;
  });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('does not recreate a database deleted between proof and native upgrade admission', async () => {
  const h = await fixture(1), open = h.factory.open.bind(h.factory); let deleting: Promise<void> | null = null;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { if (args[1] === 3) deleting = new Promise<void>((yes, no) => { const request = h.factory.deleteDatabase(dbName(device)); request.onsuccess = () => yes(); request.onerror = () => no(request.error); }); return open(...args); });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); await deleting; expect(h.migrated).not.toHaveBeenCalled(); expect(await h.factory.databases()).toEqual([]);
});

for (const mode of ['unknown-store', 'missing-store', 'wrong-index'] as const) it(`refuses a native schema lookalike with ${mode} unchanged`, async () => {
  const h = await fixture(1, (db, tx) => {
    if (mode === 'unknown-store') db.createObjectStore('unknown');
    else if (mode === 'missing-store') db.deleteObjectStore('drafts');
    else { const events = tx.objectStore('events'); events.deleteIndex('v'); events.createIndex('v', 'v', { unique: true }); }
  }); const before = await snapshot(h.factory);
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('refuses already current native storage without crediting an upgrade or rewriting state', async () => {
  const h = await fixture(1); await migrateDeviceSetupTargetSeed({ ...h, device, check() {} }); h.migrated.mockClear(); const before = await snapshot(h.factory);
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('refuses newer native storage without versionchange or repair', async () => {
  const h = await fixture(1); const newer = await new Promise<IDBDatabase>((yes, no) => { const open = h.factory.open(dbName(device), 4); open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error); }); newer.close(); const before = await snapshot(h.factory);
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
it('refuses an expected seed accessor without invoking it or opening native state', async () => {
  const h = await fixture(1), getter = vi.fn(() => 'm1:index'), open = vi.spyOn(h.factory, 'open'); Object.defineProperty(h.meta, DEVICE_SETUP_INDEX_META_NAME, { enumerable: true, get: getter });
  expect(() => migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).toThrow(); expect(getter).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
});
it('retains the actual writer through a blocked native request and cancellation until the real request terminates', async () => {
  const h = await fixture(1), old = await existing(h.factory), blocked = deferred(), locks = inProcessLocks(), open = h.factory.open.bind(h.factory); let revoked = false, settled = false;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => { const request = open(...args); if (args[1] === 3) request.addEventListener('blocked', () => blocked.resolve()); return request; });
  const running = locks.withLock('actual-native-writer', () => migrateDeviceSetupTargetSeed({ ...h, device, check() { if (revoked) throw 0; } })); void running.then(() => { settled = true; }, () => { settled = true; }); await blocked.promise;
  try { revoked = true; expect(settled).toBe(false); expect(await locks.tryHold('actual-native-writer')).toBeNull(); }
  finally { old.close(); }
  await expect(running).rejects.toBe(0); expect(h.migrated).not.toHaveBeenCalled(); expect((await snapshot(h.factory)).version).toBe(1);
});
it('retains the caller writer through delayed native error notification after a falsy queued-dispatch failure', async () => {
  const h = await fixture(1), before = await snapshot(h.factory), terminal = deferred(), release = deferred(), locks = inProcessLocks(), open = h.factory.open.bind(h.factory), put = IDBObjectStore.prototype.put; let settled = false;
  vi.spyOn(h.factory, 'open').mockImplementation((...args) => {
    const request = open(...args);
    if (args[1] === 3) {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(request, 'onerror', { configurable: true, get: () => null, set(value) { callback = value; } });
      request.addEventListener('error', event => { terminal.resolve(); void release.promise.then(() => callback?.call(request, event)); });
    }
    return request;
  });
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta' && args[1] === META.schema) throw false; return request; });
  const running = locks.withLock('actual-native-writer', () => migrateDeviceSetupTargetSeed({ ...h, device, check() {} })); void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  try { expect(settled).toBe(false); expect(await locks.tryHold('actual-native-writer')).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toBe(false); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});

it('aborts a genuine new revision-add request failure despite preventDefault and preserves the entire old seed', async () => {
  const h = await fixture(1), before = await snapshot(h.factory), add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
    const request = add.apply(this, args); if (this.name !== 'fact-meta') return request;
    const conflict = add.apply(this, args); conflict.addEventListener('error', event => event.preventDefault()); return conflict;
  });
  await expect(migrateDeviceSetupTargetSeed({ ...h, device, check() {} })).rejects.toThrow(); expect(h.migrated).not.toHaveBeenCalled(); expect(await snapshot(h.factory)).toEqual(before);
});
