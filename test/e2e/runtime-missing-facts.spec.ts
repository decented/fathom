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
import type { MissingFactsNativeMode, MissingFactsNativeReport, RuntimeMissingFactsFixture } from './fixtures/runtime-missing-facts';

test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE_POLICY = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
const WORKER_POLICY = JSON.parse(readFileSync(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')).csp as string;
interface BrowserGlobal { runtimeMissing?: RuntimeMissingFactsFixture }
type PeerData = ReturnType<RuntimeMissingFactsFixture['peer']>;
let directory = '', assets = ''; let tls: { key: Buffer; cert: Buffer };
async function listen(server: Server) { await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }); return (server.address() as AddressInfo).port; }
async function localFixture(mode: MissingFactsNativeMode) {
  const unexpected: string[] = [], frames: unknown[][] = [], auths: { pubkey: string; verified: boolean; challenge: string; phase: string }[] = [];
  const clients = new Map<WebSocket, { serial: number; meta: boolean; receive: boolean; challenge: string; request: string | null; delivered: boolean }>();
  let port = 0, serial = 0, peer: PeerData | null = null, oracle: ReturnType<typeof createMissingFactsPeer> | null = null, fresh = false;
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': PAGE_POLICY }).end('<!doctype html><title>Native Runtime missing facts</title>'); return; }
    const file = resolve(assets, '.' + path); if (!file.startsWith(assets + '/') || !['.js', '.css'].includes(extname(file))) { unexpected.push(path); response.writeHead(404).end(); return; }
    const headers: Record<string, string> = { 'content-type': extname(file) === '.js' ? 'text/javascript' : 'text/css', 'cache-control': 'no-cache' }; if (file.includes('sync-worker-entry-')) headers['content-security-policy'] = WORKER_POLICY;
    response.writeHead(200, headers).end(await readFile(file));
  })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); }); });
  function events(socket: WebSocket) {
    const state = clients.get(socket); if (!state?.request || !state.receive || state.delivered || !peer) return; state.delivered = true;
    // The untrusted private need ID remains in the query, whose original tier
    // conjunction still excludes its wire. Core's typed barrier handles the
    // previously erased authorized wire on a fresh request.
    for (const wire of [peer.candidate, ...(mode === 'erase' && fresh ? [peer.victim] : [])]) socket.send(JSON.stringify(['EVENT', state.request, JSON.parse(wire)]));
    socket.send(JSON.stringify(['EOSE', state.request]));
  }
  function receiveChallenge(socket: WebSocket) {
    const state = clients.get(socket); if (!state?.request) return; state.challenge = `missing-receive-${state.serial}`;
    socket.send(JSON.stringify(['AUTH', state.challenge])); socket.send(JSON.stringify(['CLOSED', state.request, 'auth-required: selected receive']));
  }
  const sockets = new WebSocketServer({ server, path: '/relay' });
  sockets.on('connection', socket => {
    const state = { serial: ++serial, meta: false, receive: false, challenge: `missing-metadata-${serial}`, request: null as string | null, delivered: false }; clients.set(socket, state);
    socket.on('close', () => clients.delete(socket)); socket.send(JSON.stringify(['AUTH', state.challenge]));
    socket.on('message', bytes => {
      try {
        assert.ok(Buffer.isBuffer(bytes)); assert.ok(bytes.length < 65536); const frame = JSON.parse(bytes.toString()) as unknown[]; frames.push(frame); assert.ok(peer && oracle);
        if (frame[0] === 'AUTH') {
          const event = frame[1] as { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number; sig: string }, verified = verifyEvent(event);
          const endpoint = event.tags.find(tag => tag[0] === 'relay')?.[1], challenge = event.tags.find(tag => tag[0] === 'challenge')?.[1];
          assert.equal(verified, true); assert.equal(event.kind, 22242); assert.equal(event.pubkey, peer.device); assert.equal(endpoint, `wss://127.0.0.1:${port}/relay`); assert.equal(challenge, state.challenge);
          const phase = state.request ? 'receive' : 'comparison'; auths.push({ pubkey: event.pubkey, verified, challenge: challenge!, phase });
          if (state.request) state.receive = true; else state.meta = true; socket.send(JSON.stringify(['OK', event.id, true, ''])); return;
        }
        if (frame[0] === 'NEG-OPEN') {
          if (!state.meta) { socket.send(JSON.stringify(['NEG-ERR', frame[1], 'auth-required: metadata comparison'])); return; }
          const filter = frame[2] as { kinds: number[]; ids?: string[]; limit?: number }; assert.deepEqual(filter.kinds, [4460]); assert.equal(Object.hasOwn(filter, 'limit'), false); assert.equal(Object.hasOwn(filter, 'ids'), false);
          if (mode === 'refused' && !fresh) { socket.send(JSON.stringify(['NEG-ERR', frame[1], 'restricted: metadata refused'])); return; }
          socket.send(JSON.stringify(['NEG-MSG', frame[1], oracle.reply(String(frame[3]))])); return;
        }
        if (frame[0] === 'REQ') {
          assert.equal(frame.length, 3); const filter = frame[2] as { kinds: number[]; ids: string[]; authors: string[]; '#v': string[]; limit: number };
          assert.deepEqual(filter.kinds, [4460]); assert.ok(filter.ids.length >= 2 && filter.ids.length <= 256); assert.ok(filter.authors.length && filter['#v'].length); assert.equal(filter.limit, 128);
          state.request = String(frame[1]);
          if (!state.receive) { if (mode !== 'auth') receiveChallenge(socket); return; }
          if (mode === 'complete' || (mode === 'erase' || mode === 'refused') && fresh) events(socket); return;
        }
        assert.ok(['CLOSE', 'NEG-CLOSE', 'NEG-MSG'].includes(String(frame[0])), 'Unexpected frame ' + String(frame[0]));
      } catch (error) { unexpected.push(String(error)); socket.close(); }
    });
  }); port = await listen(server);
  return {
    origin: `https://127.0.0.1:${port}`, endpoint: `wss://127.0.0.1:${port}/relay`, unexpected, frames, auths,
    setPeer(value: PeerData) { peer = value; oracle = createMissingFactsPeer(ROOT, value.remotePoints); for (const wire of [value.candidate, value.foreign, value.unsolicited, value.victim]) assert.equal(verifyEvent(JSON.parse(wire)), true); },
    receiveReady() { return [...clients.values()].some(state => state.request !== null); }, receiveAuthenticated() { return [...clients.values()].some(state => state.receive); },
    challengeReceive() { for (const socket of clients.keys()) receiveChallenge(socket); }, sendEvents() { for (const socket of clients.keys()) events(socket); }, enableFresh() { fresh = true; },
    evidence() { return { frames, auths, unexpected, oracle: oracle?.evidence() ?? null }; },
    async close() { for (const socket of clients.keys()) socket.terminate(); await new Promise<void>(yes => sockets.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); },
  };
}
async function prepare(page: Page, local: Awaited<ReturnType<typeof localFixture>>, mode: MissingFactsNativeMode) {
  await page.goto(local.origin); await page.evaluate(async ({ mode, endpoint }) => {
    const path = '/runtime-missing-facts.js', module = await import(/* @vite-ignore */ path) as { createRuntimeMissingFactsFixture(mode: MissingFactsNativeMode, endpoint: string): Promise<RuntimeMissingFactsFixture> };
    (globalThis as unknown as BrowserGlobal).runtimeMissing = await module.createRuntimeMissingFactsFixture(mode, endpoint);
  }, { mode, endpoint: local.endpoint });
  await expect.poll(async () => (await report(page)).transport).toBe('off'); local.setPeer(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMissing!.peer()));
}
const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMissing!.report());
const start = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMissing!.start());
const finish = (page: Page) => expect.poll(async () => { const value = await report(page); return value.settled || value.settlementError !== null; }).toBe(true);
async function save(mode: string, phase: string, value: unknown) {
  const path = process.env.FATHOM_RUNTIME_MISSING_EVIDENCE; if (!path) return; let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch {}
  reports.push({ mode, phase, value, scope: 'actual Runtime/Core/Worker selected receive; direct explicit API permissions, no product approval' }); await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
function common(value: MissingFactsNativeReport) {
  for (const name of ['CoreAuthority', 'RuntimeReconciliationBridge', 'RuntimeFetchBridge', 'metadataDisclosureGrant', 'payloadReceiveGrant', 'pageOnlyDeviceKey', 'signed', 'storedExactWire', 'nativeDatabasePresent', 'coreWritable'] as const) assert.equal(value[name], true, name);
  for (const name of ['productApproval', 'syntheticInventory', 'NodeAuthBridge', 'sessionClosed', 'rawSecretInIpc', 'structuredInventoryInIpc'] as const) assert.equal(value[name], false, name);
  assert.equal(value.sameCore, value.ordinaryFenced ? null : true); assert.equal(value.payloadReads, 0); assert.equal(value.mediaReads, 0); assert.equal(value.settlementError, null); assert.deepEqual(value.errors, []); assert.deepEqual(value.violations, []);
  assert.ok(value.expectedIds.includes(value.victim)); assert.ok(!value.expectedIds.includes(value.foreign)); assert.ok(!value.expectedIds.includes(value.candidate)); assert.ok(value.protocols.every(protocol => protocol === 5));
}
function oracle(local: Awaited<ReturnType<typeof localFixture>>, required: boolean) {
  assert.deepEqual(local.unexpected, []); const value = local.evidence().oracle!; assert.equal(value.reference, 'b3687652922785c6f3b6c00684f51c6977965784');
  if (process.env.FATHOM_RUNTIME_MISSING_REFERENCE && required) { assert.ok(value.exactQueriesVerified > 0); assert.ok(value.exchanges.every(exchange => exchange.cppVerified)); }
  return value;
}
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(process.env.FATHOM_RUNTIME_MISSING_TMPDIR ?? tmpdir(), 'fathom-runtime-missing-')); assets = resolve(directory, 'assets'); const key = resolve(directory, 'key.pem'), cert = resolve(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' }); tls = { key: await readFile(key), cert: await readFile(cert) };
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'vite-cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()], resolve: { alias: { '$lib': resolve(ROOT, 'src/lib'), '$app/navigation': resolve(ROOT, 'test/camera-root/navigation.ts'), '$app/state': resolve(ROOT, 'test/camera-root/page.svelte.ts') } }, define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify(JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' }, worker: { format: 'iife' }, build: { outDir: assets, emptyOutDir: false, lib: { entry: { 'runtime-missing-facts': resolve(ROOT, 'test/e2e/fixtures/runtime-missing-facts.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } } });
  if (process.env.FATHOM_RUNTIME_MISSING_ASSETS) await cp(assets, process.env.FATHOM_RUNTIME_MISSING_ASSETS, { recursive: true });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RUNTIME_MISSING_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['complete', 'erase', 'queued', 'auth', 'ingress', 'refused'] as const) test('actual Runtime missing facts ' + mode, async ({ page }) => {
  const local = await localFixture(mode);
  try {
    await prepare(page, local, mode); if (mode === 'queued') await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.holdWriter(); }); await start(page);
    if (mode === 'complete') {
      await finish(page); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.verifyPersistence(); }); const after = await report(page); await save(mode, 'drained', { after, ...local.evidence() }); common(after);
      assert.equal(after.result?.kind, 'finished'); assert.deepEqual(after.result?.counts, { have: 0, need: 2 }); assert.ok(after.result?.kind === 'finished' && after.result.receive?.relayComplete === 'unverified'); assert.equal(after.result?.progress.admitted, 1);
      assert.equal(after.candidateAccepted, true); assert.equal(after.candidateStored, true); assert.equal(after.selectedWireExact, true); assert.equal(after.unsolicitedStored, false); assert.equal(after.selectionCreated, 1); assert.equal(after.selectionSettled, true); assert.equal(after.openingStarted, 1); assert.equal(after.authSigned, 2); assert.equal(after.workerCreated, 1); assert.equal(after.workerTerminated, 1); assert.equal(after.originHeld, false);
      assert.deepEqual(after.selectedQuery?.filter.ids, [after.candidate, after.foreign].sort()); assert.ok(after.ingressPayloadReads > 0); const peer = oracle(local, true); assert.deepEqual(peer.exchanges[0]!.clientIds.sort(), after.expectedIds); assert.ok(local.frames.every(frame => frame[0] !== 'EVENT'));
    } else if (mode === 'refused') {
      await finish(page); const stopped = await report(page); await save(mode, 'peer-refusal-drained', { after: stopped, ...local.evidence() }); common(stopped);
      assert.equal(stopped.result?.kind, 'stopped'); assert.ok(stopped.result?.kind === 'stopped' && stopped.result.comparison.stop.kind === 'refused' && stopped.result.comparison.stop.reason === 'restricted');
      assert.equal(stopped.engineAborted, true); assert.equal(stopped.engineSettled, true); assert.equal(stopped.engineSteps, 0); assert.equal(stopped.selectionCreated, 0); assert.equal(stopped.workerCreated, 1); assert.equal(stopped.workerTerminated, 1); assert.equal(stopped.originHeld, false); assert.equal(stopped.transport, 'off'); assert.equal(stopped.candidateAccepted, false);
      assert.ok(local.frames.every(frame => frame[0] !== 'REQ' && frame[0] !== 'EVENT')); assert.equal(local.auths.length, 1); assert.equal(local.auths[0]!.phase, 'comparison');
      local.enableFresh(); await start(page); await finish(page); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.verifyPersistence(); }); const after = await report(page); await save(mode, 'fresh-same-Core-receive', { after, ...local.evidence() }); common(after);
      assert.equal(after.result?.kind, 'finished'); assert.equal(after.candidateAccepted, true); assert.equal(after.candidateStored, true); assert.equal(after.selectedWireExact, true); assert.equal(after.unsolicitedStored, false); assert.equal(after.openingStarted, 2); assert.equal(after.sameCore, true); assert.equal(after.workerCreated, 2); assert.equal(after.workerTerminated, 2); assert.equal(after.originHeld, false); oracle(local, true);
    } else if (mode === 'erase') {
      await expect.poll(() => local.receiveAuthenticated()).toBe(true); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.erase(); }); await finish(page); const erased = await report(page); await save(mode, 'before-native-dispatch', { after: erased, ...local.evidence() }); common(erased);
      assert.equal(erased.beforeEraseAborted, true); assert.equal(erased.beforeEraseTransport, 'stopping'); assert.equal(erased.eraseObserved, true); assert.equal(erased.victimStored, false); assert.equal(erased.ingressEntered, 0);
      local.enableFresh(); await start(page); await finish(page); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.verifyPersistence(); }); const after = await report(page); await save(mode, 'fresh', { after, ...local.evidence() }); common(after); assert.equal(after.result?.kind, 'finished'); assert.equal(after.candidateAccepted, true); assert.equal(after.victimStored, false); assert.equal(after.unsolicitedStored, false); assert.equal(after.openingStarted, 2);
      const peer = oracle(local, true); assert.equal(peer.exchanges.length, 2); assert.deepEqual(peer.exchanges[1]!.clientIds.sort(), after.expectedIds.filter(id => id !== after.victim));
    } else {
      if (mode === 'queued') await expect.poll(async () => (await report(page)).nativePending).toBe(true);
      else {
        await expect.poll(() => mode === 'auth' ? local.receiveReady() : local.receiveAuthenticated()).toBe(true); await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.holdWriter(); });
        if (mode === 'auth') local.challengeReceive(); else local.sendEvents(); await expect.poll(async () => (await report(page)).nativePending).toBe(true);
      }
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.probeBusy(); }); await page.evaluate(() => { (globalThis as unknown as BrowserGlobal).runtimeMissing!.beginSource(); });
      if (mode !== 'queued') await expect.poll(async () => (await report(page)).workerTerminated).toBe(1);
      const held = await report(page); await save(mode, 'cancelled-held', { after: held, ...local.evidence() }); common(held); assert.equal(held.settled, false); assert.equal(held.sourceReady, false); assert.equal(held.writerHeld, true); assert.equal(held.writerReleased, false); assert.ok(['queued', 'busy'].includes(held.busyReason!)); assert.equal(held.ordinaryFenced, true); assert.equal(held.transport, 'stopping');
      if (mode === 'queued') { assert.equal(held.workerCreated, 0); assert.equal(held.metadataPages, 0); assert.equal(held.openingAborted.at(-1), true); assert.equal(held.originHeld, false); }
      else { assert.equal(held.originHeld, true); assert.equal(held.workerCreated, 1); assert.equal(held.workerTerminated, 1); if (mode === 'auth') { assert.equal(held.authEntered, 2); assert.equal(held.authReturned, 1); assert.equal(held.authSigned, 1); assert.equal(held.authAborted.at(-1), true); } else { /* task 12c: a parked ingress resumes before it ingests, so with the writer held the batch waits at the resume and the Core's ingest is not entered */ assert.equal(held.ingressEntered, 0); assert.equal(held.ingressReturned, 0); assert.equal(held.ingressPayloadReads, 0); } }
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.releaseWriter(); }); await finish(page); await expect.poll(async () => (await report(page)).sourceReady).toBe(true); const drained = await report(page); await save(mode, 'drained', { after: drained, ...local.evidence() }); common(drained); assert.equal(drained.originHeld, false); assert.equal(drained.sourcePhase, 'idle'); assert.equal(drained.ingressPayloadReads, 0); if (mode === 'auth') assert.equal(drained.authSigned, 1);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing!.closeSource(); }); const resumed = await report(page); await save(mode, 'ordinary-resumed', { after: resumed, ...local.evidence() }); common(resumed); assert.equal(resumed.sameCore, true); assert.equal(resumed.ordinaryFenced, false); oracle(local, mode !== 'queued');
    }
  } catch (error) { await save(mode, 'failure-before-cleanup', { after: await report(page).catch(cause => ({ reportError: String(cause) })), ...local.evidence() }); throw error; }
  finally { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMissing?.close(); }).catch(() => {}); await local.close(); }
});
