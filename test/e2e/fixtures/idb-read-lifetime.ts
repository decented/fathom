import { dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';

/** Store-only synthetic data. Actual browser transactions; no Core, keys or network. */
export async function createIdbReadLifetimeFixture() {
  const device = '9b'.repeat(32), hash = 'ab'.repeat(32), database = dbName(device);
  const store = await openIdbStore({ factory: indexedDB, devicePubkey: device });
  await store.commit({ meta: { key: 'native-retained-value' }, blobs: { put: [{ sha256: hash, bytes: Uint8Array.of(1, 2, 3), servers: {} }] } });
  const state = { requestSucceeded: false, transactionComplete: false, transactionAborted: false, operationSettled: false, keepAliveRequests: 0, mode: '', outcome: null as unknown };
  let transaction: IDBTransaction | null = null, released = false, operation: Promise<void> | null = null;
  let resolveTerminal!: () => void;
  const terminal = new Promise<void>(resolve => { resolveTerminal = resolve; });
  function observe<T>(request: IDBRequest<T>, objectStore: IDBObjectStore): IDBRequest<T> {
    if (transaction) throw Error('Unexpected second observed native transaction');
    transaction = objectStore.transaction; state.mode = transaction.mode;
    transaction.addEventListener('complete', () => { state.transactionComplete = true; resolveTerminal(); });
    transaction.addEventListener('abort', () => { state.transactionAborted = true; resolveTerminal(); });
    request.addEventListener('success', () => {
      state.requestSucceeded = true;
      const keepAlive = (): void => {
        const held = objectStore.count('nonexistent-read-only-hold'); state.keepAliveRequests++;
        held.onsuccess = () => { if (!released) keepAlive(); };
      };
      keepAlive();
    }, { once: true });
    return request;
  }
  return {
    start(kind: 'metadata' | 'inventory') {
      if (operation) throw Error('Fixture already started');
      const prototype = IDBObjectStore.prototype, get = prototype.get, getAllKeys = prototype.getAllKeys;
      prototype.get = function (...args) {
        const request = get.apply(this, args);
        return kind === 'metadata' && this.name === 'meta' ? observe(request, this) : request;
      };
      prototype.getAllKeys = function (...args) {
        const request = getAllKeys.apply(this, args);
        return kind === 'inventory' && this.name === 'blobs' ? observe(request, this) : request;
      };
      try {
        const actual = kind === 'metadata' ? store.meta('key') : store.readAll();
        operation = actual.then(value => { state.outcome = { kind: 'fulfilled', value }; state.operationSettled = true; }, error => {
          state.outcome = { kind: 'rejected', name: error instanceof Error ? error.name : String(error) }; state.operationSettled = true;
        });
      } finally { prototype.get = get; prototype.getAllKeys = getAllKeys; }
    },
    report: () => ({ ...state }),
    async release(mode: 'complete' | 'abort') {
      released = true;
      if (mode === 'abort') transaction!.abort();
      await terminal; await operation;
    },
    async close() {
      released = true;
      if (transaction) {
        if (!state.transactionComplete && !state.transactionAborted) transaction.abort();
        await terminal; await operation;
      }
      await store.close();
      await new Promise<void>((resolve, reject) => {
        const remove = indexedDB.deleteDatabase(database); remove.onsuccess = () => resolve(); remove.onerror = () => reject(remove.error);
      });
    },
  };
}
export type IdbReadLifetimeFixture = Awaited<ReturnType<typeof createIdbReadLifetimeFixture>>;
