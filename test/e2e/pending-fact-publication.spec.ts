import assert from 'node:assert/strict';
import { test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { PendingFactPublicationFixture, PendingNativeMode, PendingNativeReport } from './fixtures/pending-fact-publication';

test.describe.configure({ mode: 'serial' });
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ['--ignore-certificate-errors'] } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
interface BrowserGlobal { pendingPublication?: PendingFactPublicationFixture }
let directory = '', assets = ''; let tls: { key: Buffer; cert: Buffer };
async function listen(server: Server) { await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); }); return (server.address() as AddressInfo).port; }
async function localFixture() {
  const unexpected: string[] = [];
  const server = createServer(tls, (request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': POLICY }).end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pending fact publication proof</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || !['.js', '.css'].includes(extname(file))) { unexpected.push(path); response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': extname(file) === '.js' ? 'text/javascript' : 'text/css', 'cache-control': 'no-cache' }).end(await readFile(file));
  })().catch(() => { if (!response.headersSent) response.writeHead(404); response.end(); }); });
  const port = await listen(server);
  return { origin: `https://127.0.0.1:${port}`, unexpected, async close() { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); } };
}
const report = (page: Page) => page.evaluate(() => (globalThis as unknown as BrowserGlobal).pendingPublication!.report());
function common(value: PendingNativeReport) {
  for (const key of ['CoreAuthority', 'RuntimePreparationBridge', 'pageOnlyDeviceKey', 'pageSeedSecretWiped', 'nativeDatabasePresent', 'coreWritable', 'sameCore', 'signed', 'existingReceiptUnchanged', 'counterUnchanged'] as const) assert.equal(value[key], true, key);
  for (const key of ['NetworkGrant', 'NodeAuthBridge', 'productApproval', 'publicationGrant', 'mediaGrant', 'actualRelayACK', 'sessionClosed', 'originHeld'] as const) assert.equal(value[key], false, key);
  assert.equal(value.historicalReceiptSource, 'local-fixture-metadata'); assert.equal(value.lateOutcomeSource, 'local-fixture-outcome');
  assert.equal(value.workers, 0); assert.equal(value.sockets, 0); assert.equal(value.authCalls, 0);
  assert.deepEqual(value.errors, []); assert.deepEqual(value.violations, []);
}
async function save(mode: string, phase: string, after: PendingNativeReport, unexpected: string[]) {
  const path = process.env.FATHOM_PENDING_FACT_EVIDENCE; if (!path) return;
  let reports: unknown[] = []; try { reports = (JSON.parse(await readFile(path, 'utf8')) as { reports: unknown[] }).reports; } catch { /* first report */ }
  reports.push({ mode, phase, value: { after, unexpected }, scope: 'actual Root/Core/IDB/KeyStore/WebLocks; page-only device key; original explicit local Runtime preparation and Core ciphertext preparation only; no network or product grant' });
  await writeFile(path, JSON.stringify({ reports }, null, 2) + '\n');
}
test.beforeAll(async () => {
  const temporary = resolve(process.env.FATHOM_PENDING_FACT_TMPDIR ?? tmpdir()); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-pending-fact-')); assets = resolve(directory, 'assets');
  const key = resolve(directory, 'key.pem'), cert = resolve(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  tls = { key: await readFile(key), cert: await readFile(cert) };
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'vite-cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    resolve: { alias: { '$lib': resolve(ROOT, 'src/lib'), '$app/navigation': resolve(ROOT, 'test/camera-root/navigation.ts'), '$app/state': resolve(ROOT, 'test/camera-root/page.svelte.ts') } },
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify(JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')).version), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    worker: { format: 'iife' }, build: { outDir: assets, emptyOutDir: false, lib: { entry: { 'pending-fact-publication': resolve(ROOT, 'test/e2e/fixtures/pending-fact-publication.ts') }, formats: ['es'], fileName: (_format, name) => name + '.js' } },
  });
  if (process.env.FATHOM_PENDING_FACT_ASSETS) await cp(assets, process.env.FATHOM_PENDING_FACT_ASSETS, { recursive: true });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_PENDING_FACT_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['authorized', 'creator-dependent'] as const) test('native positive pending fact ' + mode, async ({ page }) => {
  const local = await localFixture(), pageErrors: string[] = []; page.on('pageerror', error => pageErrors.push(error.message));
  try {
    await page.goto(local.origin);
    await page.evaluate(async mode => { const path = '/pending-fact-publication.js'; const module = await import(/* @vite-ignore */ path) as { createPendingFactPublicationFixture(mode: PendingNativeMode): Promise<PendingFactPublicationFixture> };
      (globalThis as unknown as BrowserGlobal).pendingPublication = await module.createPendingFactPublicationFixture(mode); }, mode);
    const before = await report(page); await save(mode, 'passive', before, local.unexpected); common(before);
    assert.equal(before.ledgerAccepted, true); assert.equal(before.modelHeld, true); assert.equal(before.modelFolded, false);
    assert.equal(before.queuePresent, false); assert.equal(before.sourceStored, true); assert.equal(before.storedExactWire, true); assert.equal(before.eventsUnchanged, true);
    await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).pendingPublication!.prepare(); });
    const prepared = await report(page); assert.equal(prepared.localPreparationKind, 'prepared'); assert.equal(prepared.settled, true);
    assert.equal(prepared.queuePresent, mode === 'authorized');
    if (mode === 'creator-dependent') await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).pendingPublication!.forceExistingQueue(); });
    await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).pendingPublication!.exercise(); });
    const checked = await report(page); await save(mode, mode === 'authorized' ? 'prepared' : 'refused', checked, local.unexpected); common(checked);
    assert.equal(checked.ledgerAccepted, true); assert.equal(checked.modelHeld, true); assert.equal(checked.modelFolded, false);
    assert.equal(checked.storedExactWire, true); assert.equal(checked.eventsUnchanged, true);
    if (mode === 'authorized') {
      assert.deepEqual(checked.sourceProof, { kind: 'fact', proof: 'valid-pending' });
      assert.equal(checked.ordinaryKind, 'ready'); assert.equal(checked.repairKind, 'ready'); assert.equal(checked.ordinaryWireExact, true); assert.equal(checked.repairWireExact, true);
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).pendingPublication!.eraseAndComplete(); });
      const erased = await report(page); await save(mode, 'erased-late-local-result', erased, local.unexpected); common(erased);
      assert.equal(erased.lateCompletion, 'ignored'); assert.equal(erased.queuePresent, false); assert.equal(erased.sourceStored, false);
      // Physical erasure does not require an immediate model refold.
      assert.equal(erased.ledgerAccepted, true); assert.equal(erased.modelHeld, true); assert.equal(erased.eventsUnchanged, false);
    } else {
      assert.deepEqual(checked.sourceProof, { kind: 'blocked', reason: 'not-item-authorized' });
      assert.equal(checked.ordinaryKind, 'blocked'); assert.equal(checked.ordinaryReason, 'not-item-authorized'); assert.equal(checked.repairKind, 'blocked'); assert.equal(checked.repairReason, 'not-item-authorized');
      await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).pendingPublication!.receiveCreator(); });
      const arrived = await report(page); await save(mode, 'exact-earlier-create-arrived', arrived, local.unexpected); common(arrived);
      assert.equal(arrived.creatorReceived, true); assert.equal(arrived.modelFolded, true); assert.equal(arrived.modelHeld, false); assert.equal(arrived.storedExactWire, true); assert.equal(arrived.eventsUnchanged, false);
      assert.deepEqual(arrived.sourceProof, { kind: 'fact', proof: 'folded' });
      assert.equal(arrived.ordinaryKind, 'ready'); assert.equal(arrived.repairKind, 'ready'); assert.equal(arrived.ordinaryWireExact, true); assert.equal(arrived.repairWireExact, true);
    }
    assert.deepEqual(local.unexpected, []); assert.deepEqual(pageErrors, []);
  } finally { try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).pendingPublication?.close(); }); } finally { await local.close(); } }
});
