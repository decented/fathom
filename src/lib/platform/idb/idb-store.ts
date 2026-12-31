import { checkMetaNameRead, mustReachDisk, type MetaNamePage, blobMetadataOf, dbName, META, SCHEMA_VERSION, type BlobMetadata, type BarrierKey, type BlobRow, type CommitOptions, type DeletedRow, type DraftRow, type EventRow, type OutboxRow, type ParkedRow, type Store, type StoreTestHooks, type Write } from '../../core/store/store';
import { planOutboxV2, readStoreSchema } from '../../core/store/outbox-migration';
import { captureFactIds, captureFactPageOptions, captureFactWrite, checkedFactMetadata, checkedFactRevision, FactMetadataError, factMetadataOf, incrementFactRevision, type FactMetadata, type FactMetadataKey, type FactMetadataPage } from '../../core/store/fact-metadata';
import { stepAside } from './step-aside';

// IndexedDB implementation of the Store port (spec 05 §4). The factory is a parameter; the `indexedDB` global is never used.

/** Object stores and their key paths (spec 05 §4 table). `meta` has out-of-line keys; `drafts` holds device-local drafts (07 §7). */
const STORES = ['events', 'parked', 'outbox', 'blobs', 'blob-meta', 'fact-meta', 'deleted', 'drafts', 'meta'] as const;
type StoreName = (typeof STORES)[number];
const FACT_REVISION_KEY = ['state', 'revision'];

function factRevisionOf(raw: unknown): number {
  if (!raw || typeof raw !== 'object') throw new FactMetadataError('corrupt-index');
  const row = raw as { source?: unknown; id?: unknown; value?: unknown };
  if (row.source !== 'state' || row.id !== 'revision') throw new FactMetadataError('corrupt-index');
  return checkedFactRevision(row.value);
}

/** A stored blob row is rewritten as an exact-length copy: structured clone of a Uint8Array keeps its WHOLE backing buffer. */
function exactBlob(r: BlobRow): BlobRow {
  return { ...r, bytes: r.bytes.slice() };
}

/** A draft rewritten with exact-length copies, for the same structured-clone reason as `exactBlob`. */
function exactDraft(r: DraftRow): DraftRow {
  return { ...r, iv: r.iv.slice(), data: r.data.slice() };
}

/** Resolves when the transaction has committed (durable), not merely when its requests have run. */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/** Own the native transaction through completion or abort, even after a
 * request/setup failure. Attach terminal observation before dispatching requests. */
async function transactionResult<T>(tx: IDBTransaction, start: () => Promise<T>): Promise<T> {
  const done = committed(tx);
  let result: Promise<T>;
  try { result = start(); }
  catch (error) {
    result = Promise.reject(error);
    try { tx.abort(); } catch { /* The terminal observer still owns an already finishing transaction. */ }
  }
  const [value, terminal] = await Promise.allSettled([result, done]);
  if (value.status === 'rejected') throw value.reason;
  if (terminal.status === 'rejected') throw terminal.reason;
  return value.value;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

function upgrade(db: IDBDatabase, tx: IDBTransaction, oldVersion: number, failed: (e: unknown) => void): void {
  // Each schema version adds its own step, guarded by oldVersion, so a future version can migrate from any earlier one.
  if (oldVersion < 1) createV1(db);
  if (oldVersion < 2) {
    const metadata = db.createObjectStore('blob-meta', { keyPath: 'sha256' });
    // Requests remain inside the existing versionchange transaction. A failure rolls back keys, receipts and marker together.
    const schema = tx.objectStore('meta').get(META.schema);
    const queue = tx.objectStore('outbox').getAll();
    let schemaRead = false, queueRead = false;
    const migrate = (): void => {
      if (!schemaRead || !queueRead) return;
      try {
        const write = planOutboxV2(schema.result ?? null, queue.result);
        const outbox = tx.objectStore('outbox');
        for (const id of write.outbox?.del ?? []) outbox.delete(id);
        for (const row of write.outbox?.put ?? []) outbox.put(row);
        // The queue transform and current schema marker share the whole upgrade transaction.
        tx.objectStore('meta').put(String(SCHEMA_VERSION), META.schema);
        // Backfill one blob at a time: never getAll() the ciphertext payloads.
        const cursor = tx.objectStore('blobs').openCursor();
        cursor.onsuccess = () => {
          try {
            const current = cursor.result;
            if (!current) return;
            metadata.put(blobMetadataOf(current.value as BlobRow));
            current.continue();
          } catch (e) { failed(e); }
        };
      } catch (e) { failed(e); }
    };
    schema.onsuccess = () => { schemaRead = true; migrate(); };
    queue.onsuccess = () => { queueRead = true; migrate(); };
  }
  if (oldVersion < 3) {
    const metadata = db.createObjectStore('fact-meta', { keyPath: ['source', 'id'] });
    const schema = tx.objectStore('meta').get(META.schema);
    const queue = oldVersion >= 2 ? tx.objectStore('outbox').getAll() : null;
    let schemaRead = false, queueRead = queue === null;
    const migrateFacts = () => {
      if (!schemaRead || !queueRead) return;
      try {
        readStoreSchema(schema.result ?? null);
        if (queue) {
          const write = planOutboxV2(schema.result ?? null, queue.result), outbox = tx.objectStore('outbox');
          for (const id of write.outbox?.del ?? []) outbox.delete(id);
          for (const row of write.outbox?.put ?? []) outbox.put(row);
        }
        metadata.put({ source: 'state', id: 'revision', value: 0 });
        tx.objectStore('meta').put(String(SCHEMA_VERSION), META.schema);
        for (const source of ['events', 'parked'] as const) {
          const cursor = tx.objectStore(source).openCursor();
          cursor.onsuccess = () => {
            try {
              const current = cursor.result; if (!current) return;
              const row = factMetadataOf(source, current.value as EventRow | ParkedRow);
              if (row) metadata.put(row);
              current.continue();
            } catch (error) { failed(error); }
          };
        }
      } catch (error) { failed(error); }
    };
    schema.onsuccess = () => { schemaRead = true; migrateFacts(); };
    if (queue) queue.onsuccess = () => { queueRead = true; migrateFacts(); };
  }
}

/** Canonical native v1 schema, also used by the target's fresh-only namespace claim. */
export function createV1(db: IDBDatabase): void {
  // Spec 05 §4: version 1 object stores, with the indexes on events (v, kind, author) and parked (author).
  const events = db.createObjectStore('events', { keyPath: 'id' });
  events.createIndex('v', 'v');
  events.createIndex('kind', 'kind');
  events.createIndex('author', 'author');
  db.createObjectStore('parked', { keyPath: 'id' }).createIndex('author', 'author');
  db.createObjectStore('outbox', { keyPath: 'id' });
  db.createObjectStore('blobs', { keyPath: 'sha256' });
  // spec 05 §7: event ids and blob hashes are separate key spaces, so a row is keyed by its type and id together.
  db.createObjectStore('deleted', { keyPath: ['type', 'id'] });
  db.createObjectStore('drafts', { keyPath: 'id' });
  db.createObjectStore('meta');
}

function openDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(name, SCHEMA_VERSION);
    let migrationError: unknown;
    open.onupgradeneeded = (e) => {
      const tx = open.transaction!;
      const fail = (error: unknown): void => { migrationError ??= error; try { tx.abort(); } catch { /* already aborting */ } };
      try { upgrade(open.result, tx, e.oldVersion, fail); } catch (error) { fail(error); }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(migrationError ?? open.error ?? new Error('IndexedDB open failed'));
    // `blocked` only means another connection hasn't closed yet; the open can still succeed once it does (our own
    // connections close on versionchange). Rejecting here would leave an orphaned connection if it later succeeds, so
    // we wait: onsuccess or onerror settles the promise.
  });
}

/**
 * `onVersionChange`: another connection (a newer tab) wants to upgrade or delete the database. It is awaited before this connection closes, so a caller can
 * save what is in flight first and tell the person (spec 14 §7); the connection closes whether or not it settles in `VERSION_CHANGE_GRACE_MS` (step-aside.ts).
 */
export async function openIdbStore(args: { factory: IDBFactory; devicePubkey: string; hooks?: StoreTestHooks; onVersionChange?: () => void | Promise<void> }): Promise<Store> {
  const hooks = args.hooks ?? {};
  const db = await openDb(args.factory, dbName(args.devicePubkey));
  // Another connection wants to upgrade or delete the database: say so, then step aside.
  db.onversionchange = () => void stepAside(db, args.onVersionChange);

  async function readStore<T>(store: StoreName): Promise<T[]> {
    const tx = db.transaction(store, 'readonly');
    return transactionResult(tx, () => req(tx.objectStore(store).getAll() as IDBRequest<T[]>));
  }

  // spec 05 §7: key-only lookups in one key space of `deleted`; a row of the other type with the same value doesn't count.
  async function barred(type: DeletedRow['type'], ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    if (ids.length === 0) return found;
    const tx = db.transaction('deleted', 'readonly');
    const counts = await transactionResult(tx, () => {
      const os = tx.objectStore('deleted');
      return Promise.all(ids.map((id) => req(os.count([type, id]))));
    });
    ids.forEach((id, i) => {
      if (counts[i]) found.add(id);
    });
    return found;
  }

  return {
    commit(w: Write, options?: CommitOptions): Promise<void> {
      let captured: Write;
      try { captured = captureFactWrite(w); } catch (error) { return Promise.reject(error); }
      const original = w;
      w = captured;
      const strict = options?.durability === 'strict' || mustReachDisk(w);
      // Spec 05 §4: writes that belong together commit in one transaction over every store they touch.
      const touched = new Set<StoreName>();
      if (w.events && ((w.events.put?.length ?? 0) > 0 || (w.events.del?.length ?? 0) > 0)) touched.add('events');
      if (w.parked && ((w.parked.put?.length ?? 0) > 0 || (w.parked.del?.length ?? 0) > 0)) touched.add('parked');
      if (w.outbox && ((w.outbox.put?.length ?? 0) > 0 || (w.outbox.del?.length ?? 0) > 0)) touched.add('outbox');
      if (w.blobs && ((w.blobs.put?.length ?? 0) > 0 || (w.blobs.del?.length ?? 0) > 0)) { touched.add('blobs'); touched.add('blob-meta'); }
      if (w.deleted && ((w.deleted.put?.length ?? 0) > 0 || (w.deleted.del?.length ?? 0) > 0)) touched.add('deleted');
      if (w.meta && Object.keys(w.meta).length > 0) touched.add('meta');
      const factChanged = touched.has('events') || touched.has('parked') || touched.has('deleted');
      if (factChanged) touched.add('fact-meta');
      if (touched.size === 0) {
        try {
          hooks.beforeComplete?.(original);
          return Promise.resolve();
        } catch (e) {
          return Promise.reject(e);
        }
      }
      return new Promise<void>((resolve, reject) => {
        const tx = strict ? db.transaction([...touched], 'readwrite', { durability: 'strict' }) : db.transaction([...touched], 'readwrite');
        let failure: unknown;
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failure ?? tx.error ?? new Error('IndexedDB transaction aborted'));
        tx.onerror = () => {
          failure ??= tx.error;
        };
        // The hook must run after every write has been applied (not just queued) so an abort proves a real rollback:
        // count the requests and run it from the last one's onsuccess, while the transaction is still active.
        let pending = 0;
        let queued = false;
        const track = (r: IDBRequest, success?: () => void): void => {
          pending++;
          r.onsuccess = () => {
            try {
              success?.();
              pending--;
              if (queued && pending === 0) finish();
            } catch (error) { failure = error; try { tx.abort(); } catch { reject(error); } }
          };
        };
        const finish = (): void => {
          try {
            // Spec 05 §4 all or nothing: a throw here aborts the transaction and nothing is kept.
            hooks.beforeComplete?.(original);
          } catch (e) {
            failure = e;
            try {
              tx.abort();
            } catch {
              // Already finished or aborting; onabort rejects if it will, otherwise settle here.
              reject(e);
            }
          }
        };
        try {
          // Deletes before puts, so a put of a deleted key in the same write wins.
          if (factChanged) {
            const metadata = tx.objectStore('fact-meta');
            const revision = metadata.get(FACT_REVISION_KEY);
            track(revision, () => track(metadata.put({ source: 'state', id: 'revision', value: incrementFactRevision(factRevisionOf(revision.result)) })));
            for (const source of ['events', 'parked'] as const) {
              const part = w[source];
              for (const id of part?.del ?? []) track(metadata.delete([source, id]));
              for (const row of part?.put ?? []) {
                const derived = factMetadataOf(source, row);
                track(derived ? metadata.put(derived) : metadata.delete([source, row.id]));
              }
            }
          }
          const apply = <T, D = string>(name: StoreName, put: readonly T[] | undefined, del: readonly D[] | undefined, prep: (r: T) => T = (r) => r, delKey: (d: D) => IDBValidKey = (d) => d as IDBValidKey): void => {
            if (!put?.length && !del?.length) return;
            const os = tx.objectStore(name);
            for (const d of del ?? []) track(os.delete(delKey(d)));
            for (const row of put ?? []) track(os.put(prep(row)));
          };
          apply<EventRow>('events', w.events?.put, w.events?.del);
          apply<ParkedRow>('parked', w.parked?.put, w.parked?.del);
          apply<OutboxRow>('outbox', w.outbox?.put, w.outbox?.del);
          apply<BlobRow>('blobs', w.blobs?.put, w.blobs?.del, exactBlob);
          apply<BlobMetadata>('blob-meta', w.blobs?.put?.map(blobMetadataOf), w.blobs?.del);
          apply<DeletedRow, BarrierKey>('deleted', w.deleted?.put, w.deleted?.del, undefined, (k) => [k.type, k.id]);
          if (touched.has('meta')) {
            const os = tx.objectStore('meta');
            for (const [k, v] of Object.entries(w.meta ?? {})) {
              track(v === null ? os.delete(k) : os.put(v, k));
            }
          }
          queued = true;
        } catch (e) {
          failure = e;
          try {
            tx.abort();
          } catch {
            // Already finished or aborting; onabort rejects.
            reject(e);
          }
        }
      });
    },
    events: () => readStore<EventRow>('events'),
    parked: () => readStore<ParkedRow>('parked'),
    async factMetadataPage(input) {
      const { after, limit } = captureFactPageOptions(input);
      const tx = db.transaction(['fact-meta', 'deleted'], 'readonly');
      const done = committed(tx);
      const os = tx.objectStore('fact-meta'), barriers = tx.objectStore('deleted');
      const revision = req(os.get(FACT_REVISION_KEY)).then(factRevisionOf);
      const rows: FactMetadataPage['rows'] = [];
      let continuation: FactMetadataKey | null = null;
      const found = new Promise<void>((resolve, reject) => {
        const request = os.openCursor();
        let sought = false, seenState = false;
        request.onerror = () => reject(request.error ?? new FactMetadataError('corrupt-index'));
        request.onsuccess = () => {
          try {
            const cursor = request.result; if (!cursor) { resolve(); return; }
            if (seenState) throw new FactMetadataError('corrupt-index');
            if (after) {
              const order = args.factory.cmp(cursor.key, [after.source, after.id]);
              if (!sought && order < 0) { sought = true; cursor.continue([after.source, after.id]); return; }
              if (order === 0) { sought = true; cursor.continue(); return; }
            }
            const row = cursor.value as FactMetadata;
            if (row.source !== 'events' && row.source !== 'parked') {
              if (args.factory.cmp(cursor.key, FACT_REVISION_KEY) !== 0) throw new FactMetadataError('corrupt-index');
              factRevisionOf(row); seenState = true; cursor.continue(); return;
            }
            const owned = checkedFactMetadata(row);
            if (rows.length === limit) {
              const last = rows.at(-1)!; continuation = { source: last.source, id: last.id }; resolve(); return;
            }
            const blocked = barriers.count(['event', row.id]);
            blocked.onerror = () => reject(blocked.error ?? new FactMetadataError('corrupt-index'));
            blocked.onsuccess = () => {
              try { rows.push({ ...owned, barred: blocked.result > 0 }); cursor.continue(); }
              catch (error) { reject(error); }
            };
          } catch (error) { reject(error); }
        };
      });
      const outcomes = await Promise.allSettled([found, revision, done]);
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
      return { rows, after: continuation, revision: (outcomes[1] as PromiseFulfilledResult<number>).value };
    },
    async factIdsHeld(input) {
      const ids = captureFactIds(input);
      const tx = db.transaction(['fact-meta', 'deleted'], 'readonly'), done = committed(tx);
      const os = tx.objectStore('fact-meta'), barriers = tx.objectStore('deleted');
      const revision = req(os.get(FACT_REVISION_KEY)).then(factRevisionOf);
      const selected = Promise.all(ids.map(async id => {
        const [event, parked, barred] = await Promise.all([req(os.get(['events', id])), req(os.get(['parked', id])), req(barriers.count(['event', id]))]);
        if (event !== undefined) { const row = checkedFactMetadata(event); if (row.source !== 'events' || row.id !== id) throw new FactMetadataError('corrupt-index'); }
        if (parked !== undefined) { const row = checkedFactMetadata(parked); if (row.source !== 'parked' || row.id !== id) throw new FactMetadataError('corrupt-index'); }
        return !barred && (event !== undefined || parked !== undefined) ? id : null;
      }));
      const outcomes = await Promise.allSettled([selected, revision, done]);
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
      return { ids: new Set((outcomes[0] as PromiseFulfilledResult<(string | null)[]>).value.filter((id): id is string => id !== null)), revision: (outcomes[1] as PromiseFulfilledResult<number>).value };
    },
    outbox: () => readStore<OutboxRow>('outbox'),
    async blobMetadata(hashes) {
      if (hashes.length === 0) return [];
      const tx = db.transaction('blob-meta', 'readonly');
      const rows = await transactionResult(tx, () => {
        const os = tx.objectStore('blob-meta');
        return Promise.all([...new Set(hashes)].sort().map((hash) => req(os.get(hash)) as Promise<BlobMetadata | undefined>));
      });
      return rows.flatMap((row) => row ? [{ ...row, servers: { ...row.servers } }] : []);
    },
    async blob(sha256) {
      const tx = db.transaction('blobs', 'readonly');
      const row = await transactionResult(tx, () => req(tx.objectStore('blobs').get(sha256)) as Promise<BlobRow | undefined>);
      return row ? exactBlob(row) : null;
    },
    async readAll() {
      // One read transaction over the four stores: a snapshot no commit can land inside.
      const tx = db.transaction(['events', 'parked', 'outbox', 'blobs'], 'readonly');
      const [events, parked, outbox, blobHashes] = await transactionResult(tx, () => Promise.all([
        req(tx.objectStore('events').getAll() as IDBRequest<EventRow[]>),
        req(tx.objectStore('parked').getAll() as IDBRequest<ParkedRow[]>),
        req(tx.objectStore('outbox').getAll() as IDBRequest<OutboxRow[]>),
        req(tx.objectStore('blobs').getAllKeys() as IDBRequest<string[]>),
      ]));
      return { events, parked, outbox, blobHashes: blobHashes.slice().sort() };
    },
    async blobHashes() {
      const tx = db.transaction('blobs', 'readonly');
      return (await transactionResult(tx, () => req(tx.objectStore('blobs').getAllKeys()) as Promise<string[]>)).slice().sort();
    },
    async blobsHeld(hashes) {
      // Key-only lookups (`count`), so no blob's bytes are read.
      const found = new Set<string>();
      if (hashes.length === 0) return found;
      const tx = db.transaction('blobs', 'readonly');
      const counts = await transactionResult(tx, () => {
        const os = tx.objectStore('blobs');
        return Promise.all(hashes.map((h) => req(os.count(h))));
      });
      hashes.forEach((h, i) => {
        if (counts[i]) found.add(h);
      });
      return found;
    },
    deletedIds: (ids) => barred('event', ids),
    deletedBlobHashes: (hashes) => barred('blob', hashes),
    async deletedRows(author) {
      // A full scan is fine: `deleted` is small and only read when building a batch.
      const rows = await readStore<DeletedRow>('deleted');
      return rows.filter((r) => author === undefined || r.author === author);
    },
    async meta(key) {
      const tx = db.transaction('meta', 'readonly');
      return (await transactionResult(tx, () => req(tx.objectStore('meta').get(key)) as Promise<string | undefined>)) ?? null;
    },
    async metaHasPrefix(prefix) {
      if (typeof prefix !== 'string') throw new TypeError('metadata prefix must be a string');
      const tx = db.transaction('meta', 'readonly');
      return transactionResult(tx, () => new Promise<boolean>((resolve, reject) => {
        const os = tx.objectStore('meta');
        // Seek once if the initial key precedes the prefix. This is a lower-bound
        // lookup without a global IDBKeyRange or any values/payloads being read.
        const request = os.openKeyCursor();
        let sought = false;
        request.onerror = () => reject(request.error ?? new Error('IndexedDB key lookup failed'));
        request.onsuccess = () => {
          try {
            const cursor = request.result;
            if (!cursor) { resolve(false); return; }
            if (!sought && args.factory.cmp(cursor.key, prefix) < 0) { sought = true; cursor.continue(prefix); return; }
            resolve(typeof cursor.key === 'string' && cursor.key.startsWith(prefix));
          } catch (error) { reject(error); }
        };
      }));
    },
    async metaNames(prefix, limit) {
      checkMetaNameRead(prefix, limit);
      const tx = db.transaction('meta', 'readonly'), os = tx.objectStore('meta');
      const done = committed(tx);
      const scan = new Promise<MetaNamePage>((resolve, reject) => {
        // Seek once to the first eligible key, then stop at the first nonmatching key.
        // No prefix+U+FFFF upper bound: suffixes may contain U+FFFF and surrogate code units.
        const request = os.openKeyCursor();
        const names: string[] = []; let sought = false;
        request.onerror = () => reject(request.error ?? new Error('IndexedDB metadata name read failed'));
        request.onsuccess = () => {
          try {
            const cursor = request.result;
            if (!cursor) { resolve({ names, more: false }); return; }
            if (!sought && args.factory.cmp(cursor.key, prefix) < 0) { sought = true; cursor.continue(prefix); return; }
            if (typeof cursor.key !== 'string' || !cursor.key.startsWith(prefix)) { resolve({ names, more: false }); return; }
            if (cursor.key.length > 256) throw new RangeError('metadata name too long');
            if (names.length === limit) { resolve({ names, more: true }); return; }
            names.push(cursor.key); cursor.continue();
          } catch (error) { reject(error); }
        };
      });
      try { const [page] = await Promise.all([scan, done]); return page; }
      catch (error) { await Promise.allSettled([scan, done]); throw error; }
    },
    async draftIds() {
      const tx = db.transaction('drafts', 'readonly');
      return transactionResult(tx, () => req(tx.objectStore('drafts').getAllKeys() as IDBRequest<string[]>));
    },
    async drafts(include) {
      if (!include) return (await readStore<DraftRow>('drafts')).map(exactDraft);
      // A list may be a few lines of text alongside several videos. Fetch selected rows while the key
      // request's transaction is still active, so a concurrent save cannot split text from its media.
      const tx = db.transaction('drafts', 'readonly');
      const rows = await transactionResult(tx, () => new Promise<DraftRow[]>((resolve, reject) => {
        const drafts = tx.objectStore('drafts');
        const keys = drafts.getAllKeys();
        keys.onerror = () => reject(keys.error ?? new Error('Draft key read failed'));
        keys.onsuccess = () => {
          try {
            const selected = keys.result.filter((id): id is string => typeof id === 'string' && include(id));
            const reads = selected.map((id) => drafts.get(id) as IDBRequest<DraftRow>);
            resolve(Promise.all(reads.map((request) => req(request))));
          } catch (error) { reject(error); }
        };
      }));
      return rows.map(exactDraft);
    },
    async putDraft(row) {
      const tx = db.transaction('drafts', 'readwrite');
      tx.objectStore('drafts').put(exactDraft(row));
      await committed(tx);
    },
    async deleteDraft(id, related = []) {
      const tx = db.transaction('drafts', 'readwrite');
      // Queue every deletion before yielding. A synchronous failure on the last key must abort the earlier requests too.
      await transactionResult(tx, () => {
        const drafts = tx.objectStore('drafts');
        drafts.delete(id);
        for (const key of related) drafts.delete(key);
        return Promise.resolve();
      });
    },
    async close() {
      db.close();
    },
  };
}
