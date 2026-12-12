import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { createServer as createTcpServer, createConnection, type AddressInfo, type Socket } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { WorkerPoolRetirementFixture } from './fixtures/worker-pool-retirement';
interface BrowserGlobal { workerPoolRetirement: WorkerPoolRetirementFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '', tls: { key: Buffer; cert: Buffer }, policy = '';
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-worker-pool-retirement-native-')); assets = resolve(directory, 'assets');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', resolve(directory, 'key.pem'), '-out', resolve(directory, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  tls = { key: await readFile(resolve(directory, 'key.pem')), cert: await readFile(resolve(directory, 'cert.pem')) };
  policy = (JSON.parse(await readFile(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: { fixture: resolve(ROOT, 'test/e2e/fixtures/worker-pool-retirement.ts'), 'retirement-worker': resolve(ROOT, 'src/lib/platform/browser/sync-worker-entry.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_WORKER_POOL_RETIREMENT_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });

for (const mode of ['idle', 'active', 'queued-core-auth'] as const) test(`native Worker pool retirement ${mode}`, async ({ page }) => {
  const errors: string[] = [], frames: string[] = [], snapshots: unknown[] = [], rawSockets = new Set<Socket>();
  const workers: { closed: boolean; retired: Promise<void> }[] = [];
  let device = '', connections = 0, workerFetches = 0, hold = false, heldBytes = 0;
  const held: { upstream: Socket; bytes: Buffer }[] = [];
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Actual Worker pool retirement</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { errors.push('unexpected path ' + path); response.writeHead(404).end(); return; }
    if (path === '/retirement-worker.js') workerFetches++;
    response.writeHead(200, { 'content-type': 'text/javascript', ...(path === '/retirement-worker.js' ? { 'content-security-policy': policy } : {}) }).end(await readFile(file));
  })().catch(error => { errors.push(String(error)); response.writeHead(404).end(); }); });
  const wss = new WebSocketServer({ server });
  wss.on('connection', peer => {
    connections++;
    peer.on('message', raw => { try {
      const frame = raw.toString(); frames.push(frame); const [verb, event] = JSON.parse(frame);
      assert.equal(verb, 'EVENT'); assert.equal(verifyEvent(event), true); assert.equal(event.pubkey, device); assert.equal(event.kind, 4460);
      if (mode === 'idle') peer.send(JSON.stringify(['OK', event.id, true, '']));
      else if (mode === 'queued-core-auth') {
        peer.send(JSON.stringify(['AUTH', 'actual-pool-retirement-auth'])); peer.send(JSON.stringify(['OK', event.id, false, 'auth-required: actual Core']));
      }
    } catch (error) { errors.push(String(error)); } });
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Gate real encrypted TCP bytes. No WebSocket/Worker lifecycle or terminal is replaced.
  const proxy = createTcpServer(client => {
    const upstream = createConnection({ host: '127.0.0.1', port: (server.address() as AddressInfo).port });
    rawSockets.add(client); rawSockets.add(upstream);
    for (const socket of [client, upstream]) { socket.on('error', error => errors.push(String(error))); socket.on('close', () => rawSockets.delete(socket)); }
    upstream.pipe(client);
    client.on('data', bytes => { if (hold) { held.push({ upstream, bytes }); heldBytes += bytes.length; } else upstream.write(bytes); });
    client.on('end', () => upstream.end());
  });
  await new Promise<void>(yes => proxy.listen(0, '127.0.0.1', yes));
  const endpoint = `wss://127.0.0.1:${(proxy.address() as AddressInfo).port}/actual-pool`;
  const releaseNetwork = () => { hold = false; for (const row of held.splice(0)) row.upstream.write(row.bytes); };
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => { let retire!: () => void; const state = { closed: false, retired: new Promise<void>(yes => { retire = yes; }) }; workers.push(state); worker.once('close', () => { state.closed = true; retire(); }); });
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement.report());
  try {
    await page.goto(origin);
    await page.evaluate(async endpoint => { const path = '/fixture.js'; const module = await import(/* @vite-ignore */ path); (globalThis as unknown as BrowserGlobal).workerPoolRetirement = await module.createWorkerPoolRetirementFixture(endpoint); }, endpoint);
    device = (await report()).device;
    await expect.poll(async () => (await report()).messages.some(m => m.type === 'ready')).toBe(true);
    if (mode === 'queued-core-auth') await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement.holdWriter());
    const first = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement.start());
    await expect.poll(() => frames.length).toBe(1); assert.equal(frames[0], '["EVENT",' + first.wire + ']');
    if (mode === 'idle') await expect.poll(async () => (await report()).messages.some(m => m.type === 'publication-settled')).toBe(true);
    if (mode === 'queued-core-auth') await expect.poll(async () => { const r = await report(); return r.authStarted === 1 && r.pendingWriter; }).toBe(true);
    hold = true; await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement.retire());
    await expect.poll(() => heldBytes).toBeGreaterThan(0);
    const blocked = await report(); snapshots.push({ phase: 'actual-close-bytes-held-before-peer-handshake', heldBytes, blocked });
    assert.equal(blocked.messages.filter(m => m.type === 'pool-retired').length, 0);
    assert.equal(blocked.messages.filter(m => m.type === 'pool-retirement-failed').length, 0);
    assert.equal(wss.clients.size, 1); assert.equal(workers[0]!.closed, false);
    releaseNetwork();
    await expect.poll(async () => (await report()).messages.some(m => m.type === 'pool-retired')).toBe(true);
    await expect.poll(() => wss.clients.size).toBe(0);
    const after = await report(); snapshots.push({ phase: 'actual-native-pool-retired', after });
    assert.equal(after.messages.filter(m => m.type === 'pool-retired').length, 1);
    assert.equal(after.messages.filter(m => m.type === 'pool-retirement-failed').length, 0);
    if (mode === 'queued-core-auth') {
      assert.equal(after.authFinished, 0); assert.equal(after.pendingWriter, true); assert.equal(after.authAborted, true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement.release());
      await expect.poll(async () => (await report()).authFinished).toBe(1);
    }
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement.probe());
    const final = await report(); assert.equal(frames.length, 1); assert.equal(connections, 1); assert.equal(workerFetches, 2); assert.equal(workers.length, 1);
    assert.equal(final.receipt, null); assert.deepEqual(final.errors, []); assert.deepEqual(errors, []);
  } finally {
    releaseNetwork();
    try {
      if (!page.isClosed()) { await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPoolRetirement?.close()); await page.close(); }
      await page.context().close(); await Promise.all(workers.map(worker => worker.retired));
    } finally {
      if (process.env.FATHOM_WORKER_POOL_RETIREMENT_EVIDENCE) await writeFile(process.env.FATHOM_WORKER_POOL_RETIREMENT_EVIDENCE + '.' + mode + '.json', JSON.stringify({ snapshots, frames, connections, workerFetches, heldBytes,
        workersClosedAfterContextTeardown: workers.every(w => w.closed), scope: 'Actual fixed Worker/Core/IDB/WebLocks/native WebSocket; encrypted TCP close-handshake bytes gated; service pool retirement remains separate from actual page Core/Source/Root/native Worker retirement/receipt authority' }, null, 2) + '\n');
      for (const peer of wss.clients) peer.terminate(); for (const socket of rawSockets) socket.destroy();
      await new Promise<void>(yes => proxy.close(() => yes())); await new Promise<void>(yes => wss.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes()));
    }
  }
});
