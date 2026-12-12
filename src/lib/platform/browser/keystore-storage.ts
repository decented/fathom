import type { GraceKeyRecord, KeystoreStorage } from 'keystore-kit';

// Fathom's own KeystoreStorage for keystore-kit (spec 14 §3, 15 §4; M2 plan decision 2). keystore-kit's browserStorage() keeps ONE grace
// key under a fixed key in the shared IndexedDB database 'keystore-kit', so every namespace would share a grace slot. This keeps one per
// namespace (a second object store in `fathom-keys`), and refuses string slots outside the namespace.

/** The string half of a KeystoreStorage: `localStorage` in the browser, a Map in tests. */
export interface StringSlots {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** One namespace's grace key: a non-extractable AES-GCM handle plus the secret wrapped under it. */
export interface GraceSlot {
  save(record: GraceKeyRecord): Promise<void>;
  get(): Promise<GraceKeyRecord | null>;
  clear(): Promise<void>;
}

/** Grace slots by namespace, with native persistence and lightweight in-memory test implementations. */
export interface ExistingGraceSlots {
  /** Existing handle only: never open, upgrade, create, repair or clear wrapping storage. */
  getExisting(namespace: string, db: IDBDatabase): Promise<GraceKeyRecord | null>;
}

export interface GraceSlots {
  slot(namespace: string): GraceSlot;
}

/** In-memory grace slots for Node tests: the CryptoKey is held by reference and never serialised. */
export function memoryGraceSlots(): GraceSlots & ExistingGraceSlots {
  const records = new Map<string, GraceKeyRecord>();
  return {
    async getExisting(namespace) { return records.get(namespace) ?? null; },
    slot(namespace) {
      return {
        async save(record) {
          records.set(namespace, record);
        },
        async get() {
          return records.get(namespace) ?? null;
        },
        async clear() {
          records.delete(namespace);
        },
      };
    },
  };
}

/** The IndexedDB database of the KeyStore (14 §3): sealed `values` of every profile, and keystore-kit's `grace` keys by namespace. */
export const KEYS_DB = 'fathom-keys';
export const VALUES_STORE = 'values';
export const GRACE_STORE = 'grace';

/** Opens `fathom-keys`, creating both object stores (14 §3: grace keys are a second object store in the same database). */
export function openKeysDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = idb.open(KEYS_DB, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains(VALUES_STORE)) db.createObjectStore(VALUES_STORE);
      if (!db.objectStoreNames.contains(GRACE_STORE)) db.createObjectStore(GRACE_STORE);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB open failed'));
  });
}

/** Runs one request in its own short transaction, resolves when the transaction has committed, and closes the connection. */
async function inGraceStore<T>(idb: IDBFactory, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openKeysDb(idb);
  try {
    return await new Promise<T>((resolve, reject) => {
      // A native image names this handle as soon as it is saved, so a write reaches the disk before it returns (14 §4).
      const tx = mode === 'readwrite' ? db.transaction(GRACE_STORE, mode, { durability: 'strict' }) : db.transaction(GRACE_STORE, mode);
      const request = run(tx.objectStore(GRACE_STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

/** IndexedDB grace slots, keyed by namespace in the `grace` store of `fathom-keys` (14 §3: one grace key per namespace). */
export function idbGraceSlots(idb: IDBFactory): GraceSlots & ExistingGraceSlots {
  return {
    getExisting(namespace, db) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(GRACE_STORE, 'readonly'); let request: IDBRequest<GraceKeyRecord | undefined> | null = null, failed = false, failure: unknown;
        tx.oncomplete = () => { if (failed) reject(failure); else { try { resolve(request!.result ?? null); } catch (error) { reject(error); } } };
        tx.onabort = () => reject(failed ? failure : tx.error ?? new Error('Existing grace read aborted'));
        try { request = tx.objectStore(GRACE_STORE).get(namespace) as IDBRequest<GraceKeyRecord | undefined>; }
        catch (error) { failed = true; failure = error; try { tx.abort(); } catch { /* await actual terminal notification */ } }
      });
    },
    slot(namespace) {
      return {
        async save(record) {
          await inGraceStore(idb, 'readwrite', (s) => s.put(record, namespace));
        },
        async get() {
          const found = await inGraceStore<GraceKeyRecord | undefined>(idb, 'readonly', (s) => s.get(namespace));
          return found ?? null;
        },
        async clear() {
          await inGraceStore(idb, 'readwrite', (s) => s.delete(namespace));
        },
      };
    },
  };
}

/** The KeystoreStorage of one namespace, plus a way to run keystore-kit's `burn()` without it wiping the grace key (see `keepingGrace`). */
export interface NamespaceStorage extends KeystoreStorage {
  /** While `fn` runs, `clearGraceKey` does nothing. clearPin uses it so that `burn()` removes the PIN slots but never the grace key (15 §4). */
  keepingGrace<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * The KeystoreStorage for one namespace: string slots in `strings` (localStorage) under keystore-kit's own `<namespace>.…` keys, and the
 * namespace's own grace key from `grace`. A key outside `<namespace>.` throws, so a profile's keystore can never read or clobber another's
 * slots, and the grace slot is taken from the namespace here, so a caller cannot hand it another profile's (14 §3).
 */
export function fathomKeystoreStorage(args: { namespace: string; strings: StringSlots; grace: GraceSlots }): NamespaceStorage {
  const { namespace, strings } = args;
  if (namespace.length === 0) throw new Error('keystore namespace must not be empty');
  const grace = args.grace.slot(namespace);
  const prefix = `${namespace}.`;
  const own = (key: string): string => {
    if (!key.startsWith(prefix)) throw new Error(`keystore slot ${JSON.stringify(key)} is outside namespace ${JSON.stringify(namespace)}`);
    return key;
  };
  let keeping = 0;
  return {
    getItem: (key) => strings.getItem(own(key)),
    setItem: (key, value) => strings.setItem(own(key), value),
    removeItem: (key) => strings.removeItem(own(key)),
    saveGraceKey: (handle, wrapped) => grace.save({ handle, wrapped }),
    getGraceKey: () => grace.get(),
    clearGraceKey: async () => {
      if (keeping === 0) await grace.clear();
    },
    async keepingGrace(fn) {
      keeping++;
      try {
        return await fn();
      } finally {
        keeping--;
      }
    },
  };
}
