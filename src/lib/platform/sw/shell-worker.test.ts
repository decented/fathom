import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it } from 'vitest';
import { CLOSURE_URL, NOTICES_URL } from '../package-files';
import { SYNC_WORKER_CSP } from '../browser/sync-worker-policy';
import { createShellWorker, FALLBACK, SHELL_PREFIX, SKIP_WAITING, SKIP_WAITING_ASKED } from './shell-worker';

// Spec 14 §2 and §7 (M2 final review F1, B1): a tab runs one version whole, and an origin that served the previous Fathom app hands over to this one.

const ORIGIN = 'https://fathom.test';
/** A build's entry module: Kit names a new one in every build, and the page names it. */
const entry = (build: string) => `/_app/immutable/entry/start.${build}.js`;
/** What a host serves for `/`: this build's page, naming its entry module. */
const page = (label: string, build = 'aaa') => `${label}:/ ${entry(build)}`;

/** A CacheStorage over maps, keyed by pathname: enough for the worker (`open`, `keys`, `delete`; `match`, `put`, `addAll` on a cache). */
function fakeCaches(serve: (url: URL) => Response) {
  const store = new Map<string, Map<string, Response>>();
  const cache = (name: string) => {
    const rows = store.get(name) ?? new Map<string, Response>();
    store.set(name, rows);
    return {
      async match(req: Request | string) {
        const path = typeof req === 'string' ? req : new URL(req.url).pathname;
        return rows.get(path)?.clone();
      },
      async put(req: Request | string, res: Response) {
        rows.set(typeof req === 'string' ? req : new URL(req.url).pathname, res);
      },
      async addAll(reqs: Request[]) {
        for (const r of reqs) rows.set(new URL(r.url).pathname, serve(new URL(r.url)));
      },
    };
  };
  const caches = {
    open: async (name: string) => cache(name),
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  } as unknown as CacheStorage;
  return { caches, store };
}

function setup(version: string, shell: string, fetched: string[] = []) {
  const { caches, store } = fakeCaches((url) => new Response(url.pathname === FALLBACK ? page(shell) : `${shell}:${url.pathname}`));
  const worker = createShellWorker({
    version,
    build: ['/_app/immutable/a.js', '/_app/immutable/lazy.js', entry('aaa')],
    files: ['/manifest.webmanifest', '/sw.js'],
    caches,
    fetch: async (r) => {
      fetched.push(new URL(r.url).pathname);
      return new Response(`network:${new URL(r.url).pathname}`);
    },
    origin: ORIGIN,
  });
  return { worker, store, fetched };
}
const nav = (path: string) => Object.defineProperty(new Request(ORIGIN + path), 'mode', { value: 'navigate' });
const text = async (p: Promise<Response> | null) => (p ? (await p).text() : null);

describe('the shell worker (14 §7: one version whole)', () => {
  it('precaches the build, the static files and the fallback, but not the kill-switch', async () => {
    const { worker, store } = setup('v1', 'one');
    await worker.install();
    expect([...store.get(`${SHELL_PREFIX}v1`)!.keys()].sort()).toEqual(['/', '/_app/immutable/a.js', '/_app/immutable/lazy.js', entry('aaa'), '/manifest.webmanifest'].sort());
  });

  it('answers package notice requests from the installed shell while offline', async () => {
    const list = '/third-party-notices.json', notices = '/third-party-notices.txt';
    const { caches, store } = fakeCaches(() => new Response(page('current')));
    const requests: string[] = [];
    let offline = false;
    const worker = createShellWorker({
      version: 'notices', build: [entry('aaa')], files: [], packageFiles: [list, notices], caches, origin: ORIGIN,
      fetch: async request => {
        if (offline) throw new Error('offline');
        requests.push(request.url);
        return new Response(request.url.endsWith('.json') ? '{"components":[]}' : 'Example licence');
      },
    });
    await worker.install();
    expect(requests.sort()).toEqual([ORIGIN + list, ORIGIN + notices]);
    offline = true;
    expect(await text(worker.respond(new Request(ORIGIN + list)))).toBe('{"components":[]}');
    expect(await text(worker.respond(new Request(ORIGIN + notices)))).toBe('Example licence');
    expect(worker.respond(new Request('https://elsewhere.test' + notices))).toBeNull();
    expect(store.get(worker.cacheName)?.has(notices)).toBe(true);
  });

  it('keeps working offline when a host omits a notice or returns the app shell in its place', async () => {
    const paths = ['/missing.txt', '/fallback.json', '/failed.txt', '/page.txt'];
    const { caches, store } = fakeCaches(() => new Response(page('current')));
    const worker = createShellWorker({
      version: 'partial', build: [entry('aaa')], files: [], packageFiles: paths, caches, origin: ORIGIN,
      fetch: async request => {
        if (request.url.endsWith('/missing.txt')) return new Response('Missing', { status: 404 });
        if (request.url.endsWith('/fallback.json')) return new Response('<html>Welcome</html>', { headers: { 'content-type': 'text/html' } });
        if (request.url.endsWith('/page.txt')) return new Response('<!doctype html>');
        throw new Error('offline');
      },
    });
    await worker.install();
    expect(await text(worker.respond(nav('/log')))).toBe(page('current'));
    expect([...store.get(worker.cacheName)!.keys()].sort()).toEqual(['/', entry('aaa')]);
  });

  it('answers a navigation from its own cache, never the network, so the HTML matches its chunks', async () => {
    const { worker, fetched } = setup('v1', 'one');
    await worker.install();
    expect(await text(worker.respond(nav('/log/abc')))).toBe(page('one'));
    expect(await text(worker.respond(nav('/')))).toBe(page('one'));
    expect(fetched).toEqual([]);
  });

  it('answers a precached chunk, lazy ones included, from the cache; another GET is left to the browser', async () => {
    const { worker, fetched } = setup('v1', 'one');
    await worker.install();
    expect(await text(worker.respond(new Request(`${ORIGIN}/_app/immutable/lazy.js`)))).toBe('one:/_app/immutable/lazy.js');
    expect(worker.respond(new Request(`${ORIGIN}/api/other`))).toBeNull();
    expect(worker.respond(new Request('https://elsewhere.test/_app/immutable/a.js'))).toBeNull();
    expect(worker.respond(new Request(`${ORIGIN}/_app/immutable/a.js`, { method: 'POST' }))).toBeNull();
    expect(fetched).toEqual([]);
  });

  it('preserves the transport worker response CSP when serving its versioned code offline', async () => {
    const path = '/_app/immutable/workers/sync-worker-entry-fixture.js';
    const { caches } = fakeCaches((url) => new Response(url.pathname === FALLBACK ? page('shell') : 'worker code', {
      headers: url.pathname === path ? { 'content-security-policy': SYNC_WORKER_CSP, 'content-type': 'text/javascript' } : {},
    }));
    const worker = createShellWorker({ version: 'worker-header', build: [entry('aaa'), path], files: [], caches, origin: ORIGIN,
      fetch: async () => { throw new Error('network unavailable'); } });
    await worker.install();
    const response = await worker.respond(new Request(ORIGIN + path));
    expect(response?.headers.get('content-security-policy')).toBe(SYNC_WORKER_CSP);
    expect(response?.headers.get('content-type')).toBe('text/javascript');
    expect(await response?.text()).toBe('worker code');
  });

  it('falls back to the network only for what it does not hold', async () => {
    const { worker, store, fetched } = setup('v1', 'one');
    await worker.install();
    store.get(`${SHELL_PREFIX}v1`)!.delete(FALLBACK);
    expect(await text(worker.respond(nav('/plan')))).toBe('network:/plan');
    expect(fetched).toEqual(['/plan']);
  });

  it('a new version keeps its own cache; the old shell goes only when it activates, and no other cache is touched', async () => {
    // One storage, two builds: `serve` answers whichever build is installing.
    let building = 'one';
    const { caches, store } = fakeCaches((url) => new Response(url.pathname === FALLBACK ? page(building) : `${building}:${url.pathname}`));
    const make = (version: string) => createShellWorker({ version, build: [entry('aaa')], files: [], caches, fetch: async () => new Response('network'), origin: ORIGIN });
    const v1 = make('v1');
    await v1.install();
    store.set('workbox-precache-old', new Map());
    building = 'two';
    const v2 = make('v2');
    await v2.install();
    // v2 is installed beside v1 and waiting: v1 still answers from its own cache, whole.
    expect(await text(v1.respond(nav('/x')))).toBe(page('one'));
    expect(await text(v2.respond(nav('/x')))).toBe(page('two'));
    expect([...store.keys()].sort()).toEqual(['fathom-shell-v1', 'fathom-shell-v2', 'workbox-precache-old']);
    await v2.activate();
    expect([...store.keys()].sort()).toEqual(['fathom-shell-v2', 'workbox-precache-old']);
  });

  it('stores the shell again as a plain response when the host redirected `/`', async () => {
    const redirected = Object.defineProperty(new Response(`shell ${entry('aaa')}`), 'redirected', { value: true });
    const rows = new Map<string, Response>([[FALLBACK, redirected]]);
    const cache = {
      addAll: async () => undefined,
      match: async (p: string) => {
        const r = rows.get(p);
        return r && !r.redirected ? r.clone() : r;
      },
      put: async (p: string, r: Response) => void rows.set(p, r),
    };
    const worker = createShellWorker({ version: 'v1', build: [entry('aaa')], files: [], caches: { open: async () => cache } as unknown as CacheStorage, fetch: async () => new Response(), origin: ORIGIN });
    await worker.install();
    const stored = rows.get(FALLBACK)!;
    expect(stored.redirected).toBe(false);
    expect(await stored.text()).toBe(`shell ${entry('aaa')}`);
  });

  it('fails the install, and leaves no cache, when the page served for `/` is another build (a deploy landed during the install)', async () => {
    // The host serves the NEW build's page (entry bbb) while this worker precaches the OLD build's files (entry aaa).
    const { caches, store } = fakeCaches((url) => new Response(url.pathname === FALLBACK ? page('new', 'bbb') : `old:${url.pathname}`));
    const worker = createShellWorker({ version: 'v1', build: [entry('aaa'), '/_app/immutable/a.js'], files: [], caches, fetch: async () => new Response('n'), origin: ORIGIN });
    await expect(worker.install()).rejects.toThrow(/not this build's.*start\.aaa\.js/);
    expect([...store.keys()]).toEqual([]);
    // The retry, once the host serves one build, installs.
    const retry = fakeCaches((url) => new Response(url.pathname === FALLBACK ? page('old') : `old:${url.pathname}`));
    await createShellWorker({ version: 'v1', build: [entry('aaa')], files: [], caches: retry.caches, fetch: async () => new Response('n'), origin: ORIGIN }).install();
    expect([...retry.store.keys()]).toEqual(['fathom-shell-v1']);
  });

  it('fails the install when the build names no entry files, so the check cannot pass by finding nothing to look for', async () => {
    const { caches } = fakeCaches((url) => new Response(url.pathname === FALLBACK ? page('one') : 'x'));
    await expect(createShellWorker({ version: 'v1', build: ['/_app/immutable/a.js'], files: [], caches, fetch: async () => new Response('n'), origin: ORIGIN }).install()).rejects.toThrow(/no entry files/);
  });

  it('is wired with no clients.claim, and skipWaiting only on a page\'s message', () => {
    const source = readFileSync('src/service-worker.ts', 'utf8').replace(/\/\/.*$/gm, '');
    expect(source).not.toMatch(/clients\.claim|\.claim\(/);
    expect(source.match(/skipWaiting/g)).toHaveLength(1);
    expect(source).toMatch(/addEventListener\('message',[^]*?!== SKIP_WAITING\) return;\s*event\.waitUntil\(sw\.skipWaiting\(\)\)/);
  });

  it('keeps the actual message event alive until a deferred worker takeover finishes', async () => {
    const handlers: Record<string, (event: { data: unknown; source?: { postMessage(m: unknown): void }; waitUntil(promise: Promise<unknown>): void }) => void> = {};
    let finishTakeover!: () => void;
    const takeover = new Promise<void>((resolve) => { finishTakeover = resolve; });
    let calls = 0;
    const scope = {
      location: { origin: ORIGIN }, caches: {},
      addEventListener: (type: string, handler: typeof handlers[string]) => { handlers[type] = handler; },
      skipWaiting: () => { calls++; return takeover; },
    };
    // Execute the real entrypoint with Kit's generated build list stubbed. This
    // checks event wiring, not just the pure cache worker's implementation.
    const source = transpileModule(readFileSync('src/service-worker.ts', 'utf8'), { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText;
    runInNewContext(source, { self: scope, exports: {}, require: (id: string) => {
      if (id === '$service-worker') return { version: 'deferred-test', build: [entry('aaa')], files: [] };
      if (id === './lib/platform/package-files') return { CLOSURE_URL, NOTICES_URL };
      if (id === './lib/platform/sw/shell-worker') return { createShellWorker, SKIP_WAITING, SKIP_WAITING_ASKED };
      throw new Error(`unexpected worker import: ${id}`);
    } });
    expect(calls).toBe(0); // loading/registering handlers never activates a waiting worker
    const pending: Promise<unknown>[] = [];
    for (const data of [null, undefined, {}, { type: 'another-message' }]) handlers['message']!({ data, waitUntil: (p) => { pending.push(p); } });
    expect(calls).toBe(0);
    expect(pending).toEqual([]);
    const answers: [unknown, number][] = [];
    handlers['message']!({ data: { type: SKIP_WAITING }, source: { postMessage: (m) => void answers.push([m, calls]) }, waitUntil: (p) => { pending.push(p); } });
    expect(calls).toBe(1);
    expect(answers).toEqual([[{ type: SKIP_WAITING_ASKED }, 1]]); // the asking page is told, after skipWaiting was called
    expect(pending).toEqual([takeover]);
    let eventAlive = true;
    const eventLifetime = Promise.all(pending).then(() => { eventAlive = false; });
    await Promise.resolve();
    await Promise.resolve();
    expect(eventAlive).toBe(true); // the browser cannot discard the unresolved message task
    finishTakeover();
    await eventLifetime;
    expect(eventAlive).toBe(false);
  });
});

describe('static/sw.js: the kill-switch for the previous Fathom app (B1)', () => {
  const source = readFileSync('static/sw.js', 'utf8');

  function run(caches: string[]) {
    const handlers: Record<string, (e: unknown) => void> = {};
    const log: string[] = [];
    const pages = [{ url: 'https://fathom.test/log', navigate: async (u: string) => void log.push(`navigate ${u}`) }];
    const scope = {
      addEventListener: (type: string, fn: (e: unknown) => void) => void (handlers[type] = fn),
      skipWaiting: () => void log.push('skipWaiting'),
      caches: { keys: async () => caches, delete: async (k: string) => void log.push(`delete ${k}`) },
      registration: { unregister: async () => void log.push('unregister') },
      clients: { matchAll: async (o: { type: string; includeUncontrolled: boolean }) => (o.type === 'window' && o.includeUncontrolled ? pages : []) },
    };
    runInNewContext(source, { self: scope, caches: scope.caches });
    return { handlers, log };
  }

  it('takes over at once, deletes the old app caches but not the new shell, unregisters, and reloads open pages', async () => {
    const { handlers, log } = run(['workbox-precache-v2-https://fathom.test/', 'fathom-shell-abc', 'workbox-runtime']);
    handlers['install']!({});
    expect(log).toEqual(['skipWaiting']);
    let done: Promise<unknown> = Promise.resolve();
    handlers['activate']!({ waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
    expect(log).toEqual(['skipWaiting', 'delete workbox-precache-v2-https://fathom.test/', 'delete workbox-runtime', 'unregister', 'navigate https://fathom.test/log']);
  });

  it('answers no request itself', () => {
    const { handlers } = run([]);
    expect(handlers['fetch']!({ respondWith: () => { throw new Error('answered'); } })).toBeUndefined();
  });
});
