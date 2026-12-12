import { checkMetaNameRead, dbName, META, type DeletedRow, type MetaNamePage, type Store } from '../../core/store/store';
import { wireBytes } from '../../core/sync/record-wrap';
import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, DEVICE_SETUP_META_PREFIX, DEVICE_SETUP_PROOF_META_PREFIX, isSealedMetaName } from '../../core/keys/meta-seal';
import { DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS } from '../../core/sync/device-setup-metadata';
import { isCanonicalL } from '../../core/facts/order';

export type DeviceSetupExistingStoreView = Pick<Store, 'readAll' | 'deletedRows' | 'meta' | 'metaNames'> & { readonly nativeVersion: number };
export class DeviceSetupExistingStoreHeld extends Error {
  constructor(readonly reason: 'absent' | 'unsupported-schema' | 'retired' | 'scope-too-large') { super('Existing device setup Store: ' + reason); }
}
function held(reason: DeviceSetupExistingStoreHeld['reason']): never { throw new DeviceSetupExistingStoreHeld(reason); }

/** Native schema admission only, never ownership of an existing target or permission to migrate. */
function schema(db: IDBDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    if (![1, 2, 3].includes(db.version)) { reject(new DeviceSetupExistingStoreHeld('unsupported-schema')); return; }
    const definitions: [string, string | string[] | null, Record<string, string>][] = [
      ['events', 'id', { v: 'v', kind: 'kind', author: 'author' }], ['parked', 'id', { author: 'author' }], ['outbox', 'id', {}],
      ['blobs', 'sha256', {}], ['deleted', ['type', 'id'], {}], ['drafts', 'id', {}], ['meta', null, {}],
      ...(db.version >= 2 ? [['blob-meta', 'sha256', {}] as [string, string, Record<string, string>]] : []),
      ...(db.version >= 3 ? [['fact-meta', ['source', 'id'], {}] as [string, string[], Record<string, string>]] : []),
    ];
    if (db.objectStoreNames.length !== definitions.length || definitions.some(([name]) => !db.objectStoreNames.contains(name))) { reject(new DeviceSetupExistingStoreHeld('unsupported-schema')); return; }
    const tx = db.transaction(definitions.map(([name]) => name), 'readonly'); let failed = false, failure: unknown;
    tx.oncomplete = () => failed ? reject(failure) : resolve(); tx.onabort = () => reject(failed ? failure : tx.error ?? new DeviceSetupExistingStoreHeld('unsupported-schema'));
    try {
      for (const [name, key, indexes] of definitions) {
        const store = tx.objectStore(name);
        if (store.autoIncrement || JSON.stringify(store.keyPath) !== JSON.stringify(key) || store.indexNames.length !== Object.keys(indexes).length) held('unsupported-schema');
        for (const [id, path] of Object.entries(indexes)) { const index = store.index(id); if (index.unique || index.multiEntry || index.keyPath !== path) held('unsupported-schema'); }
      }
    } catch (error) { failed = true; failure = error; try { tx.abort(); } catch { /* own terminal settlement */ } }
  });
}
async function open(factory: IDBFactory, name: string, check: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    check(); const method = factory.open; check(); const request = method.call(factory, name); let temporary: IDBDatabase | null = null;
    request.onupgradeneeded = () => { temporary = request.result; request.transaction!.abort(); };
    request.onerror = () => { temporary?.close(); reject(temporary ? new DeviceSetupExistingStoreHeld('absent') : request.error ?? new DeviceSetupExistingStoreHeld('unsupported-schema')); };
    request.onsuccess = () => resolve(request.result);
  });
}

/** Read-only raw existing handle, held under the caller's actual native writer. No open fallback,
 * schema migration, ordinary loader or commit capability. The caller must authenticate whole
 * protected pending/profile/namespace ownership before any later migration or installation. */
export async function withExistingDeviceSetupStore<T>(args: {
  factory: IDBFactory; device: string; check(): void; work(view: DeviceSetupExistingStoreView): Promise<T>;
}): Promise<T> {
  args.check(); const factory = args.factory; args.check(); const device = args.device; args.check(); const work = args.work; args.check();
  return existingStore({ factory, device, check: () => args.check(), work: view => work.call(args, view) });
}

export type DeviceSetupExistingJournalStoreView = DeviceSetupExistingStoreView & {
  commitSetupMeta(meta: Readonly<Record<string, string | null>>, committed: () => void): Promise<void>;
};
/** Same existing handle, with an explicit reserved-setup-metadata-only mutation capability.
 * No migration or ordinary floor/event write is exposed. Actual target ownership is caller-owned. */
export async function withExistingDeviceSetupJournalStore<T>(args: {
  factory: IDBFactory; device: string; check(): void; work(view: DeviceSetupExistingJournalStoreView): Promise<T>;
}): Promise<T> {
  args.check(); const factory = args.factory; args.check(); const device = args.device; args.check(); const work = args.work; args.check();
  return existingStore({ factory, device, check: () => args.check(), work(view, commitSetupMeta) {
    const writable = Object.defineProperties(Object.create(null) as DeviceSetupExistingJournalStoreView, Object.getOwnPropertyDescriptors(view));
    Object.defineProperty(writable, 'commitSetupMeta', { value: commitSetupMeta, enumerable: true });
    return work.call(args, Object.freeze(writable));
  } });
}

export type DeviceSetupExistingCompletionStoreView = DeviceSetupExistingStoreView & {
  commitSetupCompletion(meta: Readonly<Record<string, string>>, committed: () => void): Promise<void>;
};
/** Atomic reserved journal/proof additions plus the exact seven ordinary completion floors.
 * No migration, index rewrite, deletion, event mutation or profile/ready authority is exposed. */
export async function withExistingDeviceSetupCompletionStore<T>(args: {
  factory: IDBFactory; device: string; check(): void; work(view: DeviceSetupExistingCompletionStoreView): Promise<T>;
}): Promise<T> {
  args.check(); const factory = args.factory; args.check(); const device = args.device; args.check(); const work = args.work; args.check();
  return existingStore({ factory, device, check: () => args.check(), work(view, _reserved, commitSetupCompletion) {
    const writable = Object.defineProperties(Object.create(null) as DeviceSetupExistingCompletionStoreView, Object.getOwnPropertyDescriptors(view));
    Object.defineProperty(writable, 'commitSetupCompletion', { value: commitSetupCompletion, enumerable: true });
    return work.call(args, Object.freeze(writable));
  } });
}

async function existingStore<T>(args: {
  factory: IDBFactory; device: string; check(): void;
  work(view: DeviceSetupExistingStoreView, commitSetupMeta: DeviceSetupExistingJournalStoreView['commitSetupMeta'], commitSetupCompletion: DeviceSetupExistingCompletionStoreView['commitSetupCompletion']): Promise<T>;
}): Promise<T> {
  let db: IDBDatabase | null = null, active = false, changed = false, failed = false, failure: unknown, value!: T;
  const pending = new Set<Promise<unknown>>(), latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const check = (): void => { args.check(); if (failed) throw failure; if (changed) held('retired'); };
  const current = (): void => { check(); if (!active) held('retired'); };
  function track<R>(start: () => Promise<R>): Promise<R> {
    let yes!: (value: R) => void, no!: (error: unknown) => void;
    const operation = new Promise<R>((resolve, reject) => { yes = resolve; no = reject; }); pending.add(operation);
    void operation.then(() => pending.delete(operation), error => { latch(error); pending.delete(operation); });
    try { current(); start().then(yes, no); } catch (error) { no(error); }
    return operation.then(result => { current(); return result; }).catch(error => { throw latch(error); });
  }
  function read<R>(names: string[], start: (tx: IDBTransaction, fail: (error: unknown) => void) => () => R): Promise<R> {
    return track(() => new Promise((resolve, reject) => {
      current(); const tx = db!.transaction(names, 'readonly'); let broken = false, error: unknown, result: (() => R) | null = null;
      const fail = (caught: unknown): void => { if (!broken) { broken = true; error = caught; } try { tx.abort(); } catch { /* own actual terminal */ } };
      tx.oncomplete = () => { if (broken) reject(error); else { try { resolve(result!()); } catch (caught) { reject(caught); } } };
      tx.onabort = () => reject(broken ? error : tx.error ?? new DeviceSetupExistingStoreHeld('unsupported-schema'));
      try { result = start(tx, fail); } catch (caught) { fail(caught); }
    }));
  }
  function scan(tx: IDBTransaction, name: string, keys: boolean, accept: (value: unknown) => void, fail: (error: unknown) => void): void {
    const request = keys ? tx.objectStore(name).openKeyCursor() : tx.objectStore(name).openCursor(); let count = 0;
    request.onsuccess = () => { try { current(); const cursor = request.result; if (!cursor) return; if (++count > 16384) held('scope-too-large'); accept(keys ? cursor.key : (cursor as IDBCursorWithValue).value); cursor.continue(); } catch (error) { fail(error); } };
  }
  const view: DeviceSetupExistingStoreView = Object.freeze({
    get nativeVersion() { current(); return db!.version; },
    readAll() {
      return read(['events', 'parked', 'outbox', 'blobs'], (tx, fail) => {
        const rows: Awaited<ReturnType<Store['readAll']>> = { events: [], parked: [], outbox: [], blobHashes: [] }; let count = 0, bytes = 0;
        for (const name of ['events', 'parked'] as const) scan(tx, name, false, value => {
          if (++count > 16384 || !value || typeof value !== 'object' || typeof (value as { wire?: unknown }).wire !== 'string') held('scope-too-large');
          const wire = (value as { wire: string }).wire; if (wire.length > 32 * 1024 * 1024 || (bytes += wireBytes(wire)) > 32 * 1024 * 1024) held('scope-too-large');
          rows[name].push(value as never);
        }, fail);
        scan(tx, 'outbox', false, value => { const text = JSON.stringify(value); if (typeof text !== 'string' || (bytes += wireBytes(text)) > 32 * 1024 * 1024) held('scope-too-large'); rows.outbox.push(value as never); }, fail);
        scan(tx, 'blobs', true, value => { if (typeof value !== 'string') held('unsupported-schema'); rows.blobHashes.push(value); }, fail);
        return () => rows;
      });
    },
    deletedRows(author?: string) { return read(['deleted'], (tx, fail) => { const rows: DeletedRow[] = []; scan(tx, 'deleted', false, value => { if (author === undefined || (value as DeletedRow).author === author) rows.push(value as DeletedRow); }, fail); return () => rows; }); },
    meta(name: string) {
      try { current(); if (typeof name !== 'string' || name.length > 256) held('unsupported-schema'); } catch (error) { return Promise.reject(latch(error)); }
      return read(['meta'], (tx) => { const request = tx.objectStore('meta').get(name) as IDBRequest<unknown>; return () => { const value = request.result; if (value !== undefined && typeof value !== 'string') held('unsupported-schema'); return value ?? null; }; }); },
    metaNames(prefix: string, limit: number) {
      try { current(); checkMetaNameRead(prefix, limit); } catch (error) { return Promise.reject(latch(error)); }
      return read(['meta'], (tx, fail) => {
        const page: MetaNamePage = { names: [], more: false }, request = tx.objectStore('meta').openKeyCursor(); let sought = false;
        request.onsuccess = () => { try {
          current(); const cursor = request.result; if (!cursor) return;
          const before = args.factory.cmp(cursor.key, prefix) < 0; current();
          if (!sought && before) { sought = true; cursor.continue(prefix); return; }
          if (typeof cursor.key !== 'string' || !cursor.key.startsWith(prefix)) return;
          if (cursor.key.length > 256) held('scope-too-large'); if (page.names.length === limit) { page.more = true; return; }
          page.names.push(cursor.key); cursor.continue();
        } catch (error) { fail(error); } };
        return () => page;
      });
    },
  });
  function commitMetadata(input: Readonly<Record<string, string | null>>, committed: () => void, completing: boolean): Promise<void> {
    const captured: [string, string | null][] = [];
    try {
      current(); if (!input || typeof input !== 'object') held('unsupported-schema');
      const prototype = Object.getPrototypeOf(input); current();
      if (prototype !== null && prototype !== Object.prototype || db!.version !== 3 || typeof committed !== 'function' || Object.getOwnPropertySymbols(input).length) held('unsupported-schema');
      const required = new Set<string>([META.anchor, META.counter, META.familyId, META.highWater, META.metaLock, META.mode, META.records]);
      let bytes = 0, visits = 0, journals = 0, proofs = 0;
      for (const name in input) {
        current(); if (++visits > 8192) held('scope-too-large');
        if (!Object.hasOwn(input, name)) continue; current();
        if (captured.length >= 8192 || name.length > 256) held('scope-too-large');
        const property = Object.getOwnPropertyDescriptor(input, name); current();
        if (!property) held('unsupported-schema');
        const setup = name.startsWith(DEVICE_SETUP_META_PREFIX) && isSealedMetaName(name), floor = completing && required.has(name);
        if (!setup && !floor || !property.enumerable || !Object.hasOwn(property, 'value')) held('unsupported-schema');
        const value: unknown = property.value;
        if (value !== null && typeof value !== 'string') held('unsupported-schema');
        if (completing && (value === null || name === DEVICE_SETUP_INDEX_META_NAME)) held('unsupported-schema');
        const maximum = floor && name === META.records ? 12 * 1024 * 1024 : floor && name === META.metaLock ? 4096 : DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS;
        if (typeof value === 'string' && value.length > maximum) held('scope-too-large');
        if (floor) {
          if (typeof value !== 'string' || name === META.counter && value !== '0' || name === META.mode && value !== '2' || name === META.highWater && !isCanonicalL(value)) held('unsupported-schema');
          required.delete(name);
        } else if (completing) {
          if (name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX)) journals++;
          else if (name.startsWith(DEVICE_SETUP_PROOF_META_PREFIX)) proofs++;
          else held('unsupported-schema');
        }
        bytes += wireBytes(name) + (typeof value === 'string' ? wireBytes(value) : 0); if (bytes > 32 * 1024 * 1024) held('scope-too-large');
        captured.push([name, value as string | null]);
      }
      if (completing && (required.size || journals !== 1 || proofs < 1)) held('unsupported-schema');
      current();
    } catch (error) { return Promise.reject(latch(error)); }
    return track(() => new Promise<void>((resolve, reject) => {
      current(); const tx = db!.transaction(['meta'], 'readwrite'); let broken = false, failure: unknown;
      tx.oncomplete = () => { if (broken) reject(failure); else { try { committed(); resolve(); } catch (error) { reject(error); } } };
      tx.onabort = () => reject(broken ? failure : tx.error ?? new DeviceSetupExistingStoreHeld('unsupported-schema'));
      try { const store = tx.objectStore('meta'); for (const [name, value] of captured) { current(); if (value === null) store.delete(name); else store.put(value, name); } }
      catch (error) { broken = true; failure = error; try { tx.abort(); } catch { /* retain actual terminal ownership */ } }
    }));
  }
  const commitSetupMeta: DeviceSetupExistingJournalStoreView['commitSetupMeta'] = (meta, committed) => commitMetadata(meta, committed, false);
  const commitSetupCompletion: DeviceSetupExistingCompletionStoreView['commitSetupCompletion'] = (meta, committed) => commitMetadata(meta, committed, true);
  try {
    check(); if (typeof args.device !== 'string' || !/^[0-9a-f]{64}$/.test(args.device)) held('unsupported-schema');
    db = await open(args.factory, dbName(args.device), check); db.onversionchange = () => { changed = true; db?.close(); }; check();
    await schema(db); check(); active = true;
    try { value = await args.work(view, commitSetupMeta, commitSetupCompletion); } finally { active = false; }
  } catch (error) { latch(error); }
  finally { active = false; while (pending.size) await Promise.allSettled([...pending]); if (!failed) { try { check(); } catch (error) { latch(error); } } db?.close(); }
  if (failed) throw failure; return value;
}
