import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import { createEpochRetryEvidence } from '../../../src/lib/core/sync/epoch-fanout-evidence';
import { readRetainedWrapOrigin } from '../../../src/lib/core/sync/retained-wrap-origin';
import { OpeningScope } from '../../../src/lib/core/opening';
import { dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { webLocks } from '../../../src/lib/platform/browser/locks';

/** Synthetic actual Core/Store/WebLocks plus explicit memory keys. No Root,
 * Runtime, Worker, Android hardware keys, accounts or network publication. */
export async function createRetainedWrapOriginFixture() {
  const locks = webLocks(navigator.locks);
  const h = await prepareWrapOriginFixture({ locks, store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const database = dbName(h.device.pubkey), writer = 'fathom-write-' + database;
  const connection = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(database); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  });
  const state = { readStarted: false, nativeReadFinished: false, holdActive: false, holdReleased: false, operationSettled: false, nextEntered: false,
    logicalAbort: false, metadataCalls: 0, heldMetadataName: '', vaultOpens: 0, result: null as unknown, errors: [] as string[] };
  let closed = false, release = true, blockerDone: Promise<void> | null = null, operation: Promise<unknown> | null = null, next: Promise<void> | null = null, abort: AbortController | null = null;
  const actualMeta = h.store.meta;
  const inspect = async (purpose: 'record' | 'epoch', signal?: AbortSignal) => locks.withLock(writer, async () => {
    const snapshot = h.core.snapshot(), row = purpose === 'record' ? h.recordRows[0]! : h.epochRow, held = await h.held(row), actualVault = await h.vault();
    const vault = { ...actualVault, open(name: string, value: string) { state.vaultOpens++; return actualVault.open(name, value); } };
    try { return await readRetainedWrapOrigin({ store: h.store, vault, device: h.device, signal, check() { if (closed || !snapshot || h.core.snapshot() !== snapshot) throw Error('Retired native fixture origin owner'); } }, held); }
    finally { actualVault.wipe(); }
  });
  return {
    inspect,
    async ambiguous() {
      const vault = await h.vault(), scope = new OpeningScope();
      try {
        const evidence = createEpochRetryEvidence({ device: h.device, vault, scope, check() {} });
        await h.store.commit({ meta: { [evidence.proofName(h.recordRows[0]!.id)]: '' } });
        state.vaultOpens = 0;
        try { state.result = await inspect('record'); }
        catch (error) { state.result = { kind: 'refused', message: error instanceof Error ? error.message : String(error) }; }
        return { result: state.result, vaultOpens: state.vaultOpens };
      } finally { scope.cancel(); vault.wipe(); }
    },
    hold(stage: 1 | 3) {
      release = false; state.metadataCalls = 0;
      h.store.meta = name => {
        state.metadataCalls++;
        const selected = state.metadataCalls === stage;
        if (selected) {
          state.heldMetadataName = name;
          const transaction = connection.transaction('meta', 'readwrite'), os = transaction.objectStore('meta');
          blockerDone = new Promise<void>((resolve, reject) => { transaction.oncomplete = () => { state.holdReleased = true; resolve(); }; transaction.onabort = () => reject(transaction.error ?? Error('Native metadata hold aborted')); });
          const keepAlive = (): void => {
            const request = os.get('nonexistent-read-only-combined-origin-hold');
            request.onsuccess = () => { state.holdActive = true; if (!release) keepAlive(); };
          };
          keepAlive();
        }
        const pending = actualMeta.call(h.store, name);
        if (selected) {
          state.readStarted = true;
          void pending.then(() => { state.nativeReadFinished = true; }, error => state.errors.push(String(error)));
        }
        return pending;
      };
      abort = new AbortController(); operation = inspect('epoch', abort.signal);
      void operation.then(value => { state.operationSettled = true; state.result = value; }, error => {
        state.operationSettled = true; state.result = { kind: 'refused', name: error instanceof Error ? error.name : String(error) };
      });
    },
    abort() { abort!.abort(); state.logicalAbort = true; next = locks.withLock(writer, async () => { state.nextEntered = true; }); },
    async release() { release = true; await blockerDone; await operation?.catch(() => {}); await next; h.store.meta = actualMeta; },
    async report() { const found = await navigator.locks.query(); return { ...state, writerHeld: found.held?.some(lock => lock.name === writer) ?? false, nativeDatabasePresent: (await indexedDB.databases()).some(item => item.name === database) }; },
    async stored() { const rows = await h.store.readAll(); return { wraps: rows.events.filter(row => row.kind === 1059).length, queue: rows.outbox.length }; },
    async close() {
      closed = true; release = true; abort?.abort(); await blockerDone; await operation?.catch(() => {}); await next;
      h.store.meta = actualMeta; connection.close(); await h.close();
    },
  };
}
export type RetainedWrapOriginFixture = Awaited<ReturnType<typeof createRetainedWrapOriginFixture>>;
