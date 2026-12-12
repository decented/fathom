// The service worker's logic (spec 14 §2 and §7; M2 plan decision 13), apart from the worker globals so a test can drive it with fakes.
//
// A tab always runs ONE version whole: navigations and every precached file are answered from this worker's own versioned cache, never from the network
// (the network only for something this build did not precache). A new version installs beside the old one and takes over only when every tab of the old
// one has closed, because the worker is wired with no `skipWaiting` and no `clients.claim`. So the HTML a tab loads and the chunks it imports later always
// come from the same build, online or off, and an update never replaces the app under a person mid-entry.

import { readPackageFile } from '../package-files';

/** Only caches carrying this prefix are this worker's own; the activate step never touches any other cache of the origin. */
export const SHELL_PREFIX = 'fathom-shell-';
/**
 * The SPA fallback (svelte.config.js `fallback: '200.html'`) is in neither `build` nor `files`. It is fetched as `/`: the app has no prerendered page, so every
 * host that serves the app answers `/` with the fallback (spec 14 §2 hosting: `/` is a plain 200), which `vite preview` does too.
 */
export const FALLBACK = '/';
/** The kill-switch worker for origins that once served the previous Fathom app (static/sw.js). It is a file of its own, not part of the shell. */
export const KILL_SWITCH = '/sw.js';
/** The message a page sends a waiting worker after the person pressed Reload on the update screen: the one occasion on which the worker takes over without waiting. */
export const SKIP_WAITING = 'fathom-skip-waiting';
/**
 * The waiting worker's answer to SKIP_WAITING, posted to the asking page right after it has called `skipWaiting`. The page then knows the browser was asked, so a worker
 * still waiting at its next check had its takeover dropped, and the page re-arms it with a navigation in a hidden frame (src/lib/ui/shell/reload.ts). The page itself
 * still reloads only once the takeover is done.
 */
export const SKIP_WAITING_ASKED = 'fathom-skip-waiting-asked';
/** Kit's entry modules (`start` and `app`): the page names them, and each build's have names of their own. */
const ENTRY_PREFIX = '/_app/immutable/entry/';

export interface ShellWorkerConfig {
  /** Kit's `version`: names the cache. */
  version: string;
  /** Kit's `build` (the app's own files) and `files` (static): both are precached. */
  build: readonly string[];
  files: readonly string[];
  /** Also try to store the notices written by the static adapter after Kit builds its file list. */
  packageFiles?: readonly string[];
  caches: CacheStorage;
  fetch: (request: Request) => Promise<Response>;
  /** The worker's own origin: other origins are never answered. */
  origin: string;
}

export interface ShellWorker {
  readonly cacheName: string;
  readonly precache: readonly string[];
  install(): Promise<void>;
  activate(): Promise<void>;
  /** The answer for this request, or null when the browser should handle it as it would without a worker. */
  respond(request: Request): Promise<Response> | null;
}

export function createShellWorker(cfg: ShellWorkerConfig): ShellWorker {
  const cacheName = `${SHELL_PREFIX}${cfg.version}`;
  const precache = [...new Set([...cfg.build, ...cfg.files, FALLBACK])].filter((p) => p !== KILL_SWITCH);
  const precached = new Set(precache);
  const packageFiles = new Set(cfg.packageFiles);

  async function install(): Promise<void> {
    const cache = await cfg.caches.open(cacheName);
    // `reload` skips the HTTP cache so the precache holds exactly this build.
    await cache.addAll(precache.map((url) => new Request(new URL(url, cfg.origin), { cache: 'reload' })));
    // A navigation (redirect mode `manual`) answered with a response marked `redirected` is a network error, and `addAll` keeps that mark when the host
    // redirected `/`. The shell is stored again as a plain response, so an offline open cannot fail on it.
    const shell = await cache.match(FALLBACK);
    if (shell?.redirected) await cache.put(FALLBACK, new Response(shell.body, { status: shell.status, statusText: shell.statusText, headers: shell.headers }));
    // A deploy can land while this worker installs, and a host that keeps the old build's immutable files still serves them: `/` could then be the NEW build's page over
    // the OLD build's chunks, and every offline open would fail for this worker's whole life. The shell must name this build's own entry files, or the install fails (it is retried).
    const page = await (await cache.match(FALLBACK))?.text();
    const entries = cfg.build.filter((p) => p.startsWith(ENTRY_PREFIX));
    const missing = page === undefined || entries.length === 0 ? entries : entries.filter((p) => !page.includes(p));
    if (page === undefined || entries.length === 0 || missing.length > 0) {
      await cfg.caches.delete(cacheName);
      throw new Error(`shell worker: the page served for / is not this build's (${page === undefined ? 'not cached' : entries.length === 0 ? 'the build names no entry files' : `it does not name ${missing.join(', ')}`})`);
    }
    // A response can be absent, the host's HTML fallback or too large for the remaining quota.
    // Keep a usable shell in all three cases. Bound the extra network wait on slower connections.
    await Promise.allSettled([...packageFiles].map(async path => {
      const text = await readPackageFile(path, () => cfg.fetch(new Request(new URL(path, cfg.origin), {
        cache: 'reload', redirect: 'error', signal: AbortSignal.timeout(5000),
      })));
      if (!text) return;
      const type = path.endsWith('.json') ? 'application/json' : 'text/plain';
      await cache.put(path, new Response(text, { headers: { 'content-type': type + '; charset=utf-8' } }));
    }));
  }

  async function activate(): Promise<void> {
    // Old shells (this worker's own `fathom-shell-*` caches) go only when this worker takes over, which happens once every tab of the old version has closed.
    for (const key of await cfg.caches.keys()) if (key.startsWith(SHELL_PREFIX) && key !== cacheName) await cfg.caches.delete(key);
  }

  async function fromShell(path: string, request: Request): Promise<Response> {
    const cached = await (await cfg.caches.open(cacheName)).match(path);
    return cached ?? cfg.fetch(request);
  }

  function respond(request: Request): Promise<Response> | null {
    if (request.method !== 'GET') return null;
    const url = new URL(request.url);
    if (url.origin !== cfg.origin) return null;
    // A precached file (a chunk, the manifest, an icon) is answered from the cache, also when opened as a page of its own.
    if (precached.has(url.pathname) && url.pathname !== FALLBACK) return fromShell(url.pathname, request);
    if (request.mode !== 'navigate' && packageFiles.has(url.pathname)) return fromShell(url.pathname, request);
    // Every other navigation is a route of the client-only app: the shell of this version.
    if (request.mode === 'navigate') return fromShell(FALLBACK, request);
    return null;
  }

  return { cacheName, precache, install, activate, respond };
}
