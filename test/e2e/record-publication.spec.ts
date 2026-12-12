import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fathomMessageRegistry } from '../../scripts/message-registry.mjs';
import type { RecordPublicationFixture } from './fixtures/record-publication';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
interface BrowserGlobal { recordPublication?: RecordPublicationFixture }
let directory = '', assets = '';
test.beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), 'fathom-current-record-native-')); assets = resolve(directory, 'assets');
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: resolve(ROOT, 'test/e2e/fixtures/record-publication.ts'), formats: ['es'], fileName: () => 'record-publication.js' } },
  });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_CURRENT_RECORD_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['positive', 'barriers', 'proof', 'intent'] as const) test(`native Core current record proof ${mode}`, async ({ page }) => {
  const unexpected: string[] = [], errors: string[] = [], snapshots: unknown[] = [];
  const server = createServer((request, response) => { void (async () => {
    const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname;
    if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Current record proof</title>'); return; }
    const file = resolve(assets, '.' + path);
    if (!file.startsWith(assets + '/') || extname(file) !== '.js') { unexpected.push(path); response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
  })().catch(() => { response.writeHead(404).end(); }); });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.report());
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await page.evaluate(async () => {
      const path = '/record-publication.js'; const module = await import(/* @vite-ignore */ path) as { createRecordPublicationFixture(): Promise<RecordPublicationFixture> };
      (globalThis as unknown as BrowserGlobal).recordPublication = await module.createRecordPublicationFixture();
    });
    const before = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.stored());
    if (mode === 'positive') {
      for (const role of ['identity', 'device'] as const) {
        const actual = await page.evaluate(role => (globalThis as unknown as BrowserGlobal).recordPublication!.inspect(role), role);
        snapshots.push({ phase: 'actual-core-current-head-sealed-origin', role, actual });
        assert.equal(actual.kind, 'current-record-evidence');
        if (actual.kind !== 'current-record-evidence') throw Error('Expected current record evidence');
        assert.equal(actual.transportRole, role); assert.equal(actual.dispatch, 'blocked');
      }
      assert.equal((await report()).writerHeld, false);
    } else if (mode === 'barriers') {
      const results = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.barriers()); snapshots.push({ results });
      assert.equal(results.length, 8);
      for (const value of results) { assert.equal(value.cachedUnchanged, true); assert.equal(value.result.kind, value.type === 'event' ? 'refused' : 'current-record-evidence'); }
    } else {
      await page.evaluate(intent => (globalThis as unknown as BrowserGlobal).recordPublication!.hold(intent ? 3 : 1), mode === 'intent');
      await expect.poll(async () => (await report()).readStarted).toBe(true);
      await expect.poll(async () => (await report()).holdActive).toBe(true);
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.abort());
      const held = await report(); snapshots.push({ phase: 'logical-abort-native-read-still-pending', held });
      assert.equal(held.logicalAbort, true); assert.equal(held.nativeDatabasePresent, true); assert.equal(held.probeGetters, 0);
      assert.deepEqual(held.probeResult, { kind: 'refused', reason: 'busy' });
      assert.equal(held.heldMetadataName.startsWith(mode === 'intent' ? 'record-fanout:i1:' : 'record-fanout:p1:'), true);
      assert.deepEqual({ settled: held.operationSettled, finished: held.nativeReadFinished, next: held.nextEntered, held: held.writerHeld, released: held.holdReleased },
        { settled: false, finished: false, next: false, held: true, released: false });
      await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.release());
      const after = await report(); snapshots.push({ phase: 'native-read-and-writer-retired', after });
      assert.deepEqual({ settled: after.operationSettled, finished: after.nativeReadFinished, next: after.nextEntered, held: after.writerHeld, released: after.holdReleased },
        { settled: true, finished: true, next: true, held: false, released: true });
      assert.deepEqual(after.result, { kind: 'refused', reason: 'aborted' }); assert.deepEqual(after.errors, []);
      assert.equal((await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.inspect('device'))).kind, 'current-record-evidence');
    }
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).recordPublication!.stored()), before);
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  } finally {
    if (process.env.FATHOM_CURRENT_RECORD_EVIDENCE) await writeFile(process.env.FATHOM_CURRENT_RECORD_EVIDENCE + `.${mode}.json`, JSON.stringify({ snapshots, scope: 'Actual Core/IDB/WebLocks, synthetic page-only memory keys; no Runtime/Worker/Root/transport or publication capability' }, null, 2) + '\n');
    try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).recordPublication?.close(); }); }
    finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
  }
});
