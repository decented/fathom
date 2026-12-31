import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { storeContract, typedOutboxAndBlobMetadataContract } from '../../core/store/contract';
import { dbName, SCHEMA_VERSION, type Store, type StoreTestHooks } from '../../core/store/store';
import { openIdbStore } from './idb-store';

const DEVICE = 'ab'.repeat(32);

const contracts = (name: string, make: Parameters<typeof storeContract>[1]) => { storeContract(name, make); typedOutboxAndBlobMetadataContract(name, make); };

contracts('indexedDB', async () => {
  const hooks: StoreTestHooks = {};
  const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE, hooks });
  return Object.assign(store, { hooks });
});

describe('openIdbStore commit durability', () => {
  it('a commit asked to be strict opens its transaction so, and any other commit is left to the platform', async () => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE }), seen: unknown[] = [], original = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof original>) { if (args[1] === 'readwrite') seen.push(args[2]); return original.apply(this, args); });
    try {
      await store.commit({ meta: { 'a:ordinary': 'value' } });
      await store.commit({ meta: { 'a:strict': 'value' } }, { durability: 'strict' });
      expect(seen).toEqual([undefined, { durability: 'strict' }]);
      expect(await store.meta('a:strict')).toBe('value');
    } finally { spy.mockRestore(); await store.close(); }
  });

  const fact = (id: string, authored: boolean) => ({ id, wire: '{}', kind: 4460, author: DEVICE, v: null, c: 7, authored, storedAt: 1 }), queued = (ref: string) => ({ id: `event:${ref}`, type: 'event' as const, ref, relays: {}, createdAt: 1 });
  it.each([
    ['a fact signed here, with its place in the queue', { events: { put: [fact('mine', true)] }, outbox: { put: [queued('mine')] }, meta: { counter: '7' } }, { durability: 'strict' }],
    ['the same among others', { events: { put: [fact('theirs', false), fact('mine', true)] }, outbox: { put: [queued('mine')] } }, { durability: 'strict' }],
    ['a fact signed here where nothing is sent', { events: { put: [fact('mine', true)] }, meta: { counter: '7' } }, undefined],
    ['a fact that was received', { events: { put: [fact('theirs', false)] } }, undefined],
    ['a message without a counter that is queued', { events: { put: [fact('message', false)] }, outbox: { put: [queued('message')] } }, undefined],
    ['how far the sending has got', { outbox: { put: [queued('mine')] } }, undefined],
  ])('is strict without being asked for what may leave the device under its counter, and for nothing else: %s', async (_what, write, expected) => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE }), seen: unknown[] = [], original = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args: Parameters<typeof original>) { if (args[1] === 'readwrite') seen.push(args[2]); return original.apply(this, args); });
    try { await store.commit(write); expect(seen).toEqual([expected]); } finally { spy.mockRestore(); await store.close(); }
  });
});

describe('openIdbStore drafts (spec 07 §7)', () => {
  it('loads only the selected payloads in the same transaction as the keys', async () => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE });
    for (const id of ['d1', 'd1.photo', 'd2.video', 'd2']) {
      await store.putDraft({ id, iv: Uint8Array.of(1), data: Uint8Array.of(2), updatedAt: 9 });
    }
    const keys = vi.spyOn(IDBObjectStore.prototype, 'getAllKeys');
    const all = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const cursor = vi.spyOn(IDBObjectStore.prototype, 'openCursor');
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    try {
      expect((await store.drafts((id) => !id.includes('.'))).map((row) => row.id)).toEqual(['d1', 'd2']);
      expect(keys).toHaveBeenCalledOnce();
      expect(get.mock.calls).toEqual([['d1'], ['d2']]);
      const owner = keys.mock.results[0]!.value.transaction;
      for (const result of get.mock.results) expect(result.value.transaction).toBe(owner);
      get.mockClear();
      expect(await store.draftIds()).toEqual(['d1', 'd1.photo', 'd2', 'd2.video']);
      expect(get).not.toHaveBeenCalled();
      expect(all).not.toHaveBeenCalled();
      expect(cursor).not.toHaveBeenCalled();
    } finally {
      keys.mockRestore(); all.mockRestore(); cursor.mockRestore(); get.mockRestore();
      await store.close();
    }
  });

  it.each(['throw', 'abort'])('rolls back all draft rows when a later deletion fails (%s)', async (failure) => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE });
    const ids = ['d1', 'd1.a', 'd1.b'];
    for (const id of ids) await store.putDraft({ id, iv: Uint8Array.of(1), data: Uint8Array.of(2), updatedAt: 9 });
    const remove = IDBObjectStore.prototype.delete;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: typeof IDBObjectStore.prototype, key) {
      if (key === 'd1.b' && failure === 'throw') throw new Error('media deletion failed');
      const request = remove.call(this, key);
      if (key === 'd1.b') request.addEventListener('success', () => this.transaction.abort(), { once: true });
      return request;
    });
    try {
      await expect(store.deleteDraft('d1', ['d1.a', 'd1.b'])).rejects.toThrow();
      expect((await store.drafts()).map(row => row.id)).toEqual(ids);
    } finally { spy.mockRestore(); await store.close(); }
  });

  it('survive closing and reopening the database, and keep the existing `drafts` store through the current schema', async () => {
    const factory = new IDBFactory();
    const a = await openIdbStore({ factory, devicePubkey: DEVICE });
    await a.putDraft({ id: 'd1', iv: Uint8Array.of(1, 2), data: Uint8Array.of(3, 4, 5), updatedAt: 9 });
    await a.close();
    const b = await openIdbStore({ factory, devicePubkey: DEVICE });
    expect(await b.drafts()).toEqual([{ id: 'd1', iv: Uint8Array.of(1, 2), data: Uint8Array.of(3, 4, 5), updatedAt: 9 }]);
    await b.close();
    expect((await factory.databases())[0]!.version).toBe(SCHEMA_VERSION);
  });
});

describe('openIdbStore', () => {
  it('names the database fathom-<first 16 hex> with the spec 05 §4 stores and indexes', async () => {
    const factory = new IDBFactory();
    const store = await openIdbStore({ factory, devicePubkey: DEVICE });
    await store.close();
    const dbs = await factory.databases();
    expect(dbs.map((d) => d.name)).toEqual([dbName(DEVICE)]);
    expect(dbs[0]!.version).toBe(SCHEMA_VERSION);
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const r = factory.open(dbName(DEVICE));
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    expect([...db.objectStoreNames].sort()).toEqual(['blob-meta', 'blobs', 'deleted', 'drafts', 'events', 'fact-meta', 'meta', 'outbox', 'parked']);
    const tx = db.transaction(['events', 'parked'], 'readonly');
    expect([...tx.objectStore('events').indexNames].sort()).toEqual(['author', 'kind', 'v']);
    expect([...tx.objectStore('parked').indexNames]).toEqual(['author']);
    db.close();
  });

  it('keeps the data across a close and reopen on the same factory', async () => {
    const factory = new IDBFactory();
    const a = await openIdbStore({ factory, devicePubkey: DEVICE });
    await a.commit({ meta: { counter: '7' } });
    await a.close();
    const b = await openIdbStore({ factory, devicePubkey: DEVICE });
    expect(await b.meta('counter')).toBe('7');
    await b.close();
  });

  it('keeps two devices in separate databases', async () => {
    const factory = new IDBFactory();
    const a = await openIdbStore({ factory, devicePubkey: DEVICE });
    const b = await openIdbStore({ factory, devicePubkey: 'cd'.repeat(32) });
    await a.commit({ meta: { counter: '1' } });
    expect(await b.meta('counter')).toBeNull();
    await a.close();
    await b.close();
  });
});

describe('openIdbStore versionchange (spec 14 §7)', () => {
  it('tells its owner, lets it save, then closes so the newer tab can upgrade', async () => {
    const factory = new IDBFactory();
    const events: string[] = [];
    const store = await openIdbStore({
      factory,
      devicePubkey: DEVICE,
      onVersionChange: async () => {
        events.push('notified');
        // The owner still saves while the newer tab waits.
        await store.putDraft({ id: 'late', iv: Uint8Array.of(1), data: Uint8Array.of(2), updatedAt: 1 });
        events.push('saved');
      },
    });
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open(dbName(DEVICE), SCHEMA_VERSION + 1);
      open.onupgradeneeded = () => events.push('upgrading');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    expect(events).toEqual(['notified', 'saved', 'upgrading']);
    const tx = upgraded.transaction('drafts', 'readonly');
    const rows = await new Promise<unknown[]>((resolve) => {
      const all = tx.objectStore('drafts').getAll();
      all.onsuccess = () => resolve(all.result);
    });
    expect(rows).toHaveLength(1);
    upgraded.close();
  });

  it('closes anyway when the owner fails', async () => {
    const factory = new IDBFactory();
    await openIdbStore({ factory, devicePubkey: DEVICE, onVersionChange: () => Promise.reject(new Error('boom')) });
    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open(dbName(DEVICE), SCHEMA_VERSION + 1);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    upgraded.close();
  });
});

describe('metadata prefix key-only lookup', () => {
  it('seeks once and stops without metadata values, whole-key scans or payload access', async () => {
    const { IDBObjectStore, IDBCursor } = await import('fake-indexeddb');
    const { vi } = await import('vitest');
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE });
    await store.commit({ meta: { '0-before': 'secret', 'target:one': 'opaque', 'target:two': 'opaque', 'z-after': 'secret' } });
    const fail = () => { throw new Error('value or full scan accessor'); };
    const spies = [vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(fail),
      vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(fail),
      vi.spyOn(IDBObjectStore.prototype, 'getAllKeys').mockImplementation(fail),
      vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(fail)];
    const seek = vi.spyOn(IDBCursor.prototype, 'continue');
    try {
      expect(await store.metaHasPrefix('target:')).toBe(true);
      expect(seek).toHaveBeenCalledExactlyOnceWith('target:');
      seek.mockClear();
      expect(await store.metaHasPrefix('target:missing')).toBe(false);
      expect(seek).toHaveBeenCalledExactlyOnceWith('target:missing');
      seek.mockClear();
      expect(await store.metaHasPrefix('')).toBe(true); expect(seek).not.toHaveBeenCalled();
      expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    } finally { seek.mockRestore(); for (const spy of spies) spy.mockRestore(); await store.close(); }
  });
});


describe('bounded metadata name transactions', () => {
  it('observes real transaction completion before returning a successful name page', async () => {
    const { IDBDatabase, IDBObjectStore, IDBCursor } = await import('fake-indexeddb');
    const { vi } = await import('vitest');
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE });
    await store.commit({ meta: { '0-before': 'secret', 'target:one': 'opaque', 'target:two': 'opaque', 'z-after': 'secret' } });
    let completed = false;
    const transaction = IDBDatabase.prototype.transaction;
    const observed = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: typeof IDBDatabase.prototype, ...args: Parameters<typeof transaction>) {
      const tx = transaction.apply(this, args); tx.addEventListener('complete', () => { completed = true; }); return tx;
    });
    const fail = () => { throw Error('unexpected metadata values or full inventory'); };
    const spies = (['get', 'getAll', 'getAllKeys', 'openCursor'] as const).map(name => vi.spyOn(IDBObjectStore.prototype, name).mockImplementation(fail));
    const seek = vi.spyOn(IDBCursor.prototype, 'continue');
    try {
      expect(await store.metaNames('target:', 1)).toEqual({ names: ['target:one'], more: true });
      expect(completed).toBe(true); expect(spies.every(spy => spy.mock.calls.length === 0)).toBe(true);
      expect(seek.mock.calls).toEqual([['target:'], []]);
      observed.mockClear(); await expect(store.metaNames('target:', 0)).rejects.toThrow(TypeError); expect(observed).not.toHaveBeenCalled();
      await expect(store.metaNames('a'.repeat(257), 1)).rejects.toThrow(TypeError); expect(observed).not.toHaveBeenCalled();
    } finally { observed.mockRestore(); seek.mockRestore(); for (const spy of spies) spy.mockRestore(); await store.close(); }
  });

  it('rejects a native abort immediately after the terminal cursor callback rather than returning favorable names', async () => {
    const { IDBObjectStore } = await import('fake-indexeddb');
    const { vi } = await import('vitest');
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE });
    await store.commit({ meta: { 'target:one': 'opaque', 'target:two': 'opaque' } });
    const original = IDBObjectStore.prototype.openKeyCursor;
    let aborted = false;
    const cursor = vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor').mockImplementation(function (this: typeof IDBObjectStore.prototype, ...args: Parameters<typeof original>) {
      const request = original.apply(this, args);
      let handler: ((this: IDBRequest, event: Event) => unknown) | null = null;
      Object.defineProperty(request, 'onsuccess', { configurable: true, get: () => null,
        set: (value: typeof handler) => { handler = value; } });
      request.addEventListener('success', event => {
        const key = request.result?.key;
        handler?.call(request, event);
        if (key === 'target:two') { aborted = true; request.transaction!.abort(); }
      });
      return request;
    });
    try { await expect(store.metaNames('target:', 1)).rejects.toThrow(); expect(aborted).toBe(true); }
    finally { cursor.mockRestore(); await store.close(); }
  });
});


describe('read promises own their actual native transaction', () => {
  const HASH = 'cd'.repeat(32);
  const reads: [string, (store: Store) => Promise<unknown>][] = [
    ['events', store => store.events()], ['parked', store => store.parked()], ['outbox', store => store.outbox()],
    ['blob', store => store.blob(HASH)], ['blob hashes', store => store.blobHashes()],
    ['blob metadata', store => store.blobMetadata([HASH])], ['held blobs', store => store.blobsHeld([HASH])],
    ['whole inventory', store => store.readAll()], ['event barriers', store => store.deletedIds([HASH])],
    ['blob barriers', store => store.deletedBlobHashes([HASH])], ['barrier rows', store => store.deletedRows()],
    ['metadata value', store => store.meta('key')], ['metadata prefix', store => store.metaHasPrefix('key')],
    ['drafts', store => store.drafts()], ['fact metadata', store => store.factMetadataPage()],
    ['held facts', store => store.factIdsHeld([HASH])], ['metadata names', store => store.metaNames('key', 1)],
  ];
  function observe() {
    const transactions: { complete: boolean; aborted: boolean; tx: IDBTransaction }[] = [];
    const original = IDBDatabase.prototype.transaction;
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: typeof IDBDatabase.prototype, ...args: Parameters<typeof original>) {
      const tx = original.apply(this, args), entry = { complete: false, aborted: false, tx };
      tx.addEventListener('complete', () => { entry.complete = true; });
      tx.addEventListener('abort', () => { entry.aborted = true; });
      transactions.push(entry); return tx;
    });
    return { transactions, restore: () => spy.mockRestore() };
  }
  it.each(reads)('%s fulfills only after its own transaction completes', async (_name, read) => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE }), observation = observe();
    try {
      await read(store); expect(observation.transactions).toHaveLength(1);
      expect(observation.transactions[0]!.complete).toBe(true); expect(observation.transactions[0]!.aborted).toBe(false);
    } finally { observation.restore(); await store.close(); }
  });
  it('rejects an abort after the actual metadata request succeeds and waits for the abort event', async () => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE });
    await store.commit({ meta: { key: 'retained' } });
    const observation = observe(), original = IDBObjectStore.prototype.get; let requestSucceeded = false;
    const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: typeof IDBObjectStore.prototype, ...args: Parameters<typeof original>) {
      const request = original.apply(this, args);
      request.addEventListener('success', () => { requestSucceeded = true; this.transaction.abort(); }, { once: true }); return request;
    });
    try {
      const outcome = await store.meta('key').then(value => ({ kind: 'fulfilled', value }), error => ({ kind: 'rejected', error }));
      expect(requestSucceeded).toBe(true); expect(outcome.kind).toBe('rejected');
      expect(observation.transactions[0]!.aborted).toBe(true); expect(observation.transactions[0]!.complete).toBe(false);
    } finally { get.mockRestore(); observation.restore(); await store.close(); }
  });
  it('keeps a request rejection pending through the actual transaction abort event', async () => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE }), observation = observe();
    try {
      const pending = store.meta('key'); expect(observation.transactions).toHaveLength(1); observation.transactions[0]!.tx.abort();
      const outcome = await pending.then(() => 'fulfilled', () => 'rejected');
      expect(outcome).toBe('rejected'); expect(observation.transactions[0]!.aborted).toBe(true);
    } finally { observation.restore(); await store.close(); }
  });
  it('owns and retires its transaction after a synchronous native key error', async () => {
    const store = await openIdbStore({ factory: new IDBFactory(), devicePubkey: DEVICE }), observation = observe();
    try {
      const outcome = await store.meta(NaN as unknown as string).then(() => ({ name: 'fulfilled' }), error => error as Error);
      expect(outcome.name).toBe('DataError'); expect(observation.transactions).toHaveLength(1);
      expect(observation.transactions[0]!.complete || observation.transactions[0]!.aborted).toBe(true);
    } finally { observation.restore(); await store.close(); }
  });
});
