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
import type { RecordCapabilitiesFixture } from './fixtures/record-capabilities';
interface BrowserGlobal { recordCapabilities?: RecordCapabilitiesFixture }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '', tls: { key: Buffer; cert: Buffer };
test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-record-cap-native-')); assets = resolve(directory, 'assets');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', resolve(directory, 'key.pem'), '-out', resolve(directory, 'cert.pem'), '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  tls = { key: await readFile(resolve(directory, 'key.pem')), cert: await readFile(resolve(directory, 'cert.pem')) };
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: resolve(ROOT, 'test/e2e/fixtures/record-capabilities.ts'), formats: ['es'], fileName: () => 'capabilities.js' } } });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RECORD_CAP_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['roles', 'auth-cancel', 'late-event', 'late-blob', 'late-marker', 'auth-required', 'pool-close', 'auth-pool-close'] as const) test(`native current record capability ${mode}`, async ({ page }) => {
  const errors: string[] = [], unexpected: string[] = [], snapshots: unknown[] = [];
  const peers: { socket: WebSocket; events: { id: string; kind: number; pubkey: string }[]; frames: string[]; authenticated: boolean }[] = [];
  let origin = '', endpoint = '', publicKey = '';
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src wss://127.0.0.1:*; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Closed record capability</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { unexpected.push(path); response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
  })().catch(() => { response.writeHead(404).end(); }); });
  const wss = new WebSocketServer({ server });
  wss.on('connection', socket => {
    const peer = { socket, events: [] as { id: string; kind: number; pubkey: string }[], frames: [] as string[], authenticated: false }; peers.push(peer);
    socket.on('message', raw => {
      try {
        const frame = raw.toString(); peer.frames.push(frame);
        const [verb, event] = JSON.parse(frame) as [string, { id: string; pubkey: string; kind: number; content: string; created_at: number; tags: string[][]; sig: string }];
        assert.equal(verifyEvent(event), true);
        if (verb === 'AUTH') {
          assert.equal(event.kind, 22242); assert.equal(event.pubkey, publicKey); assert.equal(event.created_at, 1800000000);
          assert.deepEqual(event.tags, [['relay', endpoint], ['challenge', 'actual-core-native-auth']]);
          peer.authenticated = true; socket.send(JSON.stringify(['OK', event.id, true, ''])); return;
        }
        assert.equal(verb, 'EVENT'); assert.equal(event.kind, 1059); peer.events.push(event);
        if (mode === 'auth-required') { socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: identity unavailable'])); return; }
        if (mode !== 'roles') return;
        if (peers.indexOf(peer) === 0 && !peer.authenticated) {
          socket.send(JSON.stringify(['AUTH', 'actual-core-native-auth'])); socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: device'])); return;
        }
        if (peers.indexOf(peer) === 1) socket.send(JSON.stringify(['AUTH', 'ignored-on-identity']));
        socket.send(JSON.stringify(['OK', event.id, true, '']));
      } catch (error) { errors.push(String(error)); }
    });
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`; endpoint = origin.replace('https:', 'wss:') + '/record';
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.report());
  const start = (role: 'identity' | 'device') => page.evaluate(role => (globalThis as unknown as BrowserGlobal).recordCapabilities!.start(role), role);
  const settled = async (index: number) => { await expect.poll(async () => (await report()).jobs[index]?.settled ?? false).toBe(true); return (await report()).jobs[index]!; };
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(origin);
    await page.evaluate(async endpoint => {
      const path = '/capabilities.js'; const module = await import(/* @vite-ignore */ path) as { createRecordCapabilitiesFixture(endpoint: string): Promise<RecordCapabilitiesFixture> };
      (globalThis as unknown as BrowserGlobal).recordCapabilities = await module.createRecordCapabilitiesFixture(endpoint);
    }, endpoint);
    publicKey = (await report()).publicKey;
    if (mode === 'roles') {
      const device = await start('device'); assert.deepEqual((await settled(device.index)).result, { kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' });
      const before = await report(), identity = await start('identity');
      assert.deepEqual((await settled(identity.index)).result, { kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' });
      const after = await report(); snapshots.push({ before, after });
      assert.equal(peers.length, 2); assert.equal(after.authCalls, 1); assert.equal(after.authLookups, before.authLookups);
      assert.deepEqual(after.roleLookups, { device: 1, identity: 1 }); assert.equal(after.writerHeld, false);
      assert.equal(peers[0]!.frames.filter(frame => frame === '["EVENT",' + device.wire + ']').length, 2);
      assert.deepEqual(peers[1]!.frames, ['["EVENT",' + identity.wire + ']']);
    } else if (mode === 'auth-cancel') {
      const first = await start('device'); await expect.poll(() => peers[0]?.events.length ?? 0).toBe(1);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.holdWriter());
      peers[0]!.socket.send(JSON.stringify(['AUTH', 'actual-core-native-auth'])); peers[0]!.socket.send(JSON.stringify(['OK', first.wrapId, false, 'auth-required: device']));
      await expect.poll(async () => (await report()).authCalls).toBe(1);
      await expect.poll(async () => (await report()).writerPending).toBeGreaterThan(0);
      await page.evaluate(index => (globalThis as unknown as BrowserGlobal).recordCapabilities!.cancel(index), first.index);
      await expect.poll(async () => (await report()).jobs[0]!.result?.kind).toBe('unavailable');
      const held = await report(); snapshots.push({ phase: 'cancelled-with-actual-native-AUTH-queued', held });
      assert.equal(held.jobs[0]!.settled, false); assert.equal(held.authFinished, 0); assert.equal(held.writerHeld, true);
      assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.probeBusy()), { result: { kind: 'refused', reason: 'busy' }, getters: 0 });
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.releaseWriter());
      const retired = await settled(0); assert.equal(retired.receipt, null); assert.equal((await report()).authFinished, 1);
      const count = (await report()).received; peers[0]!.socket.send(JSON.stringify(['OK', first.wrapId, true, 'late old ACK']));
      await expect.poll(async () => (await report()).received).toBeGreaterThan(count); assert.equal((await report()).jobs[0]!.receipt, null);
      const fresh = await start('device'); await expect.poll(() => peers[0]!.events.length).toBe(2);
      peers[0]!.socket.send(JSON.stringify(['OK', fresh.wrapId, true, '']));
      assert.deepEqual((await settled(fresh.index)).result, { kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' });
      assert.equal(peers[0]!.frames.some(frame => JSON.parse(frame)[0] === 'AUTH'), false); snapshots.push({ phase: 'actual-auth-retired-late-ACK-ignored-fresh-capability', after: await report() });
    } else if (mode === 'pool-close') {
      const job = await start('identity'); await expect.poll(() => peers[0]?.events.length ?? 0).toBe(1);
      peers[0]!.socket.send(JSON.stringify(['OK', job.wrapId, true, '']));
      assert.deepEqual((await settled(job.index)).result, { kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' });
      peers[0]!.socket.pause();
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.closePool());
      const held = await report(); snapshots.push({ phase: 'logical-pool-close-actual-native-close-handshake-held', held });
      assert.equal(held.logicalPoolClosed, true); assert.equal(held.poolRetired, false); assert.equal(held.nativeRetired, 0);
      peers[0]!.socket.resume(); await expect.poll(async () => (await report()).poolRetired).toBe(true);
      assert.equal((await report()).nativeRetired, 1);
    } else if (mode === 'auth-pool-close') {
      const job = await start('device'); await expect.poll(() => peers[0]?.events.length ?? 0).toBe(1);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.holdWriter());
      peers[0]!.socket.send(JSON.stringify(['AUTH', 'actual-core-native-auth'])); peers[0]!.socket.send(JSON.stringify(['OK', job.wrapId, false, 'auth-required: device']));
      await expect.poll(async () => (await report()).writerPending).toBeGreaterThan(0);
      await page.evaluate(index => (globalThis as unknown as BrowserGlobal).recordCapabilities!.cancel(index), job.index);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.closePool());
      await expect.poll(async () => (await report()).nativeRetired).toBe(1);
      const held = await report(); snapshots.push({ phase: 'native-socket-retired-actual-Core-AUTH-writer-still-queued', held });
      assert.equal(held.logicalPoolClosed, true); assert.equal(held.poolRetired, false); assert.equal(held.authFinished, 0); assert.equal(held.jobs[0]!.settled, false);
      assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.probeBusy()), { result: { kind: 'refused', reason: 'busy' }, getters: 0 });
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordCapabilities!.releaseWriter());
      await expect.poll(async () => (await report()).poolRetired).toBe(true); assert.equal((await settled(job.index)).receipt, null);
    } else if (mode === 'auth-required') {
      for (let index = 0; index < 2; index++) { const job = await start('identity'); assert.deepEqual((await settled(job.index)).result,
        { kind: 'completed', outcome: { kind: 'unavailable', reason: 'authentication-required' }, receipt: 'ignored' }); }
      assert.equal(peers.length, 1); assert.equal(peers[0]!.frames.length, 1); assert.equal((await report()).authLookups, 0); snapshots.push(await report());
    } else {
      const job = await start('identity'); await expect.poll(() => peers[0]?.events.length ?? 0).toBe(1);
      if (mode === 'late-marker') await page.evaluate(index => (globalThis as unknown as BrowserGlobal).recordCapabilities!.changeMarker(index), job.index);
      else await page.evaluate(({ index, type }) => (globalThis as unknown as BrowserGlobal).recordCapabilities!.barrier(index, type), { index: job.index, type: mode === 'late-event' ? 'event' as const : 'blob' as const });
      peers[0]!.socket.send(JSON.stringify(['OK', job.wrapId, true, '']));
      const after = await settled(job.index), all = await report(); snapshots.push({ after, all });
      assert.equal(all.cachedUnchanged, true); assert.deepEqual(after.result, { kind: 'completed', outcome: { kind: 'accepted' }, receipt: mode === 'late-blob' ? 'applied' : 'ignored' });
      assert.equal(after.receipt?.state ?? null, mode === 'late-blob' ? 'ok' : null); assert.equal(all.authCalls, 0); assert.equal(all.writerHeld, false);
    }
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  } finally {
    if (process.env.FATHOM_RECORD_CAP_EVIDENCE) await writeFile(process.env.FATHOM_RECORD_CAP_EVIDENCE + `.${mode}.json`, JSON.stringify({ snapshots,
      peers: peers.map(({ frames, events }) => ({ frames, events })), scope: 'Actual Core/IDB/WebLocks/nostr-tools/native loopback TLS; page-only keys and actual Core AUTH; no Runtime/Root/Worker attachment or live endpoint' }, null, 2) + '\n');
    for (const peer of peers) { try { peer.socket.resume(); } catch { /* release an actual native close hold before fixture teardown */ } }
    try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).recordCapabilities?.close(); }); }
    finally { for (const peer of peers) peer.socket.terminate(); await new Promise<void>(yes => wss.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
  }
});
