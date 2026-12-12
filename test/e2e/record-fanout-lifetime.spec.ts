import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { RecordFanoutLifetimeFixture } from './fixtures/record-fanout-lifetime';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let directory = '', assets = '';
interface BrowserGlobal { recordLifetime?: RecordFanoutLifetimeFixture }
test.beforeAll(async () => {
  const temporary = process.env.FATHOM_RECORD_LIFETIME_TMPDIR ?? tmpdir(); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-record-lifetime-')); assets = resolve(directory, 'assets');
  await build({ root: ROOT, configFile: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: resolve(ROOT, 'test/e2e/fixtures/record-fanout-lifetime.ts'), formats: ['es'], fileName: () => 'record-lifetime.js' } },
  });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RECORD_LIFETIME_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
test('record cancellation retains its real queued IDB read and native writer', async ({ page }) => {
  const unexpected: string[] = [], errors: string[] = [];
  const server = createServer((request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Record lifetime proof</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { unexpected.push(path); response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
  })().catch(() => { response.writeHead(404).end(); }); });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const port = (server.address() as AddressInfo).port;
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.report());
  page.on('pageerror', error => errors.push(error.message));
  const snapshots: unknown[] = [];
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await page.evaluate(async () => {
      const path = '/record-lifetime.js'; const module = await import(/* @vite-ignore */ path) as { createRecordFanoutLifetimeFixture(): Promise<RecordFanoutLifetimeFixture> };
      (globalThis as unknown as BrowserGlobal).recordLifetime = await module.createRecordFanoutLifetimeFixture();
      (globalThis as unknown as BrowserGlobal).recordLifetime!.start();
    });
    await expect.poll(async () => (await report()).readStarted).toBe(true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.abort());
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.probeBusy());
    const held = await report(); snapshots.push({ phase: 'cancelled-with-native-transaction-still-held', held });
    assert.deepEqual({ settled: held.operationSettled, nextEntered: held.nextEntered, nativeReadFinished: held.nativeReadFinished, blockReleased: held.blockReleased, writerHeld: held.writerHeld },
      { settled: false, nextEntered: false, nativeReadFinished: false, blockReleased: false, writerHeld: true });
    assert.equal(held.probeGetterCalls, 0); assert.deepEqual(held.probeResult, { kind: 'refused', reason: 'busy' });
    assert.equal(held.blockHeld, true); assert.equal(held.nativeDatabasePresent, true); assert.deepEqual(held.errors, []);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.release());
    const after = await report(); snapshots.push({ phase: 'native-transaction-and-read-drained', after });
    assert.equal(after.operationSettled, true); assert.equal(after.nextEntered, true); assert.equal(after.nativeReadFinished, true); assert.equal(after.blockReleased, true);
    assert.deepEqual(after.result, { kind: 'refused', reason: 'aborted' }); assert.equal(after.writerHeld, false);
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.stored()), { wraps: 0, outbox: 0 });
    const resumed = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.stageAgain());
    assert.equal(resumed.kind, 'committed');
    assert.equal(resumed.created, 1);
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.stored()), { wraps: 1, outbox: 1 });
    snapshots.push({ phase: 'fresh-explicit-staging-after-native-retirement', resumed });
    const origin = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.inspectOrigin());
    assert.equal(origin?.kind, 'local-record-origin'); snapshots.push({ phase: 'actual-core-staged-origin-from-native-store', origin });
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.holdOrigin());
    await expect.poll(async () => (await report()).originReadStarted).toBe(true);
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.abortOrigin());
    const originHeld = await report(); snapshots.push({ phase: 'cancelled-origin-read-native-transaction-queued', originHeld });
    assert.deepEqual({ settled: originHeld.originSettled, nativeReadFinished: originHeld.originReadFinished, nextEntered: originHeld.originNextEntered, writerHeld: originHeld.writerHeld },
      { settled: false, nativeReadFinished: false, nextEntered: false, writerHeld: true });
    await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.releaseOrigin());
    const originRetired = await report(); snapshots.push({ phase: 'origin-provider-and-native-writer-retired', originRetired });
    assert.deepEqual({ settled: originRetired.originSettled, nativeReadFinished: originRetired.originReadFinished, nextEntered: originRetired.originNextEntered, writerHeld: originRetired.writerHeld },
      { settled: true, nativeReadFinished: true, nextEntered: true, writerHeld: false });
    assert.deepEqual(originRetired.originResult, { kind: 'refused', name: 'AbortError' }); assert.deepEqual(originRetired.errors, []);
    assert.equal((await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.inspectOrigin()))?.kind, 'local-record-origin');
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordLifetime!.stored()), { wraps: 1, outbox: 1 });

    assert.deepEqual(after.errors, []); assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  } finally {
    if (process.env.FATHOM_RECORD_LIFETIME_EVIDENCE) await writeFile(process.env.FATHOM_RECORD_LIFETIME_EVIDENCE, JSON.stringify({ snapshots, scope: 'Synthetic Core fixture, actual browser IDB/WebLocks; memory key store; no Runtime, signing bridge, Worker or network grant' }, null, 2) + '\n');
    try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).recordLifetime?.close(); }); }
    finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
  }
});
