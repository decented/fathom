import { runModelJob } from './model-worker';
import { fetchCapturePage } from './capture-page-worker';
import { fetchCommunityEvents, fetchPrivateCalendar } from './community-relay-worker';
import { createRelayBinding } from './relay-binding';
import { startBlossomUpload } from './blossom-upload';
import { startBlossomFetch } from './blossom-fetch';
import { deleteBlossomBlob } from './blossom-delete';
import { nostrConnectionFactory } from './nostr-connection';
import { createSyncWorkerService } from './sync-worker-service';
import type { WorkerSyncMessage } from './sync-worker-protocol';

// A fixed module worker, loaded only by the explicit foreground mode-2 attachment.
// Its own HTTP response CSP supplies the configured-origin network exception.
const worker = self as unknown as {
  postMessage(message: WorkerSyncMessage, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (event: MessageEvent<unknown>) => void): void;
};
const service = createSyncWorkerService({
  build: __SYNC_BUILD__,
  post: (message, transfer) => (transfer ? worker.postMessage(message, [...transfer]) : worker.postMessage(message)),
  upload: (input, authorize, signal) => startBlossomUpload(input, {
    fetch: (url, init) => fetch(url, init),
    wallNowMs: () => Date.now(), monotonicNowMs: () => performance.now(),
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => { clearTimeout(timer); }; } },
    yieldTask(signal) { return new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 0); signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done();
    }); },
    authorize,
  }, signal),
  download: (input, signal) => startBlossomFetch(input, {
    fetch: (url, init) => fetch(url, init),
    monotonicNowMs: () => performance.now(),
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => { clearTimeout(timer); }; } },
    yieldTask(signal) { return new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 0); signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done();
    }); },
  }, signal),
  deleteBlob: (input, signal) => deleteBlossomBlob(input, {
    fetch: (url, init) => fetch(url, init),
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => { clearTimeout(timer); }; } },
  }, signal),
  binding: ({ instance, authenticate }) => createRelayBinding({
    principal: 'device-outbox', connectionNonce: instance,
    monotonicNowMs: () => performance.now(),
    yieldTask(signal) { return new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, 0); signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done();
    }); },
    connectionFactory: nostrConnectionFactory((endpoint) => new WebSocket(endpoint)),
    clock: { nowSeconds: () => Math.floor(Date.now() / 1000) },
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => { clearTimeout(timer); }; } },
    cancellation() { const cancellation = new AbortController(); return { signal: cancellation.signal, abort: () => cancellation.abort() }; },
    authenticate,
  }),
});
// Capture uses its own worker instance under the same verified response policy.
if (self.name === 'fathom-calendar-page') {
  self.addEventListener('message', (event: MessageEvent<unknown>) => {
    void fetchCapturePage(event.data, fetch).then(
      page => self.postMessage(page),
      () => self.postMessage({ failed: true }),
    );
  }, {once:true});
} else if (self.name === 'fathom-community') {
  // One read for one followed community's layer: it receives only the link's relays, publisher and identifier.
  self.addEventListener('message', (event: MessageEvent<unknown>) => {
    void fetchCommunityEvents(event.data).then(reply => self.postMessage(reply), () => self.postMessage({ failed: true }));
  }, { once: true });
} else if (self.name === 'fathom-private-calendar') {
  // One read for one followed private calendar (spec 09 B.8): it receives only the code's relays and calendar pubkey, hands the page the verified metas, and is told the live list.
  let answer: ((live: unknown) => void) | undefined;
  let started = false;
  self.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (!started) {
      started = true;
      void fetchPrivateCalendar(event.data, (metas) => new Promise<unknown>((resolve) => { answer = resolve; self.postMessage({ metas }); }))
        .then(reply => self.postMessage(reply), () => self.postMessage({ failed: true }));
      return;
    }
    const reply = answer;
    answer = undefined;
    const data = event.data as { live?: unknown } | null;
    reply?.(data && typeof data === 'object' ? data.live : null);
  });
} else if (self.name === 'fathom-model') {
  self.addEventListener('message', (event) => {
    void runModelJob(event.data, fetch).then(reply => self.postMessage(reply), () => self.postMessage({ failed:true }));
  }, { once:true });
} else worker.addEventListener('message', (event) => service.receive(event.data));
