import assert from 'node:assert/strict';
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import { createUploadServer } from './fixtures/upload-server';
import type { RuntimeMediaConsentFixture, RuntimeMediaMode, RuntimeMediaReport } from './fixtures/runtime-media-consent';

test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SYNC_WORKER_CSP = (JSON.parse(readFileSync(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
interface BrowserGlobal { runtimeMedia?: RuntimeMediaConsentFixture }
let directory = '', assets = ''; let tls: { key: Buffer; cert: Buffer };
async function listen(server: Server) { await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }); return (server.address() as AddressInfo).port; }
async function localFixture() {
  const unexpected: string[] = [], frames: string[] = [], errors: string[] = [], workerRequests = { preflight: 0, execution: 0 };
  let expectedWire = '', expectedId = '', expectedDevice = '';
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': POLICY }).end('<!doctype html><meta charset="utf-8"><title>Runtime media consent proof</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || !['.js', '.css'].includes(extname(file))) { unexpected.push(path); response.writeHead(404).end(); return; }
    const headers: Record<string, string> = { 'content-type': extname(file) === '.js' ? 'text/javascript' : 'text/css', 'cache-control': 'no-cache' };
    if (path.includes('sync-worker-entry')) {
      headers['content-security-policy'] = SYNC_WORKER_CSP;
      if (request.headers['sec-fetch-dest'] === 'worker') workerRequests.execution++; else workerRequests.preflight++;
    }
    response.writeHead(200, headers).end(await readFile(file));
  })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); }); });
  const sockets = new WebSocketServer({ server, path: '/relay' });
  sockets.on('connection', socket => { socket.on('message', data => {
    const wire = data.toString();
    // The publish lane also sends the family record's staged gift wraps (M4 task 5), and a guardian's notice of the removal the family holds (02 §4): accept them apart; `frames` and the strict check are about the fact.
    try { const [type, event] = JSON.parse(wire) as [string, Parameters<typeof verifyEvent>[0]]; if (type === 'EVENT' && (event.kind === 1059 || event.kind === 4470) && verifyEvent({ ...event })) { socket.send(JSON.stringify(['OK', event.id, true, ''])); return; } } catch { /* checked below */ }
    frames.push(wire);
    try {
      const [type, event] = JSON.parse(wire) as [string, Parameters<typeof verifyEvent>[0]];
      if (type !== 'EVENT' || wire !== '["EVENT",' + expectedWire + ']' || event.id !== expectedId || event.pubkey !== expectedDevice || !verifyEvent({ ...event })) throw Error('Unexpected actual relay publication');
      socket.send(JSON.stringify(['OK', event.id, true, 'stored']));
    } catch { errors.push('Invalid relay publication'); }
  }); });
  const port = await listen(server);
  return { origin: `https://127.0.0.1:${port}`, relay: `wss://127.0.0.1:${port}/relay`, unexpected, frames, errors, workerRequests,
    configure(wire: string, id: string, device: string) { expectedWire = wire; expectedId = id; expectedDevice = device; },
    async close() { for (const socket of sockets.clients) socket.terminate(); await new Promise<void>(yes => sockets.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); } };
}
const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.report());
const status = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.status());
function common(value: RuntimeMediaReport) {
  for (const key of ['pageOnlyDeviceKey', 'pageSeedSecretWiped', 'nativeDatabasePresent', 'coreWritable', 'sameCore', 'counterUnchanged', 'storedExactWire'] as const) assert.equal(value[key], true, key);
  for (const key of ['NodeAuthBridge', 'productApproval', 'sessionClosed', 'rawSecretInIpc'] as const) assert.equal(value[key], false, key);
  assert.equal(value.pageSockets, 0); assert.deepEqual(value.errors, []); assert.deepEqual(value.violations, []);
}
async function save(mode: string, phase: string, after: RuntimeMediaReport, extra: object) {
  const path = process.env.FATHOM_RUNTIME_MEDIA_EVIDENCE; if (!path) return;
  let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch { /* first report */ }
  reports.push({ mode, phase, after, ...extra, scope: 'Actual Root/Runtime/Core/IDB/KeyStore/WebLocks/Worker; page-only device key, family-record media consent and separate outgoing commands; no product UI or Node signing bridge' });
  await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
test.beforeAll(async () => {
  const temporary = resolve(process.env.FATHOM_RUNTIME_MEDIA_TMPDIR ?? tmpdir()); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-runtime-media-')); assets = resolve(directory, 'assets');
  const key = resolve(directory, 'key.pem'), cert = resolve(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  tls = { key: await readFile(key), cert: await readFile(cert) };
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'vite-cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    resolve: { alias: { '$lib': resolve(ROOT, 'src/lib'), '$app/navigation': resolve(ROOT, 'test/camera-root/navigation.ts'), '$app/state': resolve(ROOT, 'test/camera-root/page.svelte.ts') } },
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify(JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    worker: { format: 'iife' }, build: { outDir: assets, emptyOutDir: false, lib: { entry: { 'runtime-media-consent': resolve(ROOT, 'test/e2e/fixtures/runtime-media-consent.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } },
  });
  if (process.env.FATHOM_RUNTIME_MEDIA_ASSETS) await cp(assets, process.env.FATHOM_RUNTIME_MEDIA_ASSETS, { recursive: true });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RUNTIME_MEDIA_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });

for (const mode of ['complete', 'source-auth', 'erase'] as const) test('native Runtime media consent ' + mode, async ({ page }) => {
  const local = await localFixture(), media = await createUploadServer(tls, local.origin), pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  try {
    await page.goto(local.origin);
    const metadata = await page.evaluate(async ({ mode, relay, endpoint }) => {
      const path = '/runtime-media-consent.js'; const module = await import(/* @vite-ignore */ path) as { createRuntimeMediaConsentFixture(mode: RuntimeMediaMode, relay: string, media: string): Promise<RuntimeMediaConsentFixture> };
      const fixture = await module.createRuntimeMediaConsentFixture(mode, relay, endpoint); (globalThis as unknown as BrowserGlobal).runtimeMedia = fixture; return fixture.metadata();
    }, { mode, relay: local.relay, endpoint: media.origin });
    local.configure(metadata.wire, metadata.eventId, metadata.devicePubkey); media.configure({ hash: metadata.hash, bytes: new Uint8Array(metadata.bytes), devicePubkey: metadata.devicePubkey });
    const before = await report(page); common(before); assert.equal(before.choice, 'record'); assert.equal(before.mediaBlocked, false); assert.equal(before.workers, 0); assert.deepEqual(media.methods, []);
    await save(mode, 'inert-record-consent', before, { actualMediaACK: false, actualRelayACK: false });
    if (mode === 'source-auth') await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.holdOrdinaryWork());
    if (mode === 'erase') media.setMode('held');
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.start());
    if (mode === 'source-auth') {
      await expect.poll(async () => (await status(page)).authEntered).toBe(1);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.beginSource());
      const retired = await status(page); common(retired);
      assert.equal(retired.choice, 'record'); assert.equal(retired.ordinaryFenced, true);
      assert.equal(retired.ordinaryGetterCalls, retired.ordinaryGetterCallsBeforeSource); assert.equal(retired.oldWorkReturned, false); assert.equal(retired.sourceReady, false);
      await expect.poll(async () => (await status(page)).terminated).toBe(1);
      const held = await status(page); assert.equal(held.writerHeld, true); assert.equal(held.writerReleased, false); assert.equal(held.authPhysical, 0); assert.equal(held.originHeld, true); assert.deepEqual(media.methods, []);
      await save(mode, 'Source-intent-with-native-auth-held', held, { actualMediaACK: false, actualRelayACK: false });
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.releaseWriter());
      await expect.poll(async () => (await status(page)).authPhysical).toBe(1);
      const drained = await report(page); assert.equal(drained.sourceReady, false); assert.equal(drained.oldWorkReturned, false);
      await save(mode, 'Source-waits-for-ordinary-work-to-drain', drained, { actualMediaACK: false, actualRelayACK: false });
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.releaseOrdinaryWork());
      await expect.poll(async () => (await report(page)).sourceReady).toBe(true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.closeSource());
      const ordinary = await report(page); common(ordinary); assert.equal(ordinary.choice, 'record'); // The kept Runtime resumes publishing on its own (05 §6), so the origin may be held again.
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.start());
    }
    if (mode === 'erase') {
      await expect.poll(() => media.completedBodies).toBe(1);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.erase());
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.stop()); media.release();
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.lateLocalOutcome());
      const erased = await report(page); common(erased); assert.equal(erased.blobPresent, false); assert.equal(erased.blobQueuePresent, false); assert.equal(erased.blobReceipt, null); assert.equal(erased.lateOutcome, 'ignored');
      assert.equal(erased.eventReceipt, 'pending'); assert.deepEqual(local.frames, []);
      await save(mode, 'physical-erasure-and-late-local-result', erased, { http: media.evidence, actualMediaACK: false, actualRelayACK: false });
    } else {
      await expect.poll(async () => (await report(page)).eventReceipt).toBe('ok');
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeMedia!.stop());
      const complete = await report(page); common(complete); assert.equal(complete.blobReceipt, 'ok'); assert.equal(complete.blobQueueReceipt, 'ok'); assert.equal(complete.choice, 'record'); assert.equal(complete.originHeld, false);
      assert.deepEqual(media.evidence, { preflights: 1, puts: 1, bodyExact: true, hashExact: true, deviceCredential: true, cookieOmitted: true, referrerOmitted: true });
      // The existing driver's fresh-connection reset can retire the first
      // reservation and resend. Every publication must preserve the exact wire.
      assert.ok(local.frames.length > 0);
      for (const frame of local.frames) assert.equal(frame, '["EVENT",' + metadata.wire + ']');
      assert.equal(complete.terminated, complete.workers);
      await save(mode, 'actual-media-descriptor-and-dependent-relay-ACK', complete, { http: media.evidence, actualMediaACK: true, actualRelayACK: true });
    }
    assert.equal(media.canaryRequests, 0); assert.deepEqual(media.errors, []); assert.deepEqual(local.errors, []); assert.deepEqual(local.unexpected, []); assert.deepEqual(pageErrors, []);
  } finally {
    try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeMedia?.close(); }); }
    finally { await Promise.all([media.close(), local.close()]); }
  }
});
