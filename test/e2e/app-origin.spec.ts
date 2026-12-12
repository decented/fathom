import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { appOriginUse, createAppOrigin, headersFor, parseHeaders } from './fixtures/app-origin';
import { selfSignedTls } from './fixtures/tls';

// The production build, served with the response headers its `_headers` file asks of the host. `build/` comes from the webServer command in playwright.config.ts.
test.use(appOriginUse);
const tls = selfSignedTls();
const SYNC_WORKER_CSP = (JSON.parse(readFileSync(new URL('../../src/lib/platform/browser/sync-worker-policy.json', import.meta.url), 'utf8')) as { csp: string }).csp;

test('_headers rules: splats, placeholders, combining and removal', () => {
  const rules = parseHeaders('# comment\n/*\n  X-Base: 1\n/app/:name/file.js\n  X-Named: yes\n  X-Base: 2\n/app/a/*\n  ! X-Base\n  X-Splat: s\n');
  assert.deepEqual(headersFor(rules, '/other'), { 'X-Base': '1' });
  assert.deepEqual(headersFor(rules, '/app/a/file.js'), { 'X-Named': 'yes', 'X-Splat': 's' });
  assert.deepEqual(headersFor(rules, '/app/b/file.js'), { 'X-Base': '1, 2', 'X-Named': 'yes' });
});

function get(url: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    request(url, { rejectUnauthorized: false }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject).end();
  });
}

test('routes: shell, SPA fallback, 404 for a missing asset, mounts with their own headers, and the exact worker entry policy', async () => {
  const mount = mkdtempSync(join(tmpdir(), 'fathom-origin-mount-'));
  writeFileSync(join(mount, 'index.html'), '<!doctype html><title>mounted</title>'); writeFileSync(join(mount, 'probe.js'), 'export {};');
  const origin = await createAppOrigin({ tls, mounts: { '/fixture': mount }, headers: '/fixture/probe.js\n  Content-Security-Policy: default-src \'none\'\n' });
  try {
    const hosting = origin.hosting;
    assert.ok(hosting, 'the build has no sync-worker-hosting.json');
    assert.equal(hosting.csp, SYNC_WORKER_CSP);
    const shell = await get(origin.origin + '/'), fallback = await get(origin.origin + '/some/deep/link');
    assert.equal(shell.status, 200); assert.match(shell.headers['content-type'] as string, /^text\/html/); assert.equal(fallback.status, 200); assert.equal(fallback.body, shell.body);
    assert.equal((await get(origin.origin + '/_app/immutable/missing.js')).status, 404);
    const entry = await get(origin.origin + hosting.entry);
    assert.equal(entry.status, 200); assert.equal(entry.headers['content-security-policy'], SYNC_WORKER_CSP);
    assert.equal(entry.headers['cross-origin-resource-policy'], 'same-origin'); assert.equal(entry.headers['x-content-type-options'], 'nosniff');
    assert.match(entry.headers['content-type'] as string, /^text\/javascript/);
    assert.equal((await get(origin.origin + '/fixture/')).body, '<!doctype html><title>mounted</title>');
    const probe = await get(origin.origin + '/fixture/probe.js');
    assert.equal(probe.status, 200); assert.equal(probe.headers['content-security-policy'], "default-src 'none'");
    assert.equal((await get(origin.origin + '/fixture/nothing.js')).status, 404);
    assert.equal((await get(origin.origin + '/fixture/../package.json')).status, 404);
  } finally { await origin.close(); rmSync(mount, { recursive: true, force: true }); }
});

test('two browser contexts share one origin and both pass the Worker deployment checks', async ({ browser }) => {
  const origin = await createAppOrigin({ tls });
  const contexts = await Promise.all([browser.newContext({ ignoreHTTPSErrors: true }), browser.newContext({ ignoreHTTPSErrors: true })]);
  try {
    const hosting = origin.hosting!;
    const pages: Page[] = [];
    for (const context of contexts) {
      const page = await context.newPage();
      pages.push(page);
      const shell = await page.goto(origin.origin + '/');
      assert.equal(shell!.status(), 200);
      // The same request the Worker preflight makes (sync-worker-start.ts).
      const entry = await page.evaluate(async (path) => {
        const response = await fetch(path, { method: 'GET', credentials: 'omit', cache: 'no-cache', redirect: 'error', mode: 'same-origin' });
        return { status: response.status, redirected: response.redirected, url: response.url, type: response.type, mime: response.headers.get('content-type'),
          csp: response.headers.get('content-security-policy'), corp: response.headers.get('cross-origin-resource-policy'), sniff: response.headers.get('x-content-type-options') };
      }, hosting.entry);
      assert.deepEqual(entry, { status: 200, redirected: false, url: origin.origin + hosting.entry, type: 'basic', mime: 'text/javascript; charset=utf-8', csp: SYNC_WORKER_CSP, corp: 'same-origin', sniff: 'nosniff' });
      // An ordinary route is the single-page shell; the app's own assets carry no worker policy.
      const route = await page.evaluate(async () => { const response = await fetch('/some/deep/link'); return { status: response.status, csp: response.headers.get('content-security-policy') }; });
      assert.deepEqual(route, { status: 200, csp: null });
    }
    // The entry is requested by two kinds of caller. The preflight above is one per context. The service worker's install is the other: it precaches every built file,
    // the Worker entry included, so that the Worker starts offline (spec 14 §2). That install races this test, so the count is read only after each worker is active
    // (its install is over): then it is exactly one request per context from each caller, not 2 sometimes and 4 at others.
    for (const page of pages) await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => origin.requests.filter(request => request.path === hosting.entry).length).toBe(4);
    assert.equal(origin.requests.filter(request => request.status >= 400).length, 0, JSON.stringify(origin.requests.filter(request => request.status >= 400)));
  } finally { await Promise.all(contexts.map(context => context.close())); await origin.close(); }
});
