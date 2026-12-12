import assert from 'node:assert/strict';
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, cp, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import { createMissingFactsPeer } from './fixtures/missing-facts-peer';
import type { RepairNativeMode, RepairNativeReport, RuntimeFactRepairFixture } from './fixtures/runtime-fact-repair';

test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE_POLICY = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
const WORKER_POLICY = JSON.parse(readFileSync(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')).csp as string;
interface BrowserGlobal { runtimeRepair?: RuntimeFactRepairFixture }
type PeerData = ReturnType<RuntimeFactRepairFixture['peer']>;
let directory = '', assets = ''; let tls: { key: Buffer; cert: Buffer };
async function listen(server: Server) { await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }); return (server.address() as AddressInfo).port; }
async function localFixture(mode: RepairNativeMode) {
  const unexpected: string[] = [], frames: unknown[][] = [], auths: { pubkey: string; verified: boolean; phase: string }[] = [], published: string[] = [];
  const clients = new Map<WebSocket, { serial: number; authenticated: boolean; phase: 'comparison' | 'publication' | null; challenge: string }>();
  let port = 0, serial = 0, peer: PeerData | null = null, oracle: ReturnType<typeof createMissingFactsPeer> | null = null, accepted = 0;
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': PAGE_POLICY }).end('<!doctype html><title>Native Runtime fact repair</title>'); return; }
    const file = resolve(assets, '.' + path); if (!file.startsWith(assets + '/') || !['.js', '.css'].includes(extname(file))) { unexpected.push(path); response.writeHead(404).end(); return; }
    const headers: Record<string, string> = { 'content-type': extname(file) === '.js' ? 'text/javascript' : 'text/css', 'cache-control': 'no-cache' }; if (file.includes('sync-worker-entry-')) headers['content-security-policy'] = WORKER_POLICY;
    response.writeHead(200, headers).end(await readFile(file));
  })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); }); });
  const sockets = new WebSocketServer({ server, path: '/relay' });
  function accept(socket: WebSocket) { if (peer && socket.readyState === 1) { socket.send(JSON.stringify(['OK', JSON.parse(peer.victim).id, true, ''])); accepted++; } }
  function challenge(socket: WebSocket) { const state = clients.get(socket); if (!state) return; socket.send(JSON.stringify(['AUTH', state.challenge])); if (state.phase === 'publication' && peer) socket.send(JSON.stringify(['OK', JSON.parse(peer.victim).id, false, 'auth-required: fact repair'])); }
  sockets.on('connection', socket => {
    const state = { serial: ++serial, authenticated: false, phase: null as 'comparison' | 'publication' | null, challenge: `repair-device-${serial}` }; clients.set(socket, state); socket.on('close', () => clients.delete(socket));
    socket.on('message', bytes => {
      try {
        assert.ok(Buffer.isBuffer(bytes)); const raw = bytes.toString(), frame = JSON.parse(raw) as unknown[]; frames.push(frame); assert.ok(peer && oracle);
        if (frame[0] === 'AUTH') {
          const event = frame[1] as { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number; sig: string };
          const verified = verifyEvent(event); assert.equal(verified, true); assert.equal(event.pubkey, peer.device); assert.equal(event.kind, 22242); assert.equal(event.tags.find(tag => tag[0] === 'relay')?.[1], `wss://127.0.0.1:${port}/relay`); assert.equal(event.tags.find(tag => tag[0] === 'challenge')?.[1], state.challenge);
          auths.push({ pubkey: event.pubkey, verified, phase: state.phase! }); state.authenticated = true; socket.send(JSON.stringify(['OK', event.id, true, ''])); return;
        }
        if (frame[0] === 'NEG-OPEN') {
          state.phase = 'comparison'; if (!state.authenticated) { challenge(socket); socket.send(JSON.stringify(['NEG-ERR', frame[1], 'auth-required: metadata comparison'])); return; }
          const filter = frame[2] as { kinds: number[]; ids?: string[]; limit?: number }; assert.deepEqual(filter.kinds, [4460]); assert.equal(Object.hasOwn(filter, 'limit'), false); assert.equal(Object.hasOwn(filter, 'ids'), false);
          socket.send(JSON.stringify(['NEG-MSG', frame[1], oracle.reply(String(frame[3]))])); return;
        }
        if (frame[0] === 'EVENT') {
          state.phase = 'publication'; assert.equal(raw, '["EVENT",' + peer.victim + ']'); assert.equal(verifyEvent(JSON.parse(peer.victim)), true); published.push(raw);
          if (!state.authenticated) { if (mode !== 'auth') challenge(socket); return; }
          if (mode !== 'erase') accept(socket); return;
        }
        assert.ok(['NEG-CLOSE', 'NEG-MSG'].includes(String(frame[0])), 'Unexpected repair frame ' + String(frame[0]));
      } catch (error) { unexpected.push(String(error)); socket.close(); }
    });
  }); port = await listen(server);
  return {
    origin: `https://127.0.0.1:${port}`, endpoint: `wss://127.0.0.1:${port}/relay`, unexpected, published,
    setPeer(value: PeerData) { peer = value; assert.equal(verifyEvent(JSON.parse(value.victim)), true); oracle = createMissingFactsPeer(ROOT, []); },
    publicationReady() { return [...clients.values()].some(state => state.phase === 'publication'); },
    publicationAuthenticated() { return [...clients.values()].some(state => state.phase === 'publication' && state.authenticated); },
    challengePublication() { for (const [socket, state] of clients) if (state.phase === 'publication') challenge(socket); },
    accept() { for (const [socket, state] of clients) if (state.phase === 'publication' && state.authenticated) accept(socket); },
    evidence() { return { frames, auths, published, actualPublicationACKs: accepted, unexpected, oracle: oracle?.evidence() ?? null }; },
    async close() { for (const socket of clients.keys()) socket.terminate(); await new Promise<void>(yes => sockets.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); },
  };
}
async function prepare(page: Page, local: Awaited<ReturnType<typeof localFixture>>, mode: RepairNativeMode) {
  await page.goto(local.origin); await page.evaluate(async ({ mode, endpoint }) => {
    const path = '/runtime-fact-repair.js', module = await import(/* @vite-ignore */ path) as { createRuntimeFactRepairFixture(mode: RepairNativeMode, endpoint: string): Promise<RuntimeFactRepairFixture> };
    (globalThis as unknown as BrowserGlobal).runtimeRepair = await module.createRuntimeFactRepairFixture(mode, endpoint);
  }, { mode, endpoint: local.endpoint });
  await expect.poll(async () => (await report(page)).transport).toBe('off'); local.setPeer(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeRepair!.peer()));
}
const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeRepair!.report());
const start = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeRepair!.start());
const finish = (page: Page) => expect.poll(async () => { const value = await report(page); return value.settled || value.settlementError !== null; }).toBe(true);
async function save(mode: string, phase: string, value: unknown) {
  const path = process.env.FATHOM_RUNTIME_REPAIR_EVIDENCE; if (!path) return; let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch {}
  reports.push({ mode, phase, value, scope: 'actual Runtime/Core/Worker fact repair; direct separate metadata+publication permissions, no product approval' }); await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
function common(value: RepairNativeReport) {
  for (const name of ['CoreAuthority', 'RuntimeReconciliationBridge', 'RuntimeRepairBridge', 'metadataDisclosureGrant', 'publicationGrant', 'pageOnlyDeviceKey', 'signed', 'storedExactWire', 'nativeDatabasePresent', 'coreWritable'] as const) assert.equal(value[name], true, name);
  for (const name of ['productApproval', 'syntheticInventory', 'NodeAuthBridge', 'sessionClosed', 'rawSecretInIpc', 'structuredInventoryInIpc', 'actualHistoricalRelayACK'] as const) assert.equal(value[name], false, name);
  assert.equal(value.historicalReceiptSource, 'local-fixture-metadata'); assert.equal(value.sameCore, value.ordinaryFenced ? null : true); assert.equal(value.settlementError, null); assert.deepEqual(value.errors, []); assert.deepEqual(value.violations, []);
  assert.ok(value.expectedIds.includes(value.victim)); assert.ok(!value.expectedIds.includes(value.foreign)); assert.ok(value.protocols.every(protocol => protocol === 5));
}
function oracle(local: Awaited<ReturnType<typeof localFixture>>, required: boolean) {
  assert.deepEqual(local.unexpected, []); const value = local.evidence().oracle!; assert.equal(value.reference, 'b3687652922785c6f3b6c00684f51c6977965784');
  if (process.env.FATHOM_RUNTIME_MISSING_REFERENCE && required) { assert.ok(value.exactQueriesVerified > 0); assert.ok(value.exchanges.every(exchange => exchange.cppVerified)); }
  assert.ok(local.evidence().frames.every(frame => frame[0] !== 'REQ')); return value;
}
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(process.env.FATHOM_RUNTIME_REPAIR_TMPDIR ?? tmpdir(), 'fathom-runtime-repair-')); assets = resolve(directory, 'assets'); const key = resolve(directory, 'key.pem'), cert = resolve(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' }); tls = { key: await readFile(key), cert: await readFile(cert) };
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'vite-cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()], resolve: { alias: { '$lib': resolve(ROOT, 'src/lib'), '$app/navigation': resolve(ROOT, 'test/camera-root/navigation.ts'), '$app/state': resolve(ROOT, 'test/camera-root/page.svelte.ts') } }, define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify(JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' }, worker: { format: 'iife' }, build: { outDir: assets, emptyOutDir: false, lib: { entry: { 'runtime-fact-repair': resolve(ROOT, 'test/e2e/fixtures/runtime-fact-repair.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
  if (process.env.FATHOM_RUNTIME_REPAIR_ASSETS) await cp(assets, process.env.FATHOM_RUNTIME_REPAIR_ASSETS, { recursive: true });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RUNTIME_REPAIR_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['complete', 'erase', 'queued', 'prepare', 'auth', 'receipt'] as const) test('actual Runtime fact repair ' + mode, async ({ page }) => {
  const local = await localFixture(mode);
  try {
    await prepare(page, local, mode); const initial = await report(page); assert.equal(initial.workerCreated, 0); assert.equal(initial.originHeld, false);
    if (mode === 'queued') await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.holdWriter(); }); await start(page);
    if (mode === 'complete') {
      await finish(page); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.verifyPersistence(); }); const after = await report(page); await save(mode, 'drained', { after, ...local.evidence() }); common(after);
      assert.equal(after.result?.kind, 'finished'); assert.ok(after.result?.kind === 'finished' && after.result.remotePossession === 'unverified'); assert.deepEqual(after.result?.counts, { have: after.expectedIds.length, need: 0 });
      assert.equal(after.result?.progress.prepared, 1); assert.equal(after.result?.progress.attempted, 1); assert.equal(after.result?.progress.accepted, 1); assert.equal(after.result?.progress.applied, 1); assert.equal(after.queueUnchanged, true); assert.equal(after.counterUnchanged, true);
      assert.equal(after.workerCreated, 2); assert.equal(after.workerTerminated, 2); assert.equal(after.authSigned, 2); assert.equal(after.selectionCreated, 1); assert.equal(after.selectionSettled, true); assert.equal(after.originHeld, false); assert.equal(local.evidence().actualPublicationACKs, 1);
      assert.deepEqual(oracle(local, true).exchanges[0]!.clientIds.sort(), after.expectedIds);
    } else if (mode === 'erase') {
      await expect.poll(() => local.publicationAuthenticated()).toBe(true); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.erase(); }); local.accept(); await finish(page);
      const erased = await report(page); await save(mode, 'before-native-dispatch', { after: erased, ...local.evidence() }); common(erased); assert.equal(erased.beforeEraseAborted, true); assert.equal(erased.beforeEraseTransport, 'stopping'); assert.equal(erased.victimStored, false);
      await start(page); await finish(page); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.verifyPersistence(); }); const after = await report(page); await save(mode, 'fresh', { after, ...local.evidence() }); common(after); assert.equal(after.victimStored, false); assert.equal(after.result?.progress.attempted, 0);
      const peer = oracle(local, true); assert.equal(peer.exchanges.length, 2); assert.deepEqual(peer.exchanges[1]!.clientIds.sort(), after.expectedIds.filter(id => id !== after.victim));
    } else {
      if (mode === 'auth') {
        await expect.poll(() => local.publicationReady()).toBe(true); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.holdWriter(); }); local.challengePublication();
      }
      await expect.poll(async () => (await report(page)).nativePending).toBe(true);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.probeBusy(); });
      await page.evaluate(() => { (globalThis as unknown as BrowserGlobal).runtimeRepair!.cancel(); }); const beforeSource = await report(page); await save(mode, 'cancel-before-Source', { after: beforeSource, ...local.evidence() }); common(beforeSource); assert.equal(beforeSource.settled, false); assert.equal(beforeSource.transport, 'stopping');
      await page.evaluate(() => { (globalThis as unknown as BrowserGlobal).runtimeRepair!.beginSource(); });
      if (mode !== 'queued') await expect.poll(async () => { const value = await report(page); return value.workerCreated > 0 && value.workerTerminated === value.workerCreated; }).toBe(true);
      const held = await report(page); await save(mode, 'cancelled-held', { after: held, ...local.evidence() }); common(held); assert.equal(held.settled, false); assert.equal(held.sourceReady, false); assert.equal(held.writerHeld, true); assert.ok(['queued', 'busy'].includes(held.busyReason!)); assert.equal(held.ordinaryFenced, true);
      assert.equal(held.originHeld, mode !== 'queued');
      if (mode === 'queued') { assert.equal(held.workerCreated, 0); assert.equal(held.metadataPages, 0); }
      if (mode === 'prepare') { assert.equal(held.prepareEntered, 1); assert.equal(held.prepareReturned, 0); assert.equal(held.prepareAborted.at(-1), true); assert.equal(local.published.length, 0); }
      if (mode === 'auth') { assert.equal(held.authEntered, 2); assert.equal(held.authReturned, 1); assert.equal(held.authSigned, 1); assert.equal(held.authAborted.at(-1), true); }
      if (mode === 'receipt') { assert.equal(held.completionEntered, 1); assert.equal(held.completionReturned, 0); assert.equal(local.evidence().actualPublicationACKs, 1); }
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.releaseWriter(); }); await finish(page); await expect.poll(async () => (await report(page)).sourceReady).toBe(true);
      const drained = await report(page); await save(mode, 'drained', { after: drained, ...local.evidence() }); common(drained); assert.equal(drained.originHeld, false); assert.equal(drained.sourcePhase, 'idle'); if (mode === 'auth') assert.equal(drained.authSigned, 1); if (mode === 'receipt') assert.equal(drained.completionReturned, 1);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair!.closeSource(); }); const resumed = await report(page); await save(mode, 'ordinary-resumed', { after: resumed, ...local.evidence() }); common(resumed); assert.equal(resumed.sameCore, true); assert.equal(resumed.ordinaryFenced, false); oracle(local, mode !== 'queued');
    }
  } catch (error) { await save(mode, 'failure-before-cleanup', { after: await report(page).catch(cause => ({ reportError: String(cause) })), ...local.evidence() }); throw error; }
  finally { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair?.close(); }).catch(() => {}); await local.close(); }
});
