import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { WorkerStartupOwnershipFixture } from './fixtures/worker-startup-ownership';
interface BrowserGlobal { workerStartupOwnership: WorkerStartupOwnershipFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '', tls: { key: Buffer; cert: Buffer }, policy = '';
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-worker-startup-owned-native-')); assets = resolve(directory, 'assets');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', resolve(directory, 'key.pem'), '-out', resolve(directory, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  tls = { key: await readFile(resolve(directory, 'key.pem')), cert: await readFile(resolve(directory, 'cert.pem')) };
  policy = (JSON.parse(await readFile(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: { fixture: resolve(ROOT, 'test/e2e/fixtures/worker-startup-ownership.ts'), 'startup-worker': resolve(ROOT, 'src/lib/platform/browser/sync-worker-entry.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_WORKER_STARTUP_OWNED_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });

for (const mode of ['aborted-preflight', 'active-endpoint'] as const) test(`native Worker startup ownership ${mode}`, async ({ page }) => {
  const errors: string[] = [], frames: string[] = [], snapshots: unknown[] = [];
  const workers: { closed: boolean; retired: Promise<void> }[] = [];
  let device = '', connections = 0, workerFetches = 0, held: ServerResponse | null = null;
  const serveWorker = async (response: ServerResponse) => { response.writeHead(200, { 'content-type': 'text/javascript', 'content-security-policy': policy }).end(await readFile(resolve(assets, 'startup-worker.js'))); };
  const release = async () => { const response = held; held = null; if (response) await serveWorker(response); };
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Actual Worker startup ownership</title>'); return; }
    if (path === '/startup-worker.js') {
      workerFetches++;
      if (mode === 'aborted-preflight') { assert.equal(held, null); held = response; return; }
      await serveWorker(response); return;
    }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { errors.push('unexpected path ' + path); response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
  })().catch(error => { errors.push(String(error)); response.writeHead(404).end(); }); });
  const wss = new WebSocketServer({ server });
  wss.on('connection', peer => {
    connections++;
    peer.on('message', raw => { try {
      const frame = raw.toString(); frames.push(frame); const [verb, event] = JSON.parse(frame);
      assert.equal(verb, 'EVENT'); assert.equal(verifyEvent(event), true); assert.equal(event.pubkey, device); assert.equal(event.kind, 4460);
      peer.send(JSON.stringify(['OK', event.id, true, '']));
    } catch (error) { errors.push(String(error)); } });
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`, endpoint = origin.replace('https:', 'wss:') + '/actual-pool';
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => { let retire!: () => void; const state = { closed: false, retired: new Promise<void>(yes => { retire = yes; }) }; workers.push(state); worker.once('close', () => { state.closed = true; retire(); }); });
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerStartupOwnership.report());
  try {
    await page.goto(origin);
    await page.evaluate(async ({ endpoint, resistant }) => { const path = '/fixture.js'; const module = await import(/* @vite-ignore */ path); (globalThis as unknown as BrowserGlobal).workerStartupOwnership = await module.createWorkerStartupOwnershipFixture(endpoint, resistant); }, { endpoint, resistant: mode === 'aborted-preflight' });
    device = (await report()).device;
    if (mode === 'aborted-preflight') {
      await expect.poll(() => held !== null).toBe(true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerStartupOwnership.abort());
      await expect.poll(async () => (await report()).logical).toBe('AbortError');
      const blocked = await report(); snapshots.push({ phase: 'real-native-fetch-still-awaiting-server-headers', blocked });
      assert.equal(blocked.startup, 'pending'); assert.equal(blocked.nativeConstructions, 0); assert.equal(workerFetches, 1); assert.equal(workers.length, 0);
      await release();
      await expect.poll(async () => (await report()).startup).toBe('settled');
      const after = await report(); snapshots.push({ phase: 'real-late-response-cleaned', after });
      assert.equal(after.logical, 'AbortError'); assert.equal(after.nativeConstructions, 0); assert.equal(after.cleanup, 'unassigned'); assert.equal(connections, 0);
    } else {
      await expect.poll(async () => (await report()).messages.some(m => m.type === 'ready')).toBe(true);
      await expect.poll(async () => (await report()).startup).toBe('settled');
      const wire = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerStartupOwnership.publish());
      await expect.poll(async () => (await report()).messages.some(m => m.type === 'publication-settled')).toBe(true);
      const active = await report(); snapshots.push({ phase: 'startup-ended-real-worker-and-relay-still-live', active });
      assert.equal(active.cleanup, 'pending'); assert.equal(active.nativeConstructions, 1); assert.equal(wss.clients.size, 1); assert.equal(workers[0]!.closed, false);
      assert.deepEqual(frames, ['["EVENT",' + wire + ']']); assert.equal(connections, 1); assert.equal(workerFetches, 2); assert.equal(workers.length, 1);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerStartupOwnership.retirePool());
      await expect.poll(async () => (await report()).messages.some(m => m.type === 'pool-retired')).toBe(true);
      await expect.poll(() => wss.clients.size).toBe(0);
      const retiredPool = await report(); snapshots.push({ phase: 'service-pool-retired-endpoint-still-owned', retiredPool });
      assert.equal(retiredPool.cleanup, 'pending'); assert.equal(workers[0]!.closed, false);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerStartupOwnership.terminate());
      await expect.poll(async () => (await report()).cleanup).toBe('settled');
      // Playwright's close observation is independent test instrumentation. It is
      // not returned by the production endpoint as native retirement authority.
      await expect.poll(() => workers[0]!.closed).toBe(true);
    }
    const final = await report(); assert.equal(final.receipt, null); assert.equal(final.actualFetches, 1); assert.deepEqual(final.errors, []); assert.deepEqual(errors, []);
  } finally {
    await release();
    try {
      if (!page.isClosed()) { await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerStartupOwnership?.close()); await page.close(); }
      await page.context().close(); await Promise.all(workers.map(worker => worker.retired));
    } finally {
      if (process.env.FATHOM_WORKER_STARTUP_OWNED_EVIDENCE) await writeFile(process.env.FATHOM_WORKER_STARTUP_OWNED_EVIDENCE + '.' + mode + '.json', JSON.stringify({ snapshots, frames, connections, workerFetches,
        workersClosedAfterContextTeardown: workers.every(w => w.closed), scope: 'Actual native fetch/Response/fixed Worker/Core/IDB/WebLocks/loopback TLS; endpoint cleanup-call bodies separate from native thread/network-pool/Source/Root/receipt authority' }, null, 2) + '\n');
      for (const peer of wss.clients) peer.terminate();
      await new Promise<void>(yes => wss.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes()));
    }
  }
});
