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
import type { RetainedWrapOriginFixture } from './fixtures/retained-wrap-origin';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
interface BrowserGlobal { retainedWrapOrigin?: RetainedWrapOriginFixture }
let directory = '', assets = '';
test.beforeAll(async () => {
  const temporary = process.env.FATHOM_RETAINED_WRAP_TMPDIR ?? tmpdir(); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-retained-wrap-')); assets = resolve(directory, 'assets');
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent', plugins: [fathomMessageRegistry(), svelte()],
    define: { __SYNC_BUILD__: JSON.stringify('fixture-build'), __APP_VERSION__: JSON.stringify('0.2.0'), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': '""' },
    build: { outDir: assets, lib: { entry: resolve(ROOT, 'test/e2e/fixtures/retained-wrap-origin.ts'), formats: ['es'], fileName: () => 'retained-wrap.js' } },
  });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_RETAINED_WRAP_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const mode of ['positive', 'ambiguous', 'first-proof', 'intent'] as const) {
  test(`native retained wrap origin ${mode}`, async ({ page }) => {
    const unexpected: string[] = [], errors: string[] = [], snapshots: unknown[] = [];
    const server = createServer((request, response) => { void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname;
      if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Retained origin proof</title>'); return; }
      const file = resolve(assets, '.' + path);
      if (!file.startsWith(assets + '/') || extname(file) !== '.js') { unexpected.push(path); response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
    })().catch(() => { response.writeHead(404).end(); }); });
    await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
    const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.report());
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await page.evaluate(async () => {
        const path = '/retained-wrap.js'; const module = await import(/* @vite-ignore */ path) as { createRetainedWrapOriginFixture(): Promise<RetainedWrapOriginFixture> };
        (globalThis as unknown as BrowserGlobal).retainedWrapOrigin = await module.createRetainedWrapOriginFixture();
      });
      const before = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.stored());
      if (mode === 'positive') {
        const record = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.inspect('record'));
        const epoch = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.inspect('epoch'));
        assert.equal(record?.purpose, 'family-record'); assert.equal(epoch?.purpose, 'owner-family-epochs');
        snapshots.push({ phase: 'actual-core-native-creation-both-purposes', record, epoch });
      } else if (mode === 'ambiguous') {
        const actual = await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.ambiguous());
        snapshots.push({ phase: 'both-addressable-proof-namespaces', actual });
        assert.equal((actual.result as { kind: string }).kind, 'refused'); assert.equal(actual.vaultOpens, 0);
      } else {
        await page.evaluate((intent: boolean) => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.hold(intent ? 3 : 1), mode === 'intent');
        await expect.poll(async () => (await report()).readStarted).toBe(true);
        await expect.poll(async () => (await report()).holdActive).toBe(true);
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.abort());
        const held = await report(); snapshots.push({ phase: 'cancelled-with-native-provider-queued', held });
        assert.equal(held.logicalAbort, true); assert.equal(held.nativeDatabasePresent, true);
        assert.equal(held.heldMetadataName.startsWith(mode === 'intent' ? 'epoch-fanout:i1:' : 'record-fanout:p1:'), true);
        assert.deepEqual({ settled: held.operationSettled, nativeReadFinished: held.nativeReadFinished, nextEntered: held.nextEntered, writerHeld: held.writerHeld, released: held.holdReleased },
          { settled: false, nativeReadFinished: false, nextEntered: false, writerHeld: true, released: false });
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.release());
        const after = await report(); snapshots.push({ phase: 'actual-native-read-and-writer-retired', after });
        assert.deepEqual({ settled: after.operationSettled, nativeReadFinished: after.nativeReadFinished, nextEntered: after.nextEntered, writerHeld: after.writerHeld, released: after.holdReleased },
          { settled: true, nativeReadFinished: true, nextEntered: true, writerHeld: false, released: true });
        assert.deepEqual(after.result, { kind: 'refused', name: 'AbortError' }); assert.deepEqual(after.errors, []);
        assert.equal((await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.inspect('epoch')))?.purpose, 'owner-family-epochs');
      }
      assert.deepEqual(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).retainedWrapOrigin!.stored()), before);
      assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    } finally {
      if (process.env.FATHOM_RETAINED_WRAP_EVIDENCE) await writeFile(process.env.FATHOM_RETAINED_WRAP_EVIDENCE + `.${mode}.json`, JSON.stringify({ snapshots, scope: 'Synthetic actual Core/IDB/WebLocks with explicit memory keys; no Root, Runtime, Worker, Android hardware key, account or publication grant' }, null, 2) + '\n');
      try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).retainedWrapOrigin?.close(); }); }
      finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
    }
  });
}
