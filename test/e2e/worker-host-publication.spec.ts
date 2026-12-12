import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { WorkerHostPublicationFixture } from './fixtures/worker-host-publication';
interface BrowserGlobal { workerHostPublication: WorkerHostPublicationFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '', tls: { key: Buffer; cert: Buffer }, policy = '';
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-worker-host-owned-native-')); assets = resolve(directory, 'assets');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', resolve(directory, 'key.pem'), '-out', resolve(directory, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  tls = { key: await readFile(resolve(directory, 'key.pem')), cert: await readFile(resolve(directory, 'cert.pem')) };
  policy = (JSON.parse(await readFile(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: { fixture: resolve(ROOT, 'test/e2e/fixtures/worker-host-publication.ts'), 'owned-worker': resolve(ROOT, 'src/lib/platform/browser/sync-worker-entry.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_WORKER_HOST_OWNED_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['accepted', 'auth-accepted', 'queued-core-auth', 'legacy-queued-auth'] as const) test(`native page host fact ownership ${mode}`, async ({ page }) => {
  const errors: string[] = [], frames: string[] = [], snapshots: unknown[] = [], workers: { closed: boolean; retired: Promise<void> }[] = [];
  let socket: WebSocket | null = null, connections = 0, workerFetches = 0, device = '', endpoint = '', allowAccept = false;
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Private page host ownership</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { errors.push('unexpected path ' + path); response.writeHead(404).end(); return; }
    if (path === '/owned-worker.js') workerFetches++;
    response.writeHead(200, { 'content-type': 'text/javascript', ...(path === '/owned-worker.js' ? { 'content-security-policy': policy } : {}) }).end(await readFile(file));
  })().catch(error => { errors.push(String(error)); response.writeHead(404).end(); }); });
  const wss = new WebSocketServer({ server });
  wss.on('connection', peer => {
    socket = peer; connections++; let authenticated = false;
    peer.on('message', raw => { try {
      const frame = raw.toString(); frames.push(frame); const [verb, event] = JSON.parse(frame);
      assert.equal(verifyEvent(event), true); if (event.kind !== 1059) assert.equal(event.pubkey, device); // a gift wrap is signed by its one-time key
      if (verb === 'AUTH') {
        assert.equal(event.kind, 22242); assert.deepEqual(event.tags, [['relay', endpoint], ['challenge', 'actual-core-native-host-auth']]);
        assert(Math.abs(event.created_at - Math.floor(Date.now() / 1000)) < 120); authenticated = true; peer.send(JSON.stringify(['OK', event.id, true, ''])); return;
      }
      assert.equal(verb, 'EVENT'); assert.ok(event.kind === 4460 || event.kind === 1059);
      if (mode === 'auth-accepted' && !authenticated) {
        peer.send(JSON.stringify(['AUTH', 'actual-core-native-host-auth'])); peer.send(JSON.stringify(['OK', event.id, false, 'auth-required: actual Core']));
      } else if (mode === 'accepted' || mode === 'auth-accepted' || allowAccept) peer.send(JSON.stringify(['OK', event.id, true, '']));
    } catch (error) { errors.push(String(error)); } });
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`; endpoint = origin.replace('https:', 'wss:') + '/owned';
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => { let retire!: () => void; const state = { closed: false, retired: new Promise<void>(yes => { retire = yes; }) }; workers.push(state); worker.once('close', () => { state.closed = true; retire(); }); });
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication.report());
  const start = (ordinary = false, wrap = false) => page.evaluate(({ ordinary, wrap }) => (globalThis as unknown as BrowserGlobal).workerHostPublication.start(ordinary, wrap), { ordinary, wrap });
  const settled = async (index: number) => { await expect.poll(async () => { const job = (await report()).jobs[index]!; return job.settled || job.rejected; }).toBe(true); return (await report()).jobs[index]!; };
  try {
    await page.goto(origin);
    await page.evaluate(async endpoint => { const path = '/fixture.js'; const module = await import(/* @vite-ignore */ path); (globalThis as unknown as BrowserGlobal).workerHostPublication = await module.createWorkerHostPublicationFixture(endpoint); }, endpoint);
    device = (await report()).device;
    assert.equal((await report()).workerStarts, 0); assert.equal(workers.length, 0);
    const first = await start(mode === 'legacy-queued-auth');
    await expect.poll(() => frames.length).toBeGreaterThan(0); assert.equal(frames[0], '["EVENT",' + first.wire + ']');
    if (mode === 'accepted' || mode === 'auth-accepted') {
      const completed = await settled(first.index); assert.deepEqual(completed, { result: { kind: 'accepted' }, settled: true, rejected: false });
      const before = await report(); snapshots.push({ phase: 'actual-private-host-completed', before });
      assert.equal(before.authStarted, mode === 'auth-accepted' ? 1 : 0); assert.equal(before.authFinished, before.authStarted);
      const actualEvents = frames.filter(frame => JSON.parse(frame)[0] === 'EVENT');
      assert.deepEqual(actualEvents, Array(mode === 'auth-accepted' ? 2 : 1).fill('["EVENT",' + first.wire + ']'));
      const fresh = await start(); assert.deepEqual((await settled(fresh.index)).result, { kind: 'accepted' }); assert.equal(connections, 1);
      // Since M4 task 5 a device-addressed gift wrap goes out on the owned device publication too (spec 05 §5); the capability decides which wraps reach it.
      const count = frames.length, wrap = await start(false, true); assert.deepEqual((await settled(wrap.index)).result, { kind: 'accepted' }); assert.equal(frames.length, count + 1);
    } else {
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication.holdWriter());
      assert(socket); (socket as WebSocket).send(JSON.stringify(['AUTH', 'actual-core-native-host-auth']));
      (socket as WebSocket).send(JSON.stringify(['OK', first.id, false, 'auth-required: actual queued Core']));
      await expect.poll(async () => (await report()).pendingWriter).toBe(true);
      await page.evaluate(index => (globalThis as unknown as BrowserGlobal).workerHostPublication.cancel(index), first.index);
      await expect.poll(async () => (await report()).jobs[first.index]!.result?.kind).toBe('unavailable');
      if (mode === 'queued-core-auth') {
        await expect.poll(async () => (await report()).messages.some(message => message.type === 'publication-settled')).toBe(true);
        const held = await report(); snapshots.push({ phase: 'actual-Worker-terminal-Core-writer-still-queued', held });
        assert.equal(held.authFinished, 0); assert.equal(held.writerHeld, true); assert.equal(held.jobs[first.index]!.settled, false); assert.equal(held.jobs[first.index]!.rejected, false);
      }
      const blocked = await start(); await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication.flush());
      const busy = await report(); snapshots.push({ phase: 'actual-private-endpoint-probe-with-Core-body-held', busy });
      assert.deepEqual(busy.jobs[blocked.index]!.result, { kind: 'error', code: 'protocol' });
      assert.equal(busy.sent.filter(message => message.type === 'publish-owned').length, mode === 'legacy-queued-auth' ? 0 : 1);
      assert.equal(busy.authFinished, 0); assert.equal(busy.pendingWriter, true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication.release());
      await expect.poll(async () => (await report()).authFinished).toBe(1);
      if (mode === 'queued-core-auth') assert.deepEqual((await settled(first.index)).result, { kind: 'unavailable', reason: 'cancelled' });
      else {
        allowAccept = true; const fresh = await start(); assert.deepEqual((await settled(fresh.index)).result, { kind: 'accepted' }); assert.equal(connections, 1);
      }
      assert.equal(frames.some(frame => JSON.parse(frame)[0] === 'AUTH'), false);
    }
    const after = await report(); snapshots.push({ phase: 'completed', after });
    assert.deepEqual(after.errors, []); assert.equal(after.receipt, null); assert.equal(after.workerStarts, 1); assert.equal(workerFetches, 2); assert.equal(workers.length, 1); assert.deepEqual(errors, []);
  } finally {
    try {
      if (!page.isClosed()) {
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication?.prepareClose());
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication?.shutdown());
        await expect.poll(() => wss.clients.size).toBe(0);
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).workerHostPublication?.close());
        await page.close();
      }
      await page.context().close();
      await Promise.all(workers.map(worker => worker.retired));
    } finally {
      if (process.env.FATHOM_WORKER_HOST_OWNED_EVIDENCE) await writeFile(process.env.FATHOM_WORKER_HOST_OWNED_EVIDENCE + '.' + mode + '.json', JSON.stringify({ snapshots, frames, connections, workerFetches,
        workersClosedAfterIsolatedContextTeardown: workers.every(worker => worker.closed), scope: 'Actual page host/Core/IDB/WebLocks/fixed Worker/loopback TLS; actual Core AUTH bodies joined; no receipt/Source/Root/pool/native-termination-alone/private1059 authority' }, null, 2) + '\n');
      for (const peer of wss.clients) peer.terminate(); await new Promise<void>(yes => wss.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes()));
    }
  }
});
