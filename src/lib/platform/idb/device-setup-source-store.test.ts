import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import type { Store } from '../../core/store/store';
import { dbName, META } from '../../core/store/store';
import { openIdbStore } from './idb-store';
import { withNativeDeviceSetupSourceStore, type DeviceSetupSourceStoreView } from './device-setup-source-store';
import { readDeviceSetupRemovalImage } from './device-setup-removal-image';

const device = 'ab'.repeat(32), event = 'cd'.repeat(32), author = 'ef'.repeat(32), cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const factory = new IDBFactory(), native = await openIdbStore({ factory, devicePubkey: device }); cleanup.push(() => native.close());
  await native.commit({ events: { put: [{ id: event, wire: '{"opaque":"negative observation"}', kind: 1, author, v: null, c: null, authored: false, storedAt: 1 }] },
    outbox: { put: [{ id: 'event:' + event, type: 'event', ref: event, relays: {}, createdAt: 1 }] },
    meta: { 'ordinary:unknown-metadata': 'retained', [META.latestRelaySec]: '123' } });
  const run = <T>(work: (view: DeviceSetupSourceStoreView) => Promise<T>, check = () => {}) => withNativeDeviceSetupSourceStore({ factory, device, check, work });
  return { factory, native, run };
}

it('native source Store captures all supported ordinary negative rows and metadata without target whitelist or writes', async () => {
  const h = await fixture(), before = await h.native.readAll(), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
  let retained!: Store, rows: unknown, names: unknown, receiver: unknown, digest: unknown;
  const result = await outcome(h.run(async function (this: void, view) {
    receiver = this; retained = view.store; rows = await view.store.readAll(); names = await view.store.metaNames('', 8192); digest = view.rawIdentitySha256; view.check(); return 42;
  }));
  expect(result).toEqual({ value: 42 }); expect(rows).toEqual(before); expect(receiver).toBeUndefined(); expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(names).toMatchObject({ names: expect.arrayContaining(['ordinary:unknown-metadata', META.latestRelaySec, META.schema]), more: false });
  expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
  expect(await outcome(retained.readAll())).toMatchObject({ error: { reason: 'retired' } });
});

it('native source Store does not relax the target removal image contract for ordinary metadata', async () => {
  const h = await fixture(); expect(await outcome(h.run(async view => view.store.meta('ordinary:unknown-metadata')))).toEqual({ value: 'retained' });
  expect('error' in await outcome(readDeviceSetupRemovalImage({ factory: h.factory, device, check() {} }))).toBe(true);
});

it.each(['commit', 'putDraft', 'deleteDraft'] as const)('native source Store poisons caught readonly %s before another read', async method => {
  const h = await fixture(); let first: unknown, later: unknown;
  const result = await outcome(h.run(async view => {
    try {
      if (method === 'commit') await view.store.commit({ meta: { changed: 'no' } });
      if (method === 'putDraft') await view.store.putDraft({ id: 'draft', iv: new Uint8Array(12), data: new Uint8Array(16), updatedAt: 1 });
      if (method === 'deleteDraft') await view.store.deleteDraft('draft');
    } catch (error) { first = error; }
    later = await outcome(view.store.readAll());
  }));
  expect(first).toMatchObject({ reason: 'readonly' }); expect(later).toEqual({ error: first }); expect(result).toEqual({ error: first }); expect(await h.native.meta('changed')).toBeNull();
});

it('native source Store returns owned row copies and preserves the actual captured image across subsequent reads', async () => {
  const h = await fixture(); let later: unknown;
  expect(await outcome(h.run(async view => { const rows = await view.store.readAll(); rows.events[0]!.wire = 'mutated caller copy'; rows.outbox[0]!.relays.changed = { state: 'ok', attempts: 1, nextAt: null }; later = await view.store.readAll(); }))).toEqual({ value: undefined });
  expect(later).toEqual(await h.native.readAll());
});

it('native source Store closing parity detects actual metadata mutation outside the readonly facade', async () => {
  const h = await fixture(); expect(await outcome(h.run(async () => { await h.native.commit({ meta: { 'ordinary:unknown-metadata': 'changed' } }); return 42; }))).toMatchObject({ error: { reason: 'changed-image' } });
});

it('native source Store closing parity includes whole event metadata rather than signed wire alone', async () => {
  const h = await fixture(), row = (await h.native.events())[0]!;
  expect(await outcome(h.run(async () => { await h.native.commit({ events: { put: [{ ...row, authored: true }] } }); }))).toMatchObject({ error: { reason: 'changed-image' } });
});

it.each(['blob', 'draft'])('a photo or a draft does not stop a device being a source: nothing of a %s is read, and adding one still changes the parity', async kind => {
  const h = await fixture();
  const add = (id: string) => kind === 'blob' ? h.native.commit({ blobs: { put: [{ sha256: id.repeat(32), bytes: new Uint8Array([1, 2, 3]), servers: {} }] } })
    : h.native.putDraft({ id, iv: new Uint8Array(12), data: new Uint8Array(16), updatedAt: 1 });
  await add('aa');
  const work = vi.fn(async () => {}); await h.run(work); expect(work).toHaveBeenCalledOnce();
  expect(await outcome(h.run(async () => { await add('bb'); }))).toMatchObject({ error: { reason: 'changed-image' } });
});

it('keeps even local draft names out of the setup source', async () => {
  const h = await fixture();
  await h.native.putDraft({ id: 'private', iv: new Uint8Array(12), data: new Uint8Array(16), updatedAt: 1 });
  await h.run(async ({ store }) => {
    expect(await store.draftIds()).toEqual([]);
    expect(await store.drafts(() => true)).toEqual([]);
  });
});

it('strangers\' wraps count apart from the store\'s other rows: past the 16,384 a source may hold of those, it still reads (02 §3)', async () => {
  const h = await fixture(), wire = '{"kind":1059}';
  const rows = Array.from({ length: 16500 }, (_, i) => ({ id: i.toString(16).padStart(64, '0'), wire, kind: 1059, author: 'ab'.repeat(32), v: null, c: null, authored: false, storedAt: 1 }));
  await h.native.commit({ events: { put: rows } });
  const work = vi.fn(async () => {}); await h.run(work); expect(work).toHaveBeenCalledOnce();
});

it('native source Store aborts an absent native database rather than creating or migrating it', async () => {
  const h = await fixture(), factory = new IDBFactory(), work = vi.fn(async () => {});
  expect(await outcome(withNativeDeviceSetupSourceStore({ factory, device, check() {}, work }))).toMatchObject({ error: { reason: 'absent' } }); expect(await factory.databases()).toEqual([]); expect(work).not.toHaveBeenCalled();
});

it.each([false, null, 0, undefined])('native source Store preserves first callback failure %s through actual native close failure', async cause => {
  const h = await fixture(), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); throw 'later-native-close'; });
  expect(await outcome(h.run(async () => { throw cause; }))).toEqual({ error: cause });
});

it('native source Store final native close failure prevents successful callback data', async () => {
  const h = await fixture(), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); throw 0; });
  expect(await outcome(h.run(async () => 42))).toEqual({ error: 0 });
});

it('native source Store validates actual fact metadata parity rather than ignoring a corrupted native index', async () => {
  const h = await fixture();
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = h.factory.open(dbName(device)); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction('fact-meta', 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); tx.objectStore('fact-meta').put({ source: 'events', id: event, author, tierId: '11'.repeat(16), createdAt: 1, epochId: null, header: 'unsupported' }); }); }
  finally { db.close(); }
  const work = vi.fn(async () => {}); expect(await outcome(h.run(work))).toMatchObject({ error: { reason: 'invalid-image' } }); expect(work).not.toHaveBeenCalled();
});

it('native source Store preserves separate EVENT and BLOB deletion namespaces in its complete snapshot', async () => {
  const h = await fixture(); await h.native.commit({ deleted: { put: [{ type: 'event', id: event, author, c: 1, at: 1 }, { type: 'blob', id: event, author: null, c: null, at: 2 }] } });
  const observed = await h.run(async view => ({ events: [...await view.store.deletedIds([event])], blobs: [...await view.store.deletedBlobHashes([event])], rows: await view.store.deletedRows() }));
  expect(observed.events).toEqual([event]); expect(observed.blobs).toEqual([event]); expect(observed.rows).toEqual(await h.native.deletedRows());
});
