import { readFileSync } from 'node:fs';
import { resolve, sep, extname } from 'node:path';
import { runInContext, createContext } from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';

/** This worker executes trusted emitted JS, not hostile code. Network fetch is
 * replaced and CacheStorage only reads local build files. Parent enforces the
 * hard wall deadline and terminates this entire thread on every outcome. */
async function probe({ dir, assets }) {
  if (typeof dir !== 'string' || !Array.isArray(assets) || !assets.length || new Set(assets).size !== assets.length)
    throw new Error('shell precache probe input is invalid');
  const root = resolve(dir), origin = 'https://fathom-build.invalid';
  const location = new URL('/service-worker.js', origin);
  const namespaces = new Map(), listeners = new Map(), network = [];
  function keyOf(input) {
    const method = typeof input === 'string' || input instanceof URL ? 'GET' : input?.method ?? 'GET';
    const value = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    if (typeof value !== 'string') throw new Error('invalid precache request');
    const url = new URL(value, origin); url.hash = '';
    if (url.origin !== origin || method !== 'GET') throw new Error('nonlocal or non-GET shell cache request');
    return url.href;
  }
  function builtFile(url) {
    const pathname = decodeURIComponent(new URL(url).pathname);
    const file = pathname === '/' ? resolve(root, 'index.html') : resolve(root, '.' + pathname);
    if (!file.startsWith(root + sep)) throw new Error('shell cache path escapes build');
    return file;
  }
  function responseFor(url) {
    const file = builtFile(url), extension = extname(file);
    return new Response(readFileSync(file), { status: 200, headers: { 'content-type':
      extension === '.js' ? 'text/javascript' : extension === '.html' ? 'text/html' : extension === '.css' ? 'text/css' : 'application/octet-stream' } });
  }
  function matchingKeys(entries, input, options = {}) {
    const requested = new URL(keyOf(input));
    return [...entries.keys()].filter((key) => {
      if (!options.ignoreSearch) return key === requested.href;
      const candidate = new URL(key);
      return candidate.origin === requested.origin && candidate.pathname === requested.pathname;
    });
  }
  function cacheFor(entries) {
    return {
      async addAll(inputs) {
        // Match Cache.addAll atomicity: resolve and validate all inputs before writes.
        const planned = [...inputs].map((input) => { const key = keyOf(input); return [key, responseFor(key)]; });
        if (new Set(planned.map(([key]) => key)).size !== planned.length) throw new Error('duplicate shell cache request');
        for (const [key, response] of planned) entries.set(key, response);
      },
      async add(input) { return this.addAll([input]); },
      async match(input, options) { const key = matchingKeys(entries, input, options)[0]; return key === undefined ? undefined : entries.get(key).clone(); },
      async matchAll(input, options) {
        const keys = input === undefined ? [...entries.keys()] : matchingKeys(entries, input, options);
        return keys.map((key) => entries.get(key).clone());
      },
      async put(input, response) {
        const key = keyOf(input);
        if (!(response instanceof Response)) throw new Error('invalid shell cache response');
        entries.set(key, response.clone());
      },
      async keys(input, options) {
        const keys = input === undefined ? [...entries.keys()] : matchingKeys(entries, input, options);
        return keys.map((key) => new Request(key));
      },
      async delete(input, options) {
        const keys = matchingKeys(entries, input, options);
        for (const key of keys) entries.delete(key);
        return keys.length > 0;
      },
    };
  }
  const caches = {
    async open(name) {
      if (typeof name !== 'string') throw new Error('invalid shell cache name');
      if (!namespaces.has(name)) namespaces.set(name, new Map());
      return cacheFor(namespaces.get(name));
    },
    async keys() { return [...namespaces.keys()]; },
    async has(name) { return namespaces.has(name); },
    async delete(name) { return namespaces.delete(name); },
    async match(input, options = {}) {
      const held = options.cacheName === undefined ? [...namespaces.values()] : [namespaces.get(options.cacheName)].filter(Boolean);
      for (const entries of held) { const response = await cacheFor(entries).match(input, options); if (response) return response; }
      return undefined;
    },
  };
  const fetch = (input) => {
    network.push(typeof input === 'string' ? input : input?.url ?? 'unknown');
    return Promise.reject(new Error('shell precache attempted network fallback'));
  };
  const scope = { location, caches, fetch,
    addEventListener(type, fn) {
      if (typeof fn !== 'function') throw new Error('invalid shell event listener');
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const context = createContext({ self: scope, location, caches, fetch, URL, Request, Response, Headers });
  runInContext(readFileSync(resolve(root, 'service-worker.js'), 'utf8'), context, { timeout: 1000 });
  function dispatch(type, event) {
    context.__listeners = listeners.get(type) ?? [];
    context.__event = event;
    runInContext('for (const listener of __listeners) listener(__event);', context, { timeout: 1000 });
  }
  function lifetime() {
    const pending = [];
    return {
      waitUntil(promise) {
        const observed = Promise.resolve(promise);
        void observed.catch(() => {});
        pending.push(observed);
      },
      async settle() {
        if (!pending.length) throw new Error('shell precache install lifetime is missing');
        let index = 0;
        while (index < pending.length) { const batch = pending.slice(index); index = pending.length; await Promise.all(batch); }
      },
      async finishOptional() {
        let index = 0;
        while (index < pending.length) { const batch = pending.slice(index); index = pending.length; await Promise.all(batch); }
      },
    };
  }
  const install = lifetime(); dispatch('install', { waitUntil: install.waitUntil }); await install.settle();
  const expected = assets.map((asset) => {
    if (typeof asset !== 'string' || !asset.startsWith('/') || new URL(asset, origin).pathname !== asset || new URL(asset, origin).origin !== origin)
      throw new Error('worker asset must be an exact local path without query or fragment');
    return { key: keyOf(asset), bytes: readFileSync(builtFile(keyOf(asset))) };
  });
  async function requireStored(key) {
    if (!await caches.match(key)) throw new Error(`worker asset is absent from surviving exact shell cache keys: ${new URL(key).pathname}`);
  }
  for (const { key, bytes } of expected) {
    await requireStored(key);
    let responsePromise = null;
    const life = lifetime();
    dispatch('fetch', { request: new Request(key), waitUntil: life.waitUntil,
      respondWith(promise) {
        if (responsePromise !== null) throw new Error('shell fetch responded more than once');
        responsePromise = Promise.resolve(promise); void responsePromise.catch(() => {});
      },
    });
    if (responsePromise === null) throw new Error('shell fetch handler did not respond for worker asset');
    const response = await responsePromise;
    if (!(response instanceof Response) || response.status !== 200 || response.redirected
      || !Buffer.from(await response.arrayBuffer()).equals(bytes)) throw new Error('shell fetch did not serve exact emitted worker bytes');
    await life.finishOptional();
    if (network.length) throw new Error('shell precache attempted network fallback');
  }
  for (const { key } of expected) await requireStored(key);
  if (network.length) throw new Error('shell precache attempted network fallback');
}

if (!parentPort) throw new Error('shell precache probe requires its bounded runner');
// Keep unresolved async installs alive until the parent deadline can kill them.
parentPort.on('message', () => {});
try { await probe(workerData); parentPort.postMessage({ ok: true }); }
catch (error) { parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : 'invalid shell precache' }); }
finally { parentPort.close(); }
