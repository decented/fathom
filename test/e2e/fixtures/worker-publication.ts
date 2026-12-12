import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import { dbName } from '../../../src/lib/core/store/store';
import { wireJson } from '../../../src/lib/core/events/wire';
import { systemClock } from '../../../src/lib/core';
import { webLocks } from '../../../src/lib/platform/browser/locks';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { startSyncWorker } from '../../../src/lib/platform/browser/sync-worker-start';
import { parseWorkerSyncMessage, type WorkerSyncMessage, type WorkerScope } from '../../../src/lib/platform/browser/sync-worker-protocol';

/** Private IPC witness only. Core keys/AUTH stay on the page; no receipt or Source admission. */
export async function createWorkerPublicationFixture(endpoint: string, workerEntry = '/owned-worker.js', realClock = false) {
  // The Worker and a relay judge AUTH freshness by wall time; the default fixture clock is far in the future.
  const h = await prepareWrapOriginFixture({ relay: endpoint, locks: webLocks(navigator.locks), ...(realClock ? { clock: systemClock } : {}),
    store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const saved = await h.core.save({ vaultOwner: h.core.person, tierName: 'private', content: { type: 'entry', item: 'ea'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'actual native Worker publication' } } });
  if (!saved.ok) throw Error('Actual Core save refused: ' + saved.reason);
  const view = await h.core.outbox().read(), scope: WorkerScope = { protocol: 5, build: 'fixture-build', revision: view.configuration.revision, instance: 'ab'.repeat(16) };
  const cancellation = new AbortController(), endpointPort = await startSyncWorker(workerEntry, cancellation.signal);
  const messages: WorkerSyncMessage[] = [], actualAuth: Promise<unknown>[] = [], errors: string[] = [];
  let authStarted = 0, authFinished = 0, writerJob: Promise<void> | null = null, releaseWriter = (): void => {}, writerHeld = false;
  const writer = 'fathom-write-' + dbName(h.device.pubkey), activeAuth = new Map<string, AbortController>();
  const removeFailure = endpointPort.onFailure(() => errors.push('native Worker failure'));
  const removeMessages = endpointPort.onMessage(value => {
    const message = parseWorkerSyncMessage(value); if (!message) { errors.push('invalid Worker message'); return; }
    messages.push(message);
    if (message.type === 'publication-result') {
      for (const [id, controller] of activeAuth) if (id.startsWith(message.request + ':')) { activeAuth.delete(id); controller.abort(); }
    }
    if (message.type === 'authenticate') {
      const controller = new AbortController(), id = message.request + ':' + message.authId; activeAuth.set(id, controller); authStarted++;
      const actual = h.core.authenticateRelay({ endpoint: message.endpoint, challenge: message.challenge }, controller.signal); actualAuth.push(actual);
      void actual.then(result => {
        authFinished++;
        // The physical service terminal does not own this page-host Core body.
        if (activeAuth.get(id) !== controller) return;
        activeAuth.delete(id);
        endpointPort.post({ type: 'auth-result', scope, request: message.request, authId: message.authId,
          result: result.kind === 'signed' ? result : { kind: 'unavailable' } });
      }, () => { authFinished++; errors.push('actual Core AUTH rejected'); });
    }
  });
  endpointPort.post({ type: 'init', scope, relays: [endpoint], media: [] });
  const release = async () => { releaseWriter(); if (writerJob) await writerJob; };
  return {
    start(request = 'owned-1', wrap = false) {
      const event = wrap ? h.recordRows[0]! : { id: saved.event.id, wire: wireJson(saved.event) };
      endpointPort.post({ type: 'publish-owned', scope, request, endpoint, eventId: event.id, wire: event.wire });
      return { id: event.id, wire: event.wire };
    },
    cancel(request = 'owned-1') { endpointPort.post({ type: 'cancel', scope, request }); },
    async holdWriter() {
      let entered!: () => void;
      const ready = new Promise<void>(yes => { entered = yes; }), hold = new Promise<void>(yes => { releaseWriter = yes; });
      writerJob = navigator.locks.request(writer, async () => { writerHeld = true; entered(); await hold; writerHeld = false; }); await ready;
    },
    release,
    async report() { return { messages: [...messages], authStarted, authFinished, writerHeld, device: h.device.pubkey,
      pendingWriter: ((await navigator.locks.query()).pending ?? []).some(lock => lock.name === writer), errors: [...errors],
      receipt: (await h.store.outbox()).find(row => row.ref === saved.event.id)?.relays[endpoint]?.state ?? null }; },
    shutdown() { endpointPort.post({ type: 'shutdown', scope }); },
    async close() {
      await release(); for (const controller of activeAuth.values()) controller.abort(); activeAuth.clear(); await Promise.all(actualAuth);
      removeMessages(); removeFailure(); endpointPort.terminate(); cancellation.abort(); await h.close();
    },
  };
}
export type WorkerPublicationFixture = Awaited<ReturnType<typeof createWorkerPublicationFixture>>;
