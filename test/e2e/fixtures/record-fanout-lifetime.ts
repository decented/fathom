import { scenario } from '../../fixtures/scenario';
import { sealedMeta } from '../../sealed-meta';
import { fromHex } from '../../../src/lib/core/bytes';
import { readFactTags } from '../../../src/lib/core/events/fact-event';
import { wireJson } from '../../../src/lib/core/events/wire';
import { createMetaVault, metaKeyName } from '../../../src/lib/core/keys/meta-seal';
import { readRetainedRecordOrigin } from '../../../src/lib/core/sync/retained-record-origin';
import { rootKeyName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { fixedClock, insecureSeededRng, memoryKeyStore } from '../../../src/lib/core/ports';
import { openFathom } from '../../../src/lib/core/session';
import { dbName, META } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { webLocks } from '../../../src/lib/platform/browser/locks';
import { browserEndpointCodec } from '../../../src/lib/platform/browser/sync-endpoint';

/** Synthetic Core fixture only. Actual IDB and Web Locks; no Runtime, signer,
 * transport, real account or publication grant. Memory keys are explicit here. */
export async function createRecordFanoutLifetimeFixture() {
  const s = scenario(); s.standardFamily();
  const device = s.fx.devices.mumPhone, person = s.fx.people.mum.pubkey, keys = memoryKeyStore();
  for (const vault of Object.values(s.fx.vaults)) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  const store = await openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey });
  await store.commit({ events: { put: s.events.map(event => {
    const tags = readFactTags(event)!;
    return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: 1_800_000_000 };
  }) }, meta: await sealedMeta(keys, { [META.anchor]: person, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const locks = webLocks(navigator.locks), core = await openFathom({ store, keyStore: keys, locks, rng: insecureSeededRng('native-record-lifetime'), clock: fixedClock(1_800_000_000), device, person, signer: null, outboxEndpoints: browserEndpointCodec });
  const database = dbName(device.pubkey), writer = 'fathom-write-' + database;
  const state = { database, readStarted: false, nativeReadFinished: false, blockHeld: false, blockReleased: false, operationSettled: false, nextEntered: false, probeGetterCalls: 0, probeResult: null as unknown, result: null as unknown, originReadStarted: false, originReadFinished: false, originSettled: false, originNextEntered: false, originResult: null as unknown, errors: [] as string[] };
  const connection = await new Promise<IDBDatabase>((yes, no) => { const request = indexedDB.open(database); request.onsuccess = () => yes(request.result); request.onerror = () => no(request.error); });
  const transaction = connection.transaction('events', 'readwrite'), objectStore = transaction.objectStore('events');
  let released = false;
  const blockDone = new Promise<void>((yes, no) => { transaction.oncomplete = () => { state.blockReleased = true; yes(); }; transaction.onabort = transaction.onerror = () => no(transaction.error ?? Error('Native hold aborted')); });
  await new Promise<void>((yes, no) => {
    let first = true;
    const keepAlive = () => {
      const request = objectStore.get('nonexistent-read-only-hold');
      request.onerror = () => no(request.error);
      request.onsuccess = () => {
        state.blockHeld = true; if (first) { first = false; yes(); }
        if (!released) keepAlive();
      };
    };
    keepAlive();
  });
  const actualRead = store.readAll;
  store.readAll = () => {
    const pending = actualRead.call(store); state.readStarted = true;
    void pending.then(() => { state.nativeReadFinished = true; }, error => state.errors.push(String(error)));
    return pending;
  };
  const abort = new AbortController();
  let operation: ReturnType<typeof core.ensureRecordFanout> | null = null, next: Promise<void> | null = null;
  let originOperation: ReturnType<typeof readRetainedRecordOrigin> | null = null, originNext: Promise<void> | null = null;
  let originAbort: AbortController | null = null, releaseMeta = true, metaDone: Promise<void> | null = null;
  const originalMeta = store.meta;
  const inspectOrigin = async (signal?: AbortSignal) => locks.withLock(writer, async () => {
    const snap = core.snapshot();
    const row = (await store.events()).find(item => item.kind === 1059)!;
    const queue = (await store.outbox()).find(item => item.ref === row.id);
    const barriers = await store.deletedRows(), vault = createMetaVault(await keys.get(metaKeyName), null);
    try { return await readRetainedRecordOrigin({ store, vault, device, signal, check() { if (core.snapshot() !== snap || !snap) throw Error('Retired native origin owner'); } }, { row, queue, barriers }); }
    finally { vault.wipe(); }
  });
  return {
    start() {
      operation = core.ensureRecordFanout({ expectedRecord: core.snapshot()!.ledger.record.eventId, signal: abort.signal });
      void operation.then(value => { state.result = value; state.operationSettled = true; }, error => state.errors.push(String(error)));
    },
    abort() { abort.abort(); next = locks.withLock(writer, async () => { state.nextEntered = true; }); },
    async probeBusy() {
      state.probeResult = await core.ensureRecordFanout({ get expectedRecord(): string { state.probeGetterCalls++; throw Error('Busy record caller was reflected'); } });
    },
    inspectOrigin: () => inspectOrigin(),
    async holdOrigin() {
      releaseMeta = false;
      const blocker = connection.transaction('meta', 'readwrite'), os = blocker.objectStore('meta');
      metaDone = new Promise<void>((resolve, reject) => { blocker.oncomplete = () => resolve(); blocker.onabort = () => reject(blocker.error ?? Error('Native metadata hold aborted')); });
      await new Promise<void>((resolve, reject) => {
        let first = true;
        const keepAlive = (): void => {
          const request = os.get('nonexistent-read-only-origin-hold');
          request.onerror = () => reject(request.error);
          request.onsuccess = () => { if (first) { first = false; resolve(); } if (!releaseMeta) keepAlive(); };
        };
        keepAlive();
      });
      store.meta = name => {
        const pending = originalMeta.call(store, name);
        if (name.startsWith('record-fanout:p1:')) {
          state.originReadStarted = true;
          void pending.then(() => { state.originReadFinished = true; }, error => state.errors.push(String(error)));
        }
        return pending;
      };
      originAbort = new AbortController(); originOperation = inspectOrigin(originAbort.signal);
      void originOperation.then(value => { state.originSettled = true; state.originResult = value; }, error => {
        state.originSettled = true; state.originResult = { kind: 'refused', name: error instanceof Error ? error.name : String(error) };
      });
    },
    abortOrigin() { originAbort!.abort(); originNext = locks.withLock(writer, async () => { state.originNextEntered = true; }); },
    async releaseOrigin() {
      releaseMeta = true; await metaDone; await originOperation?.catch(() => {}); await originNext; store.meta = originalMeta;
    },
    async stageAgain() { return core.ensureRecordFanout({ expectedRecord: core.snapshot()!.ledger.record.eventId, maxWraps: 1 }); },
    async report() {
      const current = await navigator.locks.query();
      return { ...state, writerHeld: current.held?.some(lock => lock.name === writer) ?? false, nativeDatabasePresent: (await indexedDB.databases()).some(item => item.name === database) };
    },
    async release() { released = true; await blockDone; await operation; await next; },
    async stored() { return { wraps: (await store.events()).filter(row => row.kind === 1059).length, outbox: (await store.outbox()).length }; },
    async close() { released = true; releaseMeta = true; await metaDone; await originOperation?.catch(() => {}); await originNext; store.meta = originalMeta; await blockDone; await operation; await next; await core.close(); connection.close(); await store.close(); },
  };
}
export type RecordFanoutLifetimeFixture = Awaited<ReturnType<typeof createRecordFanoutLifetimeFixture>>;
