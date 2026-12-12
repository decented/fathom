import { prepareWrapOriginFixture } from '../../fixtures/wrap-origin';
import { dbName } from '../../../src/lib/core/store/store';
import { wireJson } from '../../../src/lib/core/events/wire';
import { systemClock } from '../../../src/lib/core/ports';
import { webLocks } from '../../../src/lib/platform/browser/locks';
import { openIdbStore } from '../../../src/lib/platform/idb/idb-store';
import { startSyncWorker } from '../../../src/lib/platform/browser/sync-worker-start';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from '../../../src/lib/platform/browser/sync-worker-host';
import { parseWorkerSyncMessage, type HostSyncMessage, type WorkerSyncMessage } from '../../../src/lib/platform/browser/sync-worker-protocol';
import type { AttemptOutcome } from '../../../src/lib/core/sync/outbox';

/** Actual private host/Core/Worker witness. Observation only, no Source/Root/receipt authority. */
export async function createWorkerHostPublicationFixture(endpoint: string) {
  const h = await prepareWrapOriginFixture({ relay: endpoint, clock: systemClock, locks: webLocks(navigator.locks),
    store: (device, hooks) => openIdbStore({ factory: indexedDB, devicePubkey: device.pubkey, hooks }) });
  const saved = await h.core.save({ vaultOwner: h.core.person, tierName: 'private', content: { type: 'entry', item: 'eb'.repeat(16), op: 'create',
    set: { date: '2026-01-01', mode: 'write', text: 'actual page host fact ownership' } } });
  if (!saved.ok) throw Error('Actual Core save refused: ' + saved.reason);
  const view = await h.core.outbox().read(), target = view.configuration.relays[0]!;
  const sent: HostSyncMessage[] = [], messages: WorkerSyncMessage[] = [], actualAuth: Promise<unknown>[] = [], errors: string[] = [], signals: AbortSignal[] = [];
  let live = true, workerStarts = 0, authStarted = 0, authFinished = 0, currentEndpoint: SyncWorkerEndpoint | null = null;
  const transport = createSyncWorkerTransport({
    active: () => live, configuration: () => view.configuration, build: 'fixture-build',
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
    instance: () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
    async start(signal) {
      workerStarts++; const actual = await startSyncWorker('/owned-worker.js', signal); currentEndpoint = actual;
      return {
        post(message, transfer) { sent.push(message); return actual.post(message, transfer); },
        onMessage(fn) { return actual.onMessage(value => { const captured = parseWorkerSyncMessage(value); if (captured) messages.push(captured); else errors.push('invalid Worker message'); fn(value); }); },
        onFailure: fn => actual.onFailure(fn), terminate: () => actual.terminate(),
      };
    },
    authenticate(input, signal) {
      authStarted++; signals.push(signal); const actual = h.core.authenticateRelay(input, signal); actualAuth.push(actual);
      void actual.then(() => { authFinished++; }, () => { authFinished++; errors.push('actual Core AUTH rejected'); });
      return actual;
    },
  });
  const jobs: { controller: AbortController; result: AttemptOutcome | null; settled: boolean | null; rejected: boolean }[] = [];
  let writerHeld = false, writerJob: Promise<void> | null = null, releaseWriter = (): void => {};
  const writer = 'fathom-write-' + dbName(h.device.pubkey);
  const release = async () => { releaseWriter(); if (writerJob) await writerJob; };
  return {
    start(ordinary = false, wrap = false) {
      const row = wrap ? h.recordRows[0]! : { id: saved.event.id, wire: wireJson(saved.event) }, controller = new AbortController();
      const input = { endpoint: target, payload: { kind: 'event' as const, eventId: row.id, wire: row.wire } };
      const operation = ordinary ? null : transport.beginFactPublication(input, controller.signal);
      const job = { controller, result: null as AttemptOutcome | null, settled: ordinary ? null : false, rejected: false }; jobs.push(job);
      void (operation?.result ?? transport.send(input, controller.signal)).then(value => { job.result = value; });
      if (operation) void operation.settled.then(() => { job.settled = true; }, () => { job.rejected = true; });
      return { index: jobs.length - 1, id: row.id, wire: row.wire };
    },
    cancel(index: number) { jobs[index]!.controller.abort(); },
    async flush() { for (let i = 0; i < 60; i++) await Promise.resolve(); },
    async holdWriter() {
      let entered!: () => void;
      const ready = new Promise<void>(yes => { entered = yes; }), hold = new Promise<void>(yes => { releaseWriter = yes; });
      writerJob = navigator.locks.request(writer, async () => { writerHeld = true; entered(); await hold; writerHeld = false; }); await ready;
    },
    release,
    async report() {
      return { sent: [...sent], messages: [...messages], workerStarts, authStarted, authFinished, authAborted: signals.map(signal => signal.aborted), writerHeld,
        pendingWriter: ((await navigator.locks.query()).pending ?? []).some(lock => lock.name === writer), device: h.device.pubkey, errors: [...errors],
        jobs: jobs.map(({ result, settled, rejected }) => ({ result, settled, rejected })), receipt: (await h.store.outbox()).find(row => row.ref === saved.event.id)?.relays[endpoint]?.state ?? null };
    },
    async prepareClose() { for (const job of jobs) job.controller.abort(); await release(); await Promise.all(actualAuth); },
    shutdown() {
      const scope = sent.filter(message => message.type === 'init').at(-1)?.scope;
      if (scope) try { currentEndpoint?.post({ type: 'shutdown', scope }); } catch { /* an already-terminated actual Worker has no new authority */ }
    },
    async close() { for (const job of jobs) job.controller.abort(); await release(); await Promise.all(actualAuth); live = false; await transport.close(); await h.close(); },
  };
}
export type WorkerHostPublicationFixture = Awaited<ReturnType<typeof createWorkerHostPublicationFixture>>;
