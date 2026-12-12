/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { build, files, version } from '$service-worker';
import { CLOSURE_URL, NOTICES_URL } from './lib/platform/package-files';
import { createShellWorker, SKIP_WAITING, SKIP_WAITING_ASKED } from './lib/platform/sw/shell-worker';

// The service worker (spec 14 §2 and §7; M2 plan decision 13): precaches the app shell so the web app opens offline, and answers navigations and every
// precached file from its own versioned cache (src/lib/platform/sw/shell-worker.ts), so a tab runs one version whole. It never calls `clients.claim`, and
// `skipWaiting` only when a page asks for it after the person pressed Reload on the "updated in another tab" screen (src/lib/ui/shell/reload.ts): otherwise a new
// worker waits until every tab of the old version has closed, so an update applies on the next open and never replaces the app under a person mid-entry. (Kit's `version.pollInterval` is 0, so the page never reloads itself either.)

const sw = self as unknown as ServiceWorkerGlobalScope;
const worker = createShellWorker({ version, build, files, packageFiles: [CLOSURE_URL, NOTICES_URL], caches: sw.caches, fetch: (r) => fetch(r), origin: sw.location.origin });

sw.addEventListener('install', (event) => event.waitUntil(worker.install()));
sw.addEventListener('activate', (event) => event.waitUntil(worker.activate()));
sw.addEventListener('message', (event) => {
  if ((event.data as { type?: unknown } | null)?.type !== SKIP_WAITING) return;
  // The takeover is asynchronous: keep this message event alive until it
  // completes, including when the old worker needs time to stop.
  event.waitUntil(sw.skipWaiting());
  // Then tell the page the browser has been asked: reload.ts re-arms a takeover the browser dropped only after this answer.
  try {
    event.source?.postMessage({ type: SKIP_WAITING_ASKED });
  } catch (e) {
    console.error(e);
  }
});
sw.addEventListener('fetch', (event) => {
  const answer = worker.respond(event.request);
  if (answer) event.respondWith(answer);
});
