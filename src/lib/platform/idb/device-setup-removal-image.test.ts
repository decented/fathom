import { IDBDatabase, IDBFactory, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { finalizeEvent } from 'nostr-tools/pure';
import { afterEach, expect, it, vi } from 'vitest';
import { DEVICE_SETUP_INDEX_META_NAME } from '../../core/keys/meta-seal';
import { inProcessLocks } from '../../core/ports';
import { factMetadataOf } from '../../core/store/fact-metadata';
import { dbName, META, type EventRow } from '../../core/store/store';
import { wireJson } from '../../core/events/wire';
import { createV1 } from './idb-store';
import { readDeviceSetupRemovalImage } from './device-setup-removal-image';
const device = 'ab'.repeat(32), tier = 'cd'.repeat(16), journal = 'device-setup:i1:' + 'ef'.repeat(32), key = new Uint8Array(32).fill(7);
afterEach(() => { vi.restoreAllMocks(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
function event(n: number): EventRow {
  const fact = finalizeEvent({ kind: 4460, created_at: n, tags: [['v', tier], ['c', String(n)]], content: 'opaque-' + n }, key);
  return { id: fact.id, wire: wireJson(fact), author: fact.pubkey, kind: 4460, v: tier, c: n, authored: false, storedAt: n };
}
async function existing(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => { const request = factory.open(dbName(device)); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function fixture(version: 1 | 2 | 3 = 3, alter?: (db: IDBDatabase, tx: IDBTransaction) => void) {
  const factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(dbName(device), version);
    request.onupgradeneeded = () => {
      const db = request.result, tx = request.transaction!; createV1(db);
      if (version >= 2) db.createObjectStore('blob-meta', { keyPath: 'sha256' });
      if (version >= 3) db.createObjectStore('fact-meta', { keyPath: ['source', 'id'] }).add({ source: 'state', id: 'revision', value: 42 });
      tx.objectStore('meta').add('m1:index', DEVICE_SETUP_INDEX_META_NAME); tx.objectStore('meta').add('m1:journal', journal);
      if (version >= 2) tx.objectStore('meta').add(String(version), META.schema);
      alter?.(db, tx);
    };
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  }); db.close();
  const run = (check = () => {}) => readDeviceSetupRemovalImage({ factory, device, check }); return { factory, version, run };
}
async function write(factory: IDBFactory, name: string, value: unknown, key?: IDBValidKey) {
  const db = await existing(factory);
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(name, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); if (key === undefined) tx.objectStore(name).put(value); else tx.objectStore(name).put(value, key); }); }
  finally { db.close(); }
}
async function dump(factory: IDBFactory) {
  const db = await existing(factory);
  try { return await new Promise<unknown>((resolve, reject) => {
    const names = [...db.objectStoreNames], tx = db.transaction(names), rows: Record<string, unknown[]> = {};
    tx.oncomplete = () => resolve({ version: db.version, rows }); tx.onabort = () => reject(tx.error);
    for (const name of names) { const cells: unknown[] = []; rows[name] = cells; const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { if (request.result) { cells.push([request.result.key, request.result.value]); request.result.continue(); } }; }
  }); } finally { db.close(); }
}
it.each([1, 2, 3] as const)('reads native%s in one all-store readonly transaction without creation, migration or mutation', async version => {
  const h = await fixture(version), before = await dump(h.factory), transaction = vi.spyOn(IDBDatabase.prototype, 'transaction'), puts = vi.spyOn(IDBObjectStore.prototype, 'put'), adds = vi.spyOn(IDBObjectStore.prototype, 'add'), deletes = vi.spyOn(IDBObjectStore.prototype, 'delete');
  const image = await h.run(); expect(image.nativeVersion).toBe(version); expect(image.device).toBe(device); expect(Object.keys(image.stores)).toHaveLength(version + 6);
  expect(transaction).toHaveBeenCalledTimes(1); expect(transaction.mock.calls[0]![1]).toBe('readonly'); expect(transaction.mock.calls[0]![0]).toHaveLength(version + 6);
  expect(puts).not.toHaveBeenCalled(); expect(adds).not.toHaveBeenCalled(); expect(deletes).not.toHaveBeenCalled(); transaction.mockRestore(); expect(await dump(h.factory)).toEqual(before);
});
it('preserves physical events/parked, ordinary fact metadata, imported presence, typed barriers and independent revision', async () => {
  const a = event(1), b = event(2), c = event(3);
  const h = await fixture(3, (_db, tx) => {
    tx.objectStore('events').add({ ...a, imported: false }); tx.objectStore('events').add({ ...b, imported: true });
    tx.objectStore('parked').add({ id: c.id, wire: c.wire, author: c.author, reason: 'parked:no-key', since: 3, nextRetry: null });
    for (const [source, row] of [['events', a], ['events', b], ['parked', c]] as const) tx.objectStore('fact-meta').add(factMetadataOf(source, row)!);
    tx.objectStore('deleted').add({ type: 'event', id: a.id, author: null, c: null, at: 7 });
    tx.objectStore('deleted').add({ type: 'blob', id: a.id, author: null, c: null, at: 8, l: null, cause: null });
  });
  const image = await h.run(); expect(image.stores.events).toHaveLength(2); expect(image.stores.parked).toHaveLength(1); expect(image.stores['fact-meta']).toHaveLength(4);
  const events = new Map(image.stores.events!.map(cell => [cell.key, cell.value as Record<string, unknown>]));
  expect(events.get(a.id)!.imported).toBe(false); expect(events.get(b.id)!.imported).toBe(true); expect(Object.hasOwn(image.stores.parked![0]!.value as object, 'imported')).toBe(false);
  const barriers = new Map(image.stores.deleted!.map(cell => [(cell.key as readonly string[])[0], cell.value as Record<string, unknown>]));
  expect(Object.hasOwn(barriers.get('event')!, 'l')).toBe(false); expect(barriers.get('blob')!.l).toBeNull(); expect(barriers.get('blob')!.cause).toBeNull();
  expect(image.stores['fact-meta']!.find(cell => (cell.key as readonly string[])[0] === 'state')!.value).toEqual({ source: 'state', id: 'revision', value: 42 });
});
it('deeply freezes null-prototype stores, cells, rows, relay receipts and needs without changing actual native bytes', async () => {
  const row = event(4), h = await fixture(3, (_db, tx) => { tx.objectStore('events').add(row); tx.objectStore('fact-meta').add(factMetadataOf('events', row)!);
    tx.objectStore('outbox').add({ id: 'event:' + row.id, type: 'event', ref: row.id, createdAt: 4, relays: { 'wss://relay': { state: 'pending', attempts: 0, nextAt: null } }, needs: [row.id] }); });
  const before = await dump(h.factory), image = await h.run(), queue = image.stores.outbox![0]!.value as Record<string, unknown>;
  for (const value of [image, image.stores, image.stores.events, image.stores.events![0], image.stores.events![0]!.value, queue, queue.relays, (queue.relays as Record<string, unknown>)['wss://relay'], queue.needs]) expect(Object.isFrozen(value)).toBe(true);
  expect(() => { (image.stores as Record<string, unknown>).events = []; }).toThrow();
  expect(() => { (image.stores.events![0]!.value as Record<string, unknown>).wire = 'changed'; }).toThrow();
  expect(() => { (queue.needs as string[]).push('changed'); }).toThrow(); expect(await dump(h.factory)).toEqual(before);
});
it.each(['blobs', 'blob-meta', 'drafts'] as const)('holds hidden %s payloads before cloning any native value', async name => {
  const h = await fixture(); await write(h.factory, name, name === 'drafts' ? { id: 'hidden', iv: new Uint8Array(1), data: new Uint8Array(1), updatedAt: 0 } : { sha256: 'hidden', bytes: new Uint8Array(1), servers: {} });
  const before = await dump(h.factory), get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-image' });
  expect(get.mock.instances.some(store => (store as IDBObjectStore).name === name)).toBe(false); expect(await dump(h.factory)).toEqual(before);
});
it('counts escaped full-image framing before any aggregate stringify/encode allocation', async () => {
  const row = event(5), parked = { id: row.id, wire: row.wire, author: row.author, reason: '', since: 5, nextRetry: null };
  const h = await fixture(3, (_db, tx) => { tx.objectStore('parked').add(parked); tx.objectStore('fact-meta').add(factMetadataOf('parked', row)!); });
  const baseline = new TextEncoder().encode(JSON.stringify(await h.run())).length, maximum = 48 * 1024 * 1024;
  const count = Math.floor((maximum - baseline) / 6) + 1, reason = '\u0001'.repeat(count);
  await write(h.factory, 'parked', { ...parked, reason });
  const stringify = vi.spyOn(JSON, 'stringify'), encode = vi.spyOn(TextEncoder.prototype, 'encode');
  const result = await h.run().then(() => 'returned-image', error => error?.reason);
  expect(result).toBe('scope-too-large');
  expect(stringify.mock.calls.some(args => typeof args[0] === 'object' && args[0] !== null && Object.hasOwn(args[0], 'reason'))).toBe(false);
  expect(encode.mock.calls.some(args => typeof args[0] === 'string' && args[0].length > 65536)).toBe(false);
});
it('preserves quotes, controls, supplementary characters and lone surrogates without normalizing raw text', async () => {
  const row = event(6), reason = '"\\\n\t\b\f\r\u0001\ud800🦊';
  const h = await fixture(3, (_db, tx) => { tx.objectStore('parked').add({ id: row.id, wire: row.wire, author: row.author, reason, since: 6, nextRetry: null }); tx.objectStore('fact-meta').add(factMetadataOf('parked', row)!); });
  const image = await h.run(); expect((image.stores.parked![0]!.value as Record<string, unknown>).reason).toBe(reason);
});
it.each(['meta', 'events', 'parked', 'outbox', 'deleted', 'fact-meta'] as const)('rejects unknown %s keys before fetching their native values', async name => {
  const h = await fixture();
  const value = name === 'meta' ? undefined : name === 'outbox' ? { id: 'unknown', type: 'event', ref: 'x' } : name === 'deleted' ? { type: 'unknown', id: 'unknown' } : name === 'fact-meta' ? { source: 'unknown', id: 'unknown' } : { id: 'unknown' };
  await write(h.factory, name, value, name === 'meta' ? 'unknown-meta' : undefined);
  const get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toThrow();
  expect(get.mock.calls.some(args => args[0] === 'unknown-meta' || args[0] === 'unknown' || Array.isArray(args[0]) && args[0].includes('unknown'))).toBe(false);
});
it.each([undefined, null, 0, {}, 'plain'])('holds malformed known setup metadata %s without collapsing raw presence', async value => {
  const h = await fixture(); await write(h.factory, 'meta', value, DEVICE_SETUP_INDEX_META_NAME); const before = await dump(h.factory);
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-image' }); expect(await dump(h.factory)).toEqual(before);
});
it.each(['missing', 'extra', 'wrong', 'revision', 'negative-zero'] as const)('holds %s derived fact metadata without rewriting payloads or indexes', async mode => {
  const row = event(7), h = await fixture(3, (_db, tx) => {
    tx.objectStore('events').add(row);
    if (mode !== 'missing') tx.objectStore('fact-meta').add({ ...factMetadataOf('events', row)!, ...(mode === 'wrong' ? { tierId: 'ee'.repeat(16) } : {}) });
    if (mode === 'extra') tx.objectStore('fact-meta').add({ ...factMetadataOf('events', row)!, id: 'ff'.repeat(32) });
    if (mode === 'revision') tx.objectStore('fact-meta').delete(['state', 'revision']);
    if (mode === 'negative-zero') tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: -0 });
  });
  const before = await dump(h.factory); await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-image' }); expect(await dump(h.factory)).toEqual(before);
});
it('refuses absent native storage without retaining a newly created database', async () => {
  const factory = new IDBFactory(); await expect(readDeviceSetupRemovalImage({ factory, device, check() {} })).rejects.toMatchObject({ reason: 'absent' }); expect(await factory.databases()).toEqual([]);
});
it.each([false, undefined])('owns the missing-open terminal when native abort throws %s after dispatch', async cause => {
  const factory = new IDBFactory(), abort = IDBTransaction.prototype.abort;
  vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(function(this: IDBTransaction) { abort.call(this); throw cause; });
  await expect(readDeviceSetupRemovalImage({ factory, device, check() {} })).rejects.toBe(cause); expect(await factory.databases()).toEqual([]);
});
it('preserves the first falsy guard across delayed actual readonly terminal and native close failure', async () => {
  const h = await fixture(), terminal = deferred(), release = deferred(), locks = inProcessLocks(), transaction = IDBDatabase.prototype.transaction; let live = true, settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args);
    if (args[1] === 'readonly') { let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = locks.withLock('writer', () => h.run(() => { if (!live) throw 0; })); void running.then(() => { settled = true; }, () => { settled = true; }); await terminal.promise;
  expect(settled).toBe(false); expect(await locks.tryHold('writer')).toBeNull(); live = false;
  const close = IDBDatabase.prototype.close; vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function(this: IDBDatabase) { close.call(this); throw false; });
  release.resolve(); await expect(running).rejects.toBe(0);
});
it('rejects cancellation queued by the actual final handle close before public image handoff', async () => {
  const h = await fixture(), close = IDBDatabase.prototype.close; let live = true;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function(this: IDBDatabase) { close.call(this); queueMicrotask(() => { live = false; }); });
  await expect(h.run(() => { if (!live) throw null; })).rejects.toBeNull();
});
it.each(['extra-store', 'wrong-index'] as const)('refuses a current-version %s schema lookalike before payload reads', async mode => {
  const h = await fixture(3, (db, tx) => { if (mode === 'extra-store') db.createObjectStore('foreign'); else { tx.objectStore('events').deleteIndex('v'); tx.objectStore('events').createIndex('v', 'author'); } });
  const before = await dump(h.factory), get = vi.spyOn(IDBObjectStore.prototype, 'get'); await expect(h.run()).rejects.toMatchObject({ reason: 'unsupported-schema' }); expect(get).not.toHaveBeenCalled(); expect(await dump(h.factory)).toEqual(before);
});
it.each([1, 2, 3] as const)('holds a native%s schema-marker mismatch without repair', async version => {
  const h = await fixture(version); await write(h.factory, 'meta', '99', META.schema); const before = await dump(h.factory);
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-image' }); expect(await dump(h.factory)).toEqual(before);
});
it('checks cancellation in actual native cursor capability lookup before dispatch', async () => {
  const h = await fixture(), descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'openKeyCursor')!, actual = vi.fn(); let live = true;
  Object.defineProperty(IDBObjectStore.prototype, 'openKeyCursor', { configurable: true, get() { live = false; return function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore['openKeyCursor']>) { actual(); return descriptor.value.apply(this, args); }; } });
  try { await expect(h.run(() => { if (!live) throw false; })).rejects.toBe(false); expect(actual).not.toHaveBeenCalled(); }
  finally { Object.defineProperty(IDBObjectStore.prototype, 'openKeyCursor', descriptor); }
});
it('owns actual native request errors and abort despite a preventDefault listener', async () => {
  const h = await fixture(), get = IDBObjectStore.prototype.get;
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, ...args) { const request = get.apply(this, args); request.addEventListener('error', event => event.preventDefault()); this.transaction.abort(); return request; });
  await expect(h.run()).rejects.toMatchObject({ name: 'AbortError' });
});
it('captures genuine imported incoming1059 alongside the original blocked hello without inventing fact rows or recomputing revision', async () => {
  const outer = (n: number) => finalizeEvent({ kind: 1059, created_at: n, tags: [['p', device]], content: 'opaque-envelope-' + n }, key);
  const hello = outer(8), incoming = outer(9), original = { id: hello.id, wire: wireJson(hello), kind: 1059, author: hello.pubkey, v: null, c: null, authored: false, storedAt: 8 };
  const h = await fixture(3, (_db, tx) => {
    tx.objectStore('events').add(original);
    tx.objectStore('events').add({ id: incoming.id, wire: wireJson(incoming), kind: 1059, author: incoming.pubkey, v: null, c: null, authored: false, storedAt: 9, imported: true });
    tx.objectStore('outbox').add({ id: 'event:' + hello.id, type: 'event', ref: hello.id, relays: {}, createdAt: 8 });
  });
  const image = await h.run(); expect(image.stores.events).toHaveLength(2); expect(image.stores.outbox).toHaveLength(1);
  expect(image.stores['fact-meta']).toEqual([{ key: ['state', 'revision'], value: { source: 'state', id: 'revision', value: 42 } }]);
  const events = new Map(image.stores.events!.map(cell => [cell.key, cell.value as Record<string, unknown>]));
  expect(Object.hasOwn(events.get(hello.id)!, 'imported')).toBe(false); expect(events.get(incoming.id)!.imported).toBe(true); expect(events.get(incoming.id)!.wire).toBe(wireJson(incoming));
});
it('observes every syntactically supported opaque metadata cell without inferring phase or ownership', async () => {
  const extra = 'device-setup:p1:' + 'aa'.repeat(32), h = await fixture(); await write(h.factory, 'meta', 'm1:unproved', extra);
  const image = await h.run(); expect(image.stores.meta).toContainEqual({ key: extra, value: 'm1:unproved' }); expect(Object.keys(image)).toEqual(['device', 'nativeVersion', 'stores']);
});
it('preserves supported ordinary floors larger than a setup chunk while retaining the independent metadata budget', async () => {
  const h = await fixture(), value = 'm1:' + 'a'.repeat(90000); await write(h.factory, 'meta', value, META.records);
  const image = await h.run(); expect(image.stores.meta).toContainEqual({ key: META.records, value });
});
it('preserves cancellation observed during missing-image creation through the actual open terminal', async () => {
  const factory = new IDBFactory(); let cancelled = false;
  const open = factory.open.bind(factory); vi.spyOn(factory, 'open').mockImplementation((...args) => {
    const request = open(...args); request.addEventListener('upgradeneeded', () => { cancelled = true; }); return request;
  });
  await expect(readDeviceSetupRemovalImage({ factory, device, check() { if (cancelled) throw false; } })).rejects.toBe(false);
  expect(await factory.databases()).toEqual([]);
});
