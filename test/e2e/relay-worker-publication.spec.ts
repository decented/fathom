import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import { build } from 'vite';
import type { WorkerPublicationFixture } from './fixtures/worker-publication';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { createRelay, type RelayOptions } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// worker-publication.spec.ts ported onto the shared fixtures: the relay is the store-and-forward relay fixture (not a scripted socket) and the page is served by the Worker-header
// origin. The Worker is the real fixed Worker graph built with the page fixture; its response policy comes from the same `_headers` grammar the production build uses.
interface BrowserGlobal { workerPublication: WorkerPublicationFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE_POLICY = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
let directory = '', assets = '', policy = '';
const tls = selfSignedTls();
test.describe.configure({ mode: 'serial' });
test.use(appOriginUse);
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-relay-worker-publication-')); assets = resolve(directory, 'assets');
  policy = (JSON.parse(await readFile(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: { fixture: resolve(ROOT, 'test/e2e/fixtures/worker-publication.ts'), 'owned-worker': resolve(ROOT, 'src/lib/platform/browser/sync-worker-entry.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
  await writeFile(resolve(assets, 'index.html'), '<!doctype html><title>Relay Worker publication</title>');
});
test.afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

for (const mode of ['open', 'auth-required'] as const) test(`owned Worker publication reaches the relay fixture (${mode})`, async ({ page }) => {
  const relayOptions: Partial<RelayOptions> = mode === 'auth-required' ? { auth: { kinds: [4460] } } : {};
  const relay = await createRelay({ tls, ...relayOptions });
  const origin = await createAppOrigin({ tls, mounts: { '/fixture/': assets },
    headers: `/fixture/\n  Content-Security-Policy: ${PAGE_POLICY}\n/fixture/owned-worker.js\n  Content-Security-Policy: ${policy}\n` });
  const errors: string[] = [], workers: { retired: Promise<void> }[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => { let retire!: () => void; workers.push({ retired: new Promise<void>(yes => { retire = yes; }) }); worker.once('close', () => retire()); });
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.report());
  const terminal = async (request: string) => {
    await expect.poll(async () => (await report()).messages.filter(message => 'request' in message && message.request === request && ['publication-settled', 'publication-retirement-failed'].includes(message.type)).length).toBe(1);
    return (await report()).messages.filter(message => 'request' in message && message.request === request);
  };
  try {
    await page.goto(origin.origin + '/fixture/');
    await page.evaluate(async ([endpoint, entry, realClock]) => {
      const path = '/fixture/fixture.js'; const module = await import(/* @vite-ignore */ path);
      (globalThis as unknown as BrowserGlobal).workerPublication = await module.createWorkerPublicationFixture(endpoint, entry, realClock);
    }, [relay.endpoint, '/fixture/owned-worker.js', mode === 'auth-required'] as const);
    await expect.poll(async () => (await report()).messages.some(message => message.type === 'ready')).toBe(true);
    const first = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.start());

    // The relay fixture stores exactly what the Worker sent.
    await expect.poll(() => relay.events().length).toBe(1);
    assert.equal(relay.events()[0]!.id, first.id); assert.equal(relay.events()[0]!.kind, 4460);
    assert.ok(relay.received.includes('["EVENT",' + first.wire + ']'));
    const messages = await terminal('owned-1');
    assert.deepEqual(messages.find(message => message.type === 'publication-result'), { type: 'publication-result', scope: messages[0]!.scope, request: 'owned-1', outcome: { kind: 'accepted' } });
    if (mode === 'auth-required') {
      const state = await report();
      assert.ok(state.authStarted >= 1, 'the relay challenge must reach actual Core');
      assert.equal(relay.connections[0]!.authenticated.has(state.device), true);
    } else assert.equal(relay.received.some(frame => frame.startsWith('["AUTH"')), false);

    // The same event again: the relay answers "duplicate:" and the Worker still settles it as accepted, on the same connection.
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.start('again'));
    const again = await terminal('again');
    assert.deepEqual(again.find(message => message.type === 'publication-result'), { type: 'publication-result', scope: again[0]!.scope, request: 'again', outcome: { kind: 'accepted' } });
    assert.equal(relay.events().length, 1); assert.equal(relay.connections.length, 1);

    const after = await report(); assert.deepEqual(after.errors, []); assert.equal(after.receipt, null); assert.deepEqual(errors, []);
    // Worker deployment preflight and execution fetches both went through the header-applying origin.
    assert.equal(origin.requests.filter(request => request.path === '/fixture/owned-worker.js').length, 2); assert.equal(workers.length, 1);
    assert.deepEqual(origin.requests.filter(request => request.status >= 400), []);
  } finally {
    try {
      if (!page.isClosed()) {
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication?.shutdown());
        await expect.poll(() => relay.openConnections).toBe(0);
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication?.close());
        await page.close();
      }
      await Promise.all(workers.map(worker => worker.retired));
    } finally { await relay.close(); await origin.close(); }
  }
});
