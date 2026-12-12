import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import { dbName } from '../../../src/lib/core/store/store';
import { wireJson } from '../../../src/lib/core/events/wire';
import { systemClock } from '../../../src/lib/core/ports';
import { webLocks } from '../../../src/lib/platform/browser/locks';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { startSyncWorker } from '../../../src/lib/platform/browser/sync-worker-start';
import { parseWorkerSyncMessage, type HostSyncMessage, type WorkerScope, type WorkerSyncMessage } from '../../../src/lib/platform/browser/sync-worker-protocol';

/** Actual Worker service boundary. Page Core lifetime deliberately remains separate. */
export async function createWorkerPoolRetirementFixture(endpoint: string) {
  const h = await prepareWrapOriginFixture({ relay: endpoint, clock: systemClock, locks: webLocks(navigator.locks),
    store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const saved = await h.core.save({ vaultOwner: h.core.person, tierName: 'private', content: { type: 'entry', item: 'ec'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'actual graceful Worker pool retirement' } } });
  if (!saved.ok) throw Error('Actual Core save refused: ' + saved.reason);
  const lifetime = new AbortController(), operation = new AbortController();
  const actual = await startSyncWorker('/retirement-worker.js', lifetime.signal);
  const scope: WorkerScope = { protocol: 5, instance: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''),
    revision: 'native-pool-retirement', build: 'fixture-build' };
  const sent: HostSyncMessage[] = [], messages: WorkerSyncMessage[] = [], authBodies: Promise<unknown>[] = [], errors: string[] = [];
  let live = true, authStarted = 0, authFinished = 0, writerHeld = false, writerJob: Promise<void> | null = null, releaseWriter = (): void => {};
  const post = (message: HostSyncMessage): void => { sent.push(message); actual.post(message); };
  const off = actual.onMessage(value => {
    const message = parseWorkerSyncMessage(value);
    if (!message) { errors.push('Invalid actual Worker message'); return; }
    messages.push(message);
    if (message.type !== 'authenticate' || !live || operation.signal.aborted) return;
    authStarted++;
    const body = h.core.authenticateRelay({ endpoint: message.endpoint, challenge: message.challenge }, operation.signal); authBodies.push(body);
    void body.then(result => {
      authFinished++;
      if (live && !operation.signal.aborted) post({ type: 'auth-result', scope, request: message.request, authId: message.authId,
        result: result.kind === 'signed' ? { kind: 'signed', eventId: result.eventId, eventWire: result.eventWire } : { kind: 'unavailable' } });
    }, () => { authFinished++; errors.push('Actual Core AUTH rejected'); });
  });
  post({ type: 'init', scope, relays: [endpoint], media: [] });
  const release = async () => { releaseWriter(); if (writerJob) await writerJob; };
  return {
    start() { post({ type: 'publish-owned', scope, request: 'fact-1', endpoint, eventId: saved.event.id, wire: wireJson(saved.event) }); return { wire: wireJson(saved.event), id: saved.event.id }; },
    retire() { live = false; operation.abort(); post({ type: 'retire-pool', scope, request: 'pool-1' }); },
    probe() { post({ type: 'publish-owned', scope, request: 'after-retirement', endpoint, eventId: saved.event.id, wire: wireJson(saved.event) }); },
    async holdWriter() {
      let entered!: () => void;
      const ready = new Promise<void>(yes => { entered = yes; }), held = new Promise<void>(yes => { releaseWriter = yes; });
      writerJob = navigator.locks.request('fathom-write-' + dbName(h.device.pubkey), async () => { writerHeld = true; entered(); await held; writerHeld = false; }); await ready;
    },
    release,
    async report() {
      return { sent: [...sent], messages: [...messages], authStarted, authFinished, authAborted: operation.signal.aborted, writerHeld,
        pendingWriter: ((await navigator.locks.query()).pending ?? []).some(lock => lock.name === 'fathom-write-' + dbName(h.device.pubkey)),
        device: h.device.pubkey, errors: [...errors], receipt: (await h.store.outbox()).find(row => row.ref === saved.event.id)?.relays[endpoint]?.state ?? null };
    },
    async close() { live = false; operation.abort(); await release(); await Promise.all(authBodies); off(); actual.terminate(); await h.close(); },
  };
}
export type WorkerPoolRetirementFixture = Awaited<ReturnType<typeof createWorkerPoolRetirementFixture>>;
