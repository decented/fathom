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
import type { RuntimeMediaRepairFixture, RuntimeMediaRepairMode, RuntimeMediaRepairReport } from './fixtures/runtime-media-repair';

test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SYNC_WORKER_CSP = (JSON.parse(readFileSync(resolve(ROOT, 'src/lib/platform/browser/sync-worker-policy.json'), 'utf8')) as { csp: string }).csp;
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
interface BrowserGlobal { runtimeRepair?: RuntimeMediaRepairFixture }
let directory = '', assets = ''; let tls: { key: Buffer; cert: Buffer };
async function listen(server: Server) { await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }); return (server.address() as AddressInfo).port; }
async function localFixture(holdImport: boolean) {
  let releaseImport!: () => void, importHeld = false, importReleased = false; const gate = new Promise<void>(yes => { releaseImport = yes; });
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
    if (holdImport && /runtime-media-repair-.*\.js$/.test(path)) { importHeld = true; await gate; importReleased = true; }
    response.writeHead(200, headers).end(await readFile(file));
  })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); }); });
  const sockets = new WebSocketServer({ server, path: '/relay' });
  sockets.on('connection', socket => { socket.on('message', data => {
    const wire = data.toString(); frames.push(wire);
    try {
      const [type, event] = JSON.parse(wire) as [string, Parameters<typeof verifyEvent>[0]];
      if (type !== 'EVENT' || wire !== '["EVENT",' + expectedWire + ']' || event.id !== expectedId || event.pubkey !== expectedDevice || !verifyEvent({ ...event })) throw Error('Unexpected actual relay publication');
      socket.send(JSON.stringify(['OK', event.id, true, 'stored']));
    } catch { errors.push('Invalid relay publication'); }
  }); });
  const port = await listen(server);
  return { get importHeld() { return importHeld; }, get importReleased() { return importReleased; }, releaseImport, origin: `https://127.0.0.1:${port}`, relay: `wss://127.0.0.1:${port}/relay`, unexpected, frames, errors, workerRequests,
    configure(wire: string, id: string, device: string) { expectedWire = wire; expectedId = id; expectedDevice = device; },
    async close() { releaseImport(); for (const socket of sockets.clients) socket.terminate(); await new Promise<void>(yes => sockets.close(() => yes())); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); } };
}
const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeRepair!.report());
const status = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeRepair!.status());
function common(value: RuntimeMediaRepairReport) {
  for (const key of ['pageOnlyDeviceKey', 'pageSeedSecretWiped', 'nativeDatabasePresent', 'coreWritable', 'sameCore', 'counterUnchanged', 'storedExactWire', 'eventQueueUnchanged'] as const) assert.equal(value[key], true, key);
  for (const key of ['NodeAuthBridge', 'productApproval', 'sessionClosed', 'rawSecretInIpc'] as const) assert.equal(value[key], false, key);
  assert.equal(value.RuntimeRepairBridge, true); assert.equal(value.pageSockets, 0); assert.deepEqual(value.errors, []); assert.deepEqual(value.violations, []);
}
async function save(mode: string, phase: string, after: RuntimeMediaRepairReport, extra: object) {
  const path = process.env.FATHOM_RUNTIME_MEDIA_REPAIR_EVIDENCE; if (!path) return;
  let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch { /* first report */ }
  reports.push({ mode, phase, after, ...extra, scope: 'Actual Root/Runtime/Core/IDB/KeyStore/WebLocks/Worker; page-only device key, explicit Runtime media repair under the family-record media consent; no product UI or Node signing bridge' });
  await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
test.beforeAll(async () => {
  const temporary = resolve(process.env.FATHOM_RUNTIME_MEDIA_REPAIR_TMPDIR ?? tmpdir()); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-runtime-media-')); assets = resolve(directory, 'assets');
  const key = resolve(directory, 'key.pem'), cert = resolve(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  tls = { key: await readFile(key), cert: await readFile(cert) };
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'vite-cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    resolve: { alias: { '$lib': resolve(ROOT, 'src/lib'), '$app/navigation': resolve(ROOT, 'test/camera-root/navigation.ts'), '$app/state': resolve(ROOT, 'test/camera-root/page.svelte.ts') } },
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify(JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    worker: { format: 'iife' }, build: { outDir: assets, emptyOutDir: false, lib: { entry: { 'runtime-media-repair': resolve(ROOT, 'test/e2e/fixtures/runtime-media-repair.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } },
  });
  if (process.env.FATHOM_RUNTIME_MEDIA_REPAIR_ASSETS) await cp(assets, process.env.FATHOM_RUNTIME_MEDIA_REPAIR_ASSETS, { recursive: true });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RUNTIME_MEDIA_REPAIR_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });

for (const mode of ['complete', 'source-auth', 'source-cold', 'erase'] as const) test('native Runtime media repair ' + mode, async ({ page }) => {
  const local = await localFixture(mode === 'source-cold'), media = await createUploadServer(tls, local.origin), pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const call = (name: 'start' | 'beginSource' | 'closeSource' | 'holdOrdinaryWork' | 'releaseOrdinaryWork' | 'releaseWriter' | 'stop' | 'erase' | 'lateLocalOutcome') =>
    page.evaluate(name => (globalThis as unknown as BrowserGlobal).runtimeRepair![name](), name);
  async function finish() {
    await expect.poll(async () => (await status(page)).repairSettled).toBe(true);
    const value = await report(page); common(value);
    assert.deepEqual(value.repairResult, { kind: 'finished', remotePossession: 'unverified', progress: {
      prepared: 1, attempted: 1, attemptedBytes: metadata.bytes.length, accepted: 1, refused: 0, errors: 0, unavailable: 0, applied: 1, ignored: 0, receiptErrors: 0,
    } });
    assert.equal(value.blobReceipt, 'ok'); assert.equal(value.blobQueueReceipt, 'ok'); assert.equal(value.eventReceipt, null);
    assert.equal(value.originHeld, false); assert.equal(value.workers, value.terminated); assert.deepEqual(local.frames, []);
    assert.equal(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).runtimeRepair!.ordinary()), 'stale'); return value;
  }
  let metadata!: Awaited<ReturnType<RuntimeMediaRepairFixture['metadata']>>;
  try {
    await page.goto(local.origin);
    metadata = await page.evaluate(async ({ mode, relay, endpoint }) => {
      const path = '/runtime-media-repair.js'; const module = await import(/* @vite-ignore */ path) as { createRuntimeMediaRepairFixture(mode: RuntimeMediaRepairMode, relay: string, media: string): Promise<RuntimeMediaRepairFixture> };
      const fixture = await module.createRuntimeMediaRepairFixture(mode, relay, endpoint); (globalThis as unknown as BrowserGlobal).runtimeRepair = fixture; return fixture.metadata();
    }, { mode, relay: local.relay, endpoint: media.origin });
    local.configure(metadata.wire, metadata.eventId, metadata.devicePubkey); media.configure({ hash: metadata.hash, bytes: new Uint8Array(metadata.bytes), devicePubkey: metadata.devicePubkey });
    const before = await report(page); common(before); assert.equal(before.choice, 'record'); assert.equal(before.workers, 0); assert.deepEqual(media.methods, []);
    await save(mode, 'inert-record-consent', before, { actualMediaACK: false, actualRelayACK: false });
    if (mode === 'source-auth') await call('holdOrdinaryWork');
    if (mode === 'erase') media.setMode('held');
    await call('start');
    if (mode === 'source-auth' || mode === 'source-cold') {
      if (mode === 'source-auth') await expect.poll(async () => (await status(page)).authEntered).toBe(1);
      else await expect.poll(() => local.importHeld).toBe(true);
      await call('beginSource');
      await expect.poll(async () => (await status(page)).repairResult !== null).toBe(true);
      if (mode === 'source-auth') await expect.poll(async () => (await status(page)).terminated).toBe(1);
      const held = await status(page); common(held); assert.equal(held.sourceReady, false); assert.equal(held.repairSettled, false);
      assert.equal(held.ordinaryFenced, true); assert.equal(held.ordinaryGetterCalls, held.ordinaryGetterCallsBeforeSource);
      assert.deepEqual(media.methods, []); assert.equal((held.repairResult as { reason: string }).reason, 'cancelled');
      if (mode === 'source-auth') { assert.equal(held.writerHeld, true); assert.equal(held.writerReleased, false); assert.equal(held.authPhysical, 0); assert.equal(held.originHeld, true); }
      else { assert.equal(held.workers, 0); assert.equal(held.originHeld, false); assert.equal(local.importReleased, false); }
      await save(mode, 'Source-retains-actual-physical-work', held, { actualMediaACK: false, actualRelayACK: false });
      if (mode === 'source-auth') {
        await call('releaseWriter'); await expect.poll(async () => (await status(page)).authPhysical).toBe(1);
        const drained = await status(page); assert.equal(drained.sourceReady, false); assert.equal(drained.oldWorkReturned, false);
        await call('releaseOrdinaryWork');
      } else local.releaseImport();
      await expect.poll(async () => (await status(page)).sourceReady).toBe(true);
      await call('closeSource');
      const returned = await report(page); common(returned); assert.equal(returned.choice, 'record'); assert.equal(returned.originHeld, false); assert.equal(returned.repairSettled, true);
      await save(mode, 'returned-same-Core-same-record-consent', await report(page), { actualMediaACK: false, actualRelayACK: false });
      await call('start');
    }
    if (mode === 'erase') {
      await expect.poll(() => media.completedBodies).toBe(1); await call('erase'); await call('stop'); media.release(); await call('lateLocalOutcome');
      const erased = await report(page); common(erased); assert.equal(erased.blobPresent, false); assert.equal(erased.blobQueuePresent, false);
      assert.equal(erased.blobReceipt, null); assert.equal(erased.lateOutcome, 'ignored'); assert.equal(erased.eventReceipt, null); assert.deepEqual(local.frames, []);
      await save(mode, 'physical-erasure-rejects-late-LOCAL-outcome', erased, { http: media.evidence, actualMediaACK: false, actualRelayACK: false });
    } else {
      const first = await finish(); assert.equal(media.completedBodies, 1);
      await save(mode, 'actual-held-ciphertext-and-HTTP-descriptor', first, { http: media.evidence, actualMediaACK: true, actualRelayACK: false });
      // Real prior ACK remains sticky for ordinary sending, but a new explicit
      // repair sends the same exact bounded ciphertext to this one server.
      media.setMode('existing'); await call('start'); const second = await finish(); assert.equal(media.completedBodies, 2);
      await save(mode, 'explicit-repair-after-real-prior-HTTP-ACK', second, { http: media.evidence, actualMediaACK: true, actualRelayACK: false });
      assert.equal(media.evidence.puts, 2); assert.equal(media.evidence.bodyExact, true); assert.equal(media.evidence.hashExact, true); assert.equal(media.evidence.deviceCredential, true);
      assert.equal(media.evidence.cookieOmitted, true); assert.equal(media.evidence.referrerOmitted, true);
    }
    assert.equal(media.canaryRequests, 0); assert.deepEqual(media.errors, []); assert.deepEqual(local.errors, []); assert.deepEqual(local.unexpected, []); assert.deepEqual(pageErrors, []);
    assert.equal(local.workerRequests.preflight, local.workerRequests.execution);
  } catch (error) { await save(mode, 'failure-before-cleanup', await status(page).catch(() => null) as RuntimeMediaRepairReport, { error: String(error) }); throw error; }
  finally {
    local.releaseImport();
    try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).runtimeRepair?.close(); }); }
    finally { await Promise.all([media.close(), local.close()]); }
  }
});
