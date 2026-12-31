import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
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
import type { WorkerPublicationFixture } from './fixtures/worker-publication';
interface BrowserGlobal { workerPublication: WorkerPublicationFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '', tls: { key: Buffer; cert: Buffer }, policy = '';
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-worker-publication-native-')); assets = resolve(directory, 'assets');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', resolve(directory, 'key.pem'), '-out', resolve(directory, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  tls = { key: await readFile(resolve(directory, 'key.pem')), cert: await readFile(resolve(directory, 'cert.pem')) };
  policy = (JSON.parse(await readFile(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: { fixture: resolve(ROOT, 'test/e2e/fixtures/worker-publication.ts'), 'owned-worker': resolve(ROOT, 'src/lib/platform/browser/sync-worker-entry.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_WORKER_PUBLICATION_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['accepted', 'queued-core-auth'] as const) test(`native owned Worker publication ${mode}`, async ({ page }) => {
  const errors: string[] = [], frames: string[] = [], snapshots: unknown[] = [], workers: { closed: boolean; retired: Promise<void> }[] = [];
  let socket: import('ws').WebSocket | null = null, connections = 0, workerFetches = 0;
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Private Worker publication</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { errors.push('unexpected path ' + path); response.writeHead(404).end(); return; }
    if (path === '/owned-worker.js') workerFetches++;
    response.writeHead(200, { 'content-type': 'text/javascript', ...(path === '/owned-worker.js' ? { 'content-security-policy': policy } : {}) }).end(await readFile(file));
  })().catch(error => { errors.push(String(error)); response.writeHead(404).end(); }); });
  const wss = new WebSocketServer({ server });
  wss.on('connection', peer => {
    socket = peer; connections++;
    peer.on('message', raw => { try {
      const frame = raw.toString(); frames.push(frame); const [verb, event] = JSON.parse(frame);
      assert.equal(verb, 'EVENT'); assert.equal(verifyEvent(event), true); assert.ok(event.kind === 4460 || event.kind === 1059);
      if (mode === 'accepted') peer.send(JSON.stringify(['OK', event.id, true, '']));
    } catch (error) { errors.push(String(error)); } });
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`, endpoint = origin.replace('https:', 'wss:') + '/owned';
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => { let retire!: () => void; const state = { closed: false, retired: new Promise<void>(yes => { retire = yes; }) }; workers.push(state); worker.once('close', () => { state.closed = true; retire(); }); });
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.report());
  const terminal = async (request: string) => {
    await expect.poll(async () => (await report()).messages.filter(message => 'request' in message && message.request === request && ['publication-settled', 'publication-retirement-failed'].includes(message.type)).length).toBe(1);
    return (await report()).messages.filter(message => 'request' in message && message.request === request);
  };
  try {
    await page.goto(origin);
    await page.evaluate(async endpoint => { const path = '/fixture.js'; const module = await import(/* @vite-ignore */ path); (globalThis as unknown as BrowserGlobal).workerPublication = await module.createWorkerPublicationFixture(endpoint); }, endpoint);
    await expect.poll(async () => (await report()).messages.some(message => message.type === 'ready')).toBe(true);
    const first = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.start());
    await expect.poll(() => frames.length).toBe(1); assert.equal(frames[0], '["EVENT",' + first.wire + ']');
    if (mode === 'accepted') {
      const messages = await terminal('owned-1');
      assert.deepEqual(messages.map(message => message.type), ['publication-result', 'publication-settled']);
      // A gift wrap has no driver to tell of its socket: the page hears once that it opened, after the publication has settled (spec 05 §5).
      const all = (await report()).messages, opened = all.filter(message => message.type === 'opened');
      assert.equal(opened.length, 1); assert.equal((opened[0] as { endpoint: string }).endpoint, endpoint);
      assert.ok(all.indexOf(opened[0]!) > all.findIndex(message => message.type === 'publication-settled'));
      assert.deepEqual(messages.find(message => message.type === 'publication-result'), { type: 'publication-result', scope: messages[0]!.scope, request: 'owned-1', outcome: { kind: 'accepted' } });
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.start('fresh')); await terminal('fresh'); assert.equal(connections, 1);
      // Since M4 task 5 the owned device publication sends a device-addressed gift wrap too (spec 05 §5); the capability decides which wraps reach it.
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.start('wrap-sent', true));
      const wrap = await terminal('wrap-sent'); assert.deepEqual(wrap.map(message => message.type), ['publication-result', 'publication-settled']);
      assert.deepEqual(wrap[0], { type: 'publication-result', scope: wrap[0]!.scope, request: 'wrap-sent', outcome: { kind: 'accepted' } }); assert.equal(frames.length, 3);
    } else {
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.holdWriter());
      assert(socket); (socket as import('ws').WebSocket).send(JSON.stringify(['AUTH', 'actual-core-native-auth']));
      (socket as import('ws').WebSocket).send(JSON.stringify(['OK', first.id, false, 'auth-required: queued page Core']));
      await expect.poll(async () => (await report()).pendingWriter).toBe(true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.cancel());
      const messages = await terminal('owned-1'), held = await report(); snapshots.push({ phase: 'worker-retired-page-Core-still-queued', held });
      assert.equal(messages.at(-1)!.type, 'publication-settled');
      assert.deepEqual(messages.find(message => message.type === 'publication-result'), { type: 'publication-result', scope: messages[0]!.scope, request: 'owned-1', outcome: { kind: 'unavailable', reason: 'cancelled' } });
      assert.equal(held.authStarted, 1); assert.equal(held.authFinished, 0); assert.equal(held.writerHeld, true); assert.equal(held.pendingWriter, true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication.release());
      await expect.poll(async () => (await report()).authFinished).toBe(1);
      (socket as import('ws').WebSocket).send(JSON.stringify(['OK', first.id, true, 'obsolete ACK']));
      assert.equal((await report()).messages.filter(message => message.type === 'publication-result').length, 1); assert.equal(frames.length, 1);
    }
    const after = await report(); snapshots.push({ phase: 'finished', after }); assert.deepEqual(after.errors, []); assert.equal(after.receipt, null);
    assert.equal(workerFetches, 2); assert.equal(workers.length, 1); assert.deepEqual(errors, []);
  } finally {
    try {
      if (!page.isClosed()) {
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication?.shutdown());
        await expect.poll(() => wss.clients.size).toBe(0);
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerPublication?.close());
      }
      // End the isolated page before joining Playwright's Worker-close notification.
      // This is teardown observation, not attestation that terminate() retired a pool.
      if (!page.isClosed()) await page.close();
      await Promise.all(workers.map(worker => worker.retired));
    }
    finally {
      if (process.env.FATHOM_WORKER_PUBLICATION_EVIDENCE) await writeFile(process.env.FATHOM_WORKER_PUBLICATION_EVIDENCE + '.' + mode + '.json', JSON.stringify({ snapshots, frames, connections, workerFetches, workersClosedAfterIsolatedPageTeardown: workers.every(worker => worker.closed), scope: 'Actual Worker/Core/IDB/WebLocks/nostr-tools/loopback TLS; page AUTH explicitly separate; no receipt/Source/Root/1059/pool retirement authority' }, null, 2) + '\n');
      for (const peer of wss.clients) peer.terminate(); await new Promise<void>(yes => wss.close(() => yes()));
      // The browser keeps idle HTTPS keep-alive connections open; close() alone waits for them (the cause of the occasional teardown timeout).
      server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes()));
    }
  }
});
