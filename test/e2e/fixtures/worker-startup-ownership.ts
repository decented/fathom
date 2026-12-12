import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import { wireJson } from '../../../src/lib/core/events/wire';
import { systemClock } from '../../../src/lib/core/ports';
import { webLocks } from '../../../src/lib/platform/browser/locks';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { createSyncWorkerStarter, type OwnedSyncWorkerEndpoint } from '../../../src/lib/platform/browser/sync-worker-start';
import { parseWorkerSyncMessage, type HostSyncMessage, type WorkerScope, type WorkerSyncMessage } from '../../../src/lib/platform/browser/sync-worker-protocol';

/** Native fetch/Response/Worker bodies; no substitute lifecycle terminal. */
export async function createWorkerStartupOwnershipFixture(endpoint: string, abortResistant: boolean) {
  const h = await prepareWrapOriginFixture({ relay: endpoint, clock: systemClock, locks: webLocks(navigator.locks),
    store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const saved = await h.core.save({ vaultOwner: h.core.person, tierName: 'private', content: { type: 'entry', item: 'ed'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'actual startup ownership' } } });
  if (!saved.ok) throw Error('Actual Core save refused: ' + saved.reason);
  const lifetime = new AbortController();
  const scope: WorkerScope = { protocol: 5, instance: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''),
    revision: 'native-startup-ownership', build: 'fixture-build' };
  let actual: OwnedSyncWorkerEndpoint | null = null, logical = 'pending', startup = 'pending', cleanup = 'unassigned', nativeConstructions = 0, actualFetches = 0;
  const messages: WorkerSyncMessage[] = [], errors: string[] = [];
  const post = (message: HostSyncMessage): void => { if (!actual) throw Error('Actual endpoint unavailable'); actual.post(message); };
  const start = createSyncWorkerStarter({
    pageUrl: () => location.href,
    // Deliberately omit only abort delivery in the resistant case. The pending
    // operation is still the real native fetch and its real native Response.
    fetch(input, init) { actualFetches++; return fetch(input, abortResistant ? { ...init, signal: undefined } : init); },
    createWorker(url, options) { nativeConstructions++; return new Worker(url, options); },
  }).beginOwned('/startup-worker.js', lifetime.signal);
  void start.settled.then(() => { startup = 'settled'; }, () => { startup = 'failed'; errors.push('Actual startup uncertain'); });
  const adoption = start.result.then(value => {
    actual = value; logical = 'endpoint'; cleanup = 'pending';
    void value.cleanupSettled.then(() => { cleanup = 'settled'; }, () => { cleanup = 'failed'; errors.push('Actual cleanup uncertain'); });
    value.onMessage(raw => { const message = parseWorkerSyncMessage(raw); if (message) messages.push(message); else errors.push('Invalid actual Worker message'); });
    value.onFailure(() => errors.push('Actual Worker failure'));
    post({ type: 'init', scope, relays: [endpoint], media: [] });
  }, reason => { logical = reason instanceof DOMException ? reason.name : 'failed'; });
  return {
    abort() { lifetime.abort(); },
    publish() { post({ type: 'publish-owned', scope, request: 'fact-1', endpoint, eventId: saved.event.id, wire: wireJson(saved.event) }); return wireJson(saved.event); },
    retirePool() { post({ type: 'retire-pool', scope, request: 'pool-1' }); },
    terminate() { actual?.terminate(); },
    async report() { return { logical, startup, cleanup, nativeConstructions, actualFetches, messages: [...messages], errors: [...errors], device: h.device.pubkey,
      receipt: (await h.store.outbox()).find(row => row.ref === saved.event.id)?.relays[endpoint]?.state ?? null }; },
    async close() { lifetime.abort(); await adoption; await start.settled; if (actual) await actual.cleanupSettled; await h.close(); },
  };
}
export type WorkerStartupOwnershipFixture = Awaited<ReturnType<typeof createWorkerStartupOwnershipFixture>>;
