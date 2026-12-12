import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './base';
import { firstRun, nav } from './helpers';

// Platform flows (M2 final review B1, F1, F2; spec 14 §2, §7, 01 §4, 05 §4): an origin that served the previous Fathom app hands over to this one, the app says so when its
// database cannot be opened or a newer tab upgrades it, and the week-start device setting.

/** The previous Fathom app's worker, as far as it matters: it registered at /sw.js, answered every page from its own cache and took control of open pages. */
const OLD_WORKER = `
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open('workbox-precache-v2-old').then((c) => c.put('/', new Response('<!doctype html><title>old</title><h1>The old Fathom</h1>', { headers: { 'content-type': 'text/html' } })))); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => { if (e.request.mode === 'navigate') e.respondWith(caches.match('/')); });
`;

/**
 * A front for the preview server on a port of its own (so a fresh origin): /sw.js is the old app's worker until `handOver`, and the real file after. After `newVersion`,
 * /service-worker.js is served as a new version of itself (its cache name changed), which is what a deploy does.
 */
async function originWithOldApp(upstream: string, oldApp = true): Promise<{ origin: string; handOver(): void; newVersion(): void; close(): Promise<void> }> {
  let old = oldApp;
  let renamed = false;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (old && req.url === '/sw.js') {
        res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }).end(OLD_WORKER);
        return;
      }
      if (renamed && req.url === '/service-worker.js') {
        const source = await (await fetch(new URL('/service-worker.js', upstream))).text();
        // The version is the build id (scripts/build-identity.mjs): 20 hex characters for a clean tree, the build time (13 digits) otherwise.
        const versioned = /`(?:[0-9a-f]{20}|\d{13})`/;
        if (!versioned.test(source)) throw new Error('service-worker.js carries no recognisable version to rename');
        res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }).end(`${source.replace(versioned, '`v2test`')}\n// v2test`);
        return;
      }
      const r = await fetch(new URL(req.url ?? '/', upstream), { headers: { accept: String(req.headers.accept ?? '*/*') } });
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) headers[k] = v;
      });
      res.writeHead(r.status, headers).end(Buffer.from(await r.arrayBuffer()));
    })().catch(() => res.writeHead(502).end());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://localhost:${port}`, handOver: () => void (old = false), newVersion: () => void (renamed = true), close: () => { server.closeAllConnections(); return new Promise((resolve) => server.close(() => resolve())); } };
}

test('an origin that served the previous app hands over to this one (static/sw.js)', async ({ page, baseURL }) => {
  const front = await originWithOldApp(baseURL!);
  try {
    // The old app is installed: its worker controls the origin and answers `/` with the old page.
    await page.goto(`${front.origin}/manifest.webmanifest`);
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
    });
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await page.goto(`${front.origin}/`);
    await expect(page.getByRole('heading', { name: 'The old Fathom' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'The old Fathom' })).toBeVisible();

    // The new deploy: /sw.js is now the kill-switch. The browser re-fetches it when the registration updates (on a visit, at most a day apart).
    front.handOver();
    await page.evaluate(() => void navigator.serviceWorker.getRegistration().then((r) => r?.update())).catch(() => undefined);

    // The old worker is replaced, unregisters itself and reloads the page from the network: the new app opens, and registers its own worker.
    await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'The old Fathom' })).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => (r.active ?? r.waiting ?? r.installing)?.scriptURL.replace(location.origin, ''))), { timeout: 30_000 })
      .toEqual(['/service-worker.js']);
    expect(await page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('workbox')))).toEqual([]);
  } finally {
    await front.close();
  }
});

test('storage that will not open is said plainly, with what to try (F2)', async ({ page }) => {
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (this: IDBFactory, name: string, version?: number) {
      if (name === 'fathom-device') throw new DOMException('storage is blocked', 'SecurityError');
      return open.call(this, name, version as number);
    };
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Fathom could not start' })).toBeVisible();
  await expect(page.getByText('The browser would not let Fathom use its storage on this device.')).toBeVisible();
  await expect(page.getByText('Nothing has been lost.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'What to try' })).toBeVisible();
  await expect(page.getByText(/private or incognito window/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect(page.getByText('Loading', { exact: true })).toHaveCount(0);
});

test('a database another tab will not let go of is said, not left on Loading (F2)', async ({ page }) => {
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    // An open that never settles, as when an old tab holds the database at an older version and never closes it.
    IDBFactory.prototype.open = function (this: IDBFactory, name: string, version?: number) {
      if (name === 'fathom-device') return {} as IDBOpenDBRequest;
      return open.call(this, name, version as number);
    };
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Fathom could not start' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Fathom is waiting for another tab or window to let go of its storage.')).toBeVisible();
  await expect(page.getByText(/Close other Fathom tabs and windows/)).toBeVisible();
});

test('a newer tab upgrading the database: this tab keeps the draft, closes its connections, and Reload activates the waiting version (F1)', async ({ browser, baseURL }) => {
  const front = await originWithOldApp(baseURL!, false);
  const context = await browser.newContext({ baseURL: front.origin, viewport: { width: 1100, height: 900 } });
  const page = await context.newPage();
  try {
    await firstRun(page, { name: 'Mum' });
    // A new version is deployed: its worker installs and waits, because this tab is controlled by the first one.
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    front.newVersion();
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r?.update()));
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting !== null)).toBe(true);
    expect(await page.evaluate(async () => (await caches.keys()).length)).toBe(2); // the running version's shell and the waiting one's

    await nav(page, '/log');
    await page.locator('a[href="/log/new"]').first().click();
    await page.locator('#entry-text').fill('Words not yet saved.');
    // Another tab (here, a plain connection) upgrades the device database. Its open can only finish once this page has closed its own connections.
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('fathom-device', 99);
          request.onsuccess = () => {
            request.result.close();
            resolve();
          };
          request.onerror = () => reject(request.error);
        }),
    );
    await expect(page.getByRole('heading', { level: 1, name: 'Fathom was updated in another tab' })).toBeVisible();
    await expect(page.getByText('Anything you were writing has been kept as a draft.')).toBeVisible();
    // The old profile gives up its writer lease as well as its device connection: background tasks must stop before they can touch closed storage.
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held?.filter((lock) => lock.name?.startsWith('fathom-db-')).length ?? 0)).toBe(0);
    // The draft was written before the connection closed (the 3-second debounce had not fired yet).
    const drafts = await page.evaluate(async () => {
      const names = (await indexedDB.databases()).map((d) => d.name ?? '').filter((n) => n.startsWith('fathom-') && n !== 'fathom-device' && n !== 'fathom-keys');
      let count = 0;
      for (const name of names) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        count += await new Promise<number>((resolve, reject) => {
          const request = db.transaction('drafts', 'readonly').objectStore('drafts').count();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
      }
      return count;
    });
    expect(drafts).toBeGreaterThan(0);

    // Reload asks the waiting worker to take over, then reloads: the page is now served by the new version (only its shell cache is left, and nothing waits). The database
    // here was bumped to a version no build of this app knows, so the new page says so plainly instead of staying on Loading.
    // Reload is pressed exactly once. The page reloads when the waiting worker has taken over, however long that takes on a loaded machine (the screen says "Updating Fathom…"
    // meanwhile; it never reloads into the old version), so the new version is what loads. When the browser drops the takeover it was asked for (the old worker started
    // again while being stopped, which a loaded machine makes likely), the page re-arms it with a navigation in a hidden frame and keeps waiting (M4 F1).
    await page.getByRole('button', { name: 'Reload' }).click();
    await expect(page.getByText('The data on this device was saved by a newer version of Fathom than the one running here.')).toBeVisible({ timeout: 70_000 });
    await expect.poll(() => page.evaluate(async () => (await caches.keys()).join(','))).toBe('fathom-shell-v2test');
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting ?? null)).toBeNull();
  } finally {
    await context.close();
    await front.close();
  }
});

test('the week starts on the day this device says (spec 05 §4, 08 §3)', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/settings');
  await page.locator('a[href="/settings/this-device"]').first().click();
  const select = page.locator('#week-start');
  await expect(select).toHaveValue('1'); // Monday until set
  await select.selectOption({ label: 'Sunday' });
  await expect(page.getByText('Saved.')).toBeVisible();
  await page.reload();
  await expect(page.locator('#week-start')).toHaveValue('0');
});
