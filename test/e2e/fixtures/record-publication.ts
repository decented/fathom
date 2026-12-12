import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import type { SessionOutbox } from '../../../src/lib/core/sync/outbox-session';
import type { InspectRecordPublicationResult } from '../../../src/lib/core/sync/record-publication-types';
import { dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { webLocks } from '../../../src/lib/platform/browser/locks';

/** Actual Core/IDB/native writer, synthetic page-only keys; no dispatch capability. */
export async function createRecordPublicationFixture() {
  const locks = webLocks(navigator.locks);
  const h = await prepareWrapOriginFixture({ locks, store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const database = dbName(h.device.pubkey), writer = 'fathom-write-' + database, port = h.core.outbox() as SessionOutbox;
  const endpoint = (await port.read()).configuration.relays[0]!.id, snapshot = h.core.snapshot();
  const proofs = (await h.opened('record-fanout:p1:')).map(value => value.value);
  const identity = proofs.find(value => (value.tuple as string[])[6] === 'guardian-identity')!;
  const device = proofs.find(value => (value.tuple as string[])[7] === h.s.fx.devices.dadPhone.pubkey)!;
  const options = (role: 'identity' | 'device') => ({ expectedRecord: h.head, wrapId: (role === 'identity' ? identity : device).wrapId as string, endpoint });
  const connection = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open(database); opening.onsuccess = () => resolve(opening.result); opening.onerror = () => reject(opening.error);
  });
  const state = { readStarted: false, nativeReadFinished: false, holdActive: false, holdReleased: false, operationSettled: false,
    nextEntered: false, logicalAbort: false, metadataCalls: 0, heldMetadataName: '', probeGetters: 0,
    probeResult: null as InspectRecordPublicationResult | null, result: null as InspectRecordPublicationResult | null, errors: [] as string[] };
  let release = true, blockerDone: Promise<void> | null = null, operation: Promise<unknown> | null = null, next: Promise<void> | null = null, abort: AbortController | null = null;
  const actualMeta = h.store.meta;
  const inspect = (role: 'identity' | 'device') => port.inspectRecordPublication(options(role));
  return {
    inspect,
    async barriers() {
      const ids = [h.head, device.wrapId as string, device.senderBinding as string, device.recipientBinding as string], results = [];
      for (const id of ids) for (const type of ['blob', 'event'] as const) {
        await h.store.commit({ deleted: { put: [{ id, type, author: null, c: null, at: 1800000000 }] } });
        results.push({ id, type, result: await inspect('device'), cachedUnchanged: h.core.snapshot() === snapshot });
        await h.store.commit({ deleted: { del: [{ id, type }] } });
      }
      return results;
    },
    hold(stage: 1 | 3) {
      release = false; state.metadataCalls = 0;
      h.store.meta = name => {
        const selected = ++state.metadataCalls === stage;
        if (selected) {
          state.heldMetadataName = name;
          const transaction = connection.transaction('meta', 'readwrite'), os = transaction.objectStore('meta');
          blockerDone = new Promise<void>((resolve, reject) => { transaction.oncomplete = () => { state.holdReleased = true; resolve(); }; transaction.onabort = () => reject(transaction.error ?? Error('Native proof hold aborted')); });
          const keepAlive = (): void => { const request = os.get('nonexistent-current-record-proof-hold'); request.onsuccess = () => { state.holdActive = true; if (!release) keepAlive(); }; };
          keepAlive();
        }
        const pending = actualMeta.call(h.store, name);
        if (selected) { state.readStarted = true; void pending.then(() => { state.nativeReadFinished = true; }, error => state.errors.push(String(error))); }
        return pending;
      };
      abort = new AbortController();
      operation = port.inspectRecordPublication({ ...options('device'), signal: abort.signal }).then(result => { state.operationSettled = true; state.result = result; });
    },
    async abort() {
      abort!.abort(); state.logicalAbort = true; next = locks.withLock(writer, async () => { state.nextEntered = true; });
      state.probeResult = await port.inspectRecordPublication({ get expectedRecord() { state.probeGetters++; return h.head; }, wrapId: device.wrapId as string, endpoint });
    },
    async release() { release = true; await blockerDone; await operation; await next; h.store.meta = actualMeta; },
    async report() {
      const found = await navigator.locks.query(); if (!found.held) throw Error('Native held-lock snapshot unavailable');
      return { ...state, writerHeld: found.held.some(lock => lock.name === writer), nativeDatabasePresent: (await indexedDB.databases()).some(item => item.name === database) };
    },
    async stored() { const rows = await h.store.readAll(); return { events: rows.events, outbox: rows.outbox }; },
    async close() { release = true; abort?.abort(); await blockerDone; await operation; await next; h.store.meta = actualMeta; connection.close(); await h.close(); },
  };
}
export type RecordPublicationFixture = Awaited<ReturnType<typeof createRecordPublicationFixture>>;
