import { test, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { build } from 'vite';
import type { IdbReadLifetimeFixture } from './fixtures/idb-read-lifetime';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
interface BrowserGlobal { idbReadLifetime?: IdbReadLifetimeFixture }
let directory = '', assets = '';
test.beforeAll(async () => {
  const temporary = process.env.FATHOM_IDB_READ_LIFETIME_TMPDIR ?? tmpdir(); await mkdir(temporary, { recursive: true });
  directory = await mkdtemp(resolve(temporary, 'fathom-idb-read-lifetime-')); assets = resolve(directory, 'assets');
  await build({ root: ROOT, configFile: false, publicDir: false, cacheDir: resolve(directory, 'cache'), logLevel: 'silent',
    build: { outDir: assets, lib: { entry: resolve(ROOT, 'test/e2e/fixtures/idb-read-lifetime.ts'), formats: ['es'], fileName: () => 'idb-read-lifetime.js' } },
  });
});
test.afterAll(async () => { if (directory && process.env.FATHOM_IDB_READ_LIFETIME_KEEP_TMP !== '1') await rm(directory, { recursive: true, force: true }); });
for (const kind of ['metadata', 'inventory'] as const) for (const finish of ['complete', 'abort'] as const) {
  test(`native ${kind} read owns its transaction after data success until ${finish}`, async ({ page }) => {
    const unexpected: string[] = [], errors: string[] = [], snapshots: unknown[] = [];
    const server = createServer((request, response) => { void (async () => {
      const path = new URL(request.url ?? '/', 'http://fixture.invalid').pathname;
      if (path === '/') { response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'" }).end('<!doctype html><title>Native read retirement</title>'); return; }
      const file = resolve(assets, '.' + path);
      if (!file.startsWith(assets + '/') || extname(file) !== '.js') { unexpected.push(path); response.writeHead(404).end(); return; }
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(await readFile(file));
    })().catch(() => { response.writeHead(404).end(); }); });
    await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
    const report = () => page.evaluate(() => (globalThis as unknown as BrowserGlobal).idbReadLifetime!.report());
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await page.evaluate(async kind => {
        const path = '/idb-read-lifetime.js'; const module = await import(/* @vite-ignore */ path) as { createIdbReadLifetimeFixture(): Promise<IdbReadLifetimeFixture> };
        const fixture = await module.createIdbReadLifetimeFixture(); (globalThis as unknown as BrowserGlobal).idbReadLifetime = fixture; fixture.start(kind);
      }, kind);
      await expect.poll(async () => (await report()).requestSucceeded).toBe(true);
      const held = await report(); snapshots.push({ phase: 'data-succeeded-transaction-held', held });
      assert.equal(held.mode, 'readonly'); assert.ok(held.keepAliveRequests > 0);
      assert.equal(held.operationSettled, false); assert.equal(held.transactionComplete, false); assert.equal(held.transactionAborted, false);
      await page.evaluate(finish => (globalThis as unknown as BrowserGlobal).idbReadLifetime!.release(finish), finish);
      const after = await report(); snapshots.push({ phase: 'native-terminal', after });
      assert.equal(after.operationSettled, true); assert.equal(after.transactionComplete, finish === 'complete'); assert.equal(after.transactionAborted, finish === 'abort');
      if (finish === 'complete') assert.deepEqual(after.outcome, { kind: 'fulfilled', value: kind === 'metadata' ? 'native-retained-value' : { events: [], parked: [], outbox: [], blobHashes: ['ab'.repeat(32)] } });
      else assert.equal((after.outcome as { kind: string }).kind, 'rejected');
      assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    } finally {
      if (process.env.FATHOM_IDB_READ_LIFETIME_EVIDENCE) await writeFile(process.env.FATHOM_IDB_READ_LIFETIME_EVIDENCE + `.${kind}.${finish}.json`, JSON.stringify({ snapshots, scope: 'Synthetic Store-only fixture; actual native IDB read-only requests/transaction; no Core, Runtime, keys, Worker, account or network publication' }, null, 2) + '\n');
      try { await page.evaluate(async () => { await (globalThis as unknown as BrowserGlobal).idbReadLifetime?.close(); }); }
      finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
    }
  });
}
