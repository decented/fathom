import { rootKeyName } from '../../../src/lib/core/keys/keyring';
import { rootFingerprint } from '../../../src/lib/core/keys/vault';
import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import type { SessionOutbox } from '../../../src/lib/core/sync/outbox-session';
import type { RecordPublicationOperation, RecordPublicationRelay, RecordPublicationResult, RecordPublicationToken, RecordRelayInput } from '../../../src/lib/core/sync/record-publication-capability-types';
import { dbName } from '../../../src/lib/core/store/store';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { webLocks } from '../../../src/lib/platform/browser/locks';
import { createRelayBinding, type RelayBindingPorts } from '../../../src/lib/platform/browser/relay-binding';
import { nostrConnectionFactory } from '../../../src/lib/platform/browser/nostr-connection';

/** Genuine Core/key ownership and native transport; no Node signer or positive authority adapter. */
export async function createRecordCapabilitiesFixture(endpoint: string, purpose: 'family-record' | 'owner-family-epochs' = 'family-record') {
  const locks = webLocks(navigator.locks), h = await prepareWrapOriginFixture({ relay: endpoint, locks,
    store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const port = h.core.outbox() as SessionOutbox, snapshot = h.core.snapshot(), writer = 'fathom-write-' + dbName(h.device.pubkey);
  const proofs = (await h.opened('record-fanout:p1:')).map(value => value.value), authJobs: Promise<unknown>[] = [];
  const connections: { retired: Promise<void>; closing: boolean; nativeDone: boolean }[] = [];
  let authLookups = 0, authCalls = 0, authFinished = 0, received = 0, roleLookups = { device: 0, identity: 0 };
  const factory = nostrConnectionFactory(target => new WebSocket(target));
  const ports: RelayBindingPorts = { principal: h.device.pubkey, connectionNonce: 'native-record-cap-' + Date.now(),
    connectionFactory(target, callbacks) {
      const actual = factory(target, { receive(raw) { received++; callbacks.receive(raw); }, closed: callbacks.closed });
      const tracked = { retired: actual.retired, closing: false, nativeDone: false }; connections.push(tracked); void actual.retired.then(() => { tracked.nativeDone = true; });
      return { ...actual, close() { tracked.closing = true; actual.close(); } };
    },
    clock: { nowSeconds: () => 1800000000 },
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
    cancellation() { const controller = new AbortController(); return { signal: controller.signal, abort: () => controller.abort() }; },
  };
  Object.defineProperty(ports, 'authenticate', { enumerable: true, get() {
    authLookups++;
    return (request: { endpoint: string; challenge: string }, signal: AbortSignal) => {
      authCalls++; const actual = h.core.authenticateRelay(request, signal); authJobs.push(actual);
      void actual.then(() => { authFinished++; }, () => { authFinished++; }); return actual;
    };
  } });
  const binding = createRelayBinding(ports);
  let poolRetired = false, logicalPoolClosed = false;
  void binding.retired.then(() => { poolRetired = true; });
  const relay: RecordPublicationRelay = {
    get send() { roleLookups.device++; return (input: RecordRelayInput, signal: AbortSignal) => { return binding.beginSend(input, signal); }; },
    get publishIdentity() { roleLookups.identity++; return (input: RecordRelayInput, signal: AbortSignal) => { return binding.beginIdentityPublication(input, signal); }; },
  };
  const jobs: { token: RecordPublicationToken; operation: RecordPublicationOperation; result: RecordPublicationResult | null; settled: boolean; wrapId: string; wire: string }[] = [];
  let releaseWriter = (): void => {}, writerJob: Promise<void> | null = null;
  return {
    async start(role: 'identity' | 'device') {
      if (purpose === 'owner-family-epochs' && role !== 'device') throw Error('Epoch role is fixed');
      const proof = proofs.find(proof => role === 'identity' ? (proof.tuple as string[])[6] === 'guardian-identity' : (proof.tuple as string[])[7] === h.s.fx.devices.dadPhone.pubkey)!;
      const row = purpose === 'owner-family-epochs' ? h.epochRow : h.recordRows.find(row => row.id === proof.wrapId)!;
      const prepared = await (purpose === 'owner-family-epochs' ? port.prepareEpochPublication : port.prepareRecordPublication)({ expectedRecord: h.head, wrapId: row.id, endpoint });
      if (prepared.kind !== 'ready') throw Error('Actual capability refused: ' + JSON.stringify(prepared));
      const operation = (purpose === 'owner-family-epochs' ? port.beginEpochPublication : port.beginRecordPublication)(prepared.token, relay), job = { token: prepared.token, operation, result: null as RecordPublicationResult | null, settled: false, wrapId: row.id, wire: row.wire };
      jobs.push(job); void operation.result.then(result => { job.result = result; }); void operation.settled.then(() => { job.settled = true; });
      return { index: jobs.length - 1, wrapId: row.id, wire: row.wire };
    },
    async closePool() { await binding.close(); logicalPoolClosed = true; },
    async holdWriter() {
      let entered!: () => void; const ready = new Promise<void>(yes => { entered = yes; });
      writerJob = locks.withLock(writer, async () => { await new Promise<void>(yes => { releaseWriter = yes; entered(); }); }); await ready;
    },
    async releaseWriter() { releaseWriter(); await writerJob; },
    cancel(index: number) { port.releaseRecordPublication(jobs[index]!.token); },
    async probeBusy() { let getters = 0; const result = await (purpose === 'owner-family-epochs' ? port.prepareEpochPublication : port.prepareRecordPublication)({ get expectedRecord() { getters++; return h.head; }, wrapId: jobs[0]!.wrapId, endpoint }); return { result, getters }; },
    async barrier(index: number, type: 'event' | 'blob') { await h.store.commit({ deleted: { put: [{ type, id: jobs[index]!.wrapId, author: null, c: null, at: 1800000000 }] } }); },
    async changeMarker(index: number) { const row = purpose === 'owner-family-epochs' ? h.epochRow : h.recordRows.find(row => row.id === jobs[index]!.wrapId)!; await h.store.commit({ events: { put: [{ ...row, authored: true }] } }); },
    async changeKey() { const v = h.s.fx.vaults.mum; await h.keys.delete(rootKeyName(v.vaultId, rootFingerprint(v.root))); },
    async sourceBarrier(type: 'event' | 'blob') { const config = [...h.core.snapshot()!.ledger.facts.values()].find(fact => fact.content.type === 'vault.config')!; await h.store.commit({ deleted: { put: [{ type, id: config.id, author: null, c: null, at: 1800000000 }] } }); },
    async report() {
      const found = await navigator.locks.query(); if (!found.held || !found.pending) throw Error('Native lock snapshot unavailable');
      const queues = await h.store.outbox();
      return { poolRetired, logicalPoolClosed, nativeRetired: connections.filter(value => value.nativeDone).length, authLookups, authCalls, authFinished, received, roleLookups, publicKey: h.device.pubkey, connections: connections.length,
        writerHeld: found.held.some(lock => lock.name === writer), writerPending: found.pending.filter(lock => lock.name === writer).length,
        cachedUnchanged: h.core.snapshot() === snapshot, jobs: jobs.map(job => ({ result: job.result, settled: job.settled, wrapId: job.wrapId,
          receipt: queues.find(row => row.ref === job.wrapId)?.relays[endpoint] ?? null })) };
    },
    async close() {
      for (const job of jobs) port.releaseRecordPublication(job.token); releaseWriter(); await writerJob;
      await binding.close(); await Promise.all(jobs.map(job => job.operation.settled)); await binding.retired;
      await Promise.all(connections.map(connection => connection.retired)); await h.close();
    },
  };
}
export type RecordCapabilitiesFixture = Awaited<ReturnType<typeof createRecordCapabilitiesFixture>>;
