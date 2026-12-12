import { mkdirSync } from 'node:fs';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { exportToFile, nav, writeEntry } from './helpers';

// Spec 05 §5–6 on relays with real-world limits (M4 task 12a): two browsers of one family on three fixture relays.
//   - `small` reads websocket messages up to 64 KiB and closes the connection with no OK on a bigger one, as nos.lol does (strfry's payload limit);
//   - `large` and `capped` take any size but have no NIP-77 (NEG-OPEN refused, as on Primal) and serve at most 12 events a REQ, whatever `limit` asks.
// The two devices come to be as in sync-live.spec.ts: a Node-made file restored on A (which lists B), then A's export restored on B.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
const SLOW = { timeout: 90_000 };
const SMALL = 64 * 1024, CAP = 12;

let origin: AppOriginFixture;
let small: RelayFixture, large: RelayFixture, capped: RelayFixture;
let contexts: BrowserContext[] = [];
let a: Page, b: Page, bContext: BrowserContext;
const problems: string[] = [];

async function openDevice(browser: Browser, name: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`${name} console: ${message.text()}`); });
  return { context, page };
}
async function openRestore(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
}
async function deviceKey(page: Page): Promise<string> {
  const keys = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open('fathom-device'); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    try {
      return await new Promise<string[]>((done, fail) => {
        const request = db.transaction('profiles').objectStore('profiles').getAll();
        request.onsuccess = () => done((request.result as { device: string }[]).map((row) => row.device)); request.onerror = () => fail(request.error);
      });
    } finally { db.close(); }
  });
  expect(keys).toHaveLength(1);
  return keys[0]!;
}
async function restoreWith(page: Page, file: string): Promise<void> {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(file);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
}
async function openSync(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/sync"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sync', exact: true })).toBeVisible();
}
const entryLink = (page: Page, title: string) => page.getByRole('link', { name: new RegExp(title) });
const bigOn = (relay: RelayFixture): boolean => relay.events().some((event) => event.kind === 4460 && JSON.stringify(event).length > SMALL);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(360_000);
  origin = await createAppOrigin({ tls });
  small = await createRelay({ tls, maxMessageBytes: SMALL });
  large = await createRelay({ tls, negentropy: false, maxLimit: CAP });
  capped = await createRelay({ tls, negentropy: false, maxLimit: CAP });
  const deviceA = await openDevice(browser, 'A'), deviceB = await openDevice(browser, 'B');
  a = deviceA.page; b = deviceB.page; bContext = deviceB.context;
  await openRestore(a); await openRestore(b);
  const dir = tempDir('relay-limits');
  mkdirSync(dir, { recursive: true });
  const { path: seed } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: [small.endpoint, large.endpoint, capped.endpoint], otherDevice: await deviceKey(b), facts: 2 });
  await restoreWith(a, seed);
  await a.getByRole('dialog').getByRole('button', { name: 'List the device' }).click({ timeout: 60_000 });
  await expect(a.getByRole('dialog')).toHaveCount(0);
  const fromA = await exportToFile(a, dir);
  await restoreWith(b, fromA);
  await nav(b, '/log');
  await expect(entryLink(b, 'Seed entry 2')).toBeVisible(SLOW);
  // The small relay has taken A's small events, so it is known to take events of their size.
  await expect.poll(() => small.events().filter((event) => event.kind === 4460).length, SLOW).toBeGreaterThan(0);
});
test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  for (const relay of [small, large, capped]) await relay?.close().catch(() => {});
  await origin?.close();
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) console.log(`${info.title}: page problems so far\n${problems.join('\n') || '(none)'}`);
});

test('a large entry goes to the relays that take it; the small relay that closed on it is shown as too small and is not sent it again', async () => {
  test.setTimeout(240_000);
  await writeEntry(a, { title: 'A long entry', text: 'Long. '.repeat(16_000) });
  await expect.poll(() => bigOn(large) && bigOn(capped), SLOW).toBe(true);
  await expect.poll(() => small.oversized.length, SLOW).toBeGreaterThan(0);
  expect(bigOn(small)).toBe(false);
  // B gets it through the two relays that took it.
  await nav(b, '/log');
  await expect(entryLink(b, 'A long entry')).toBeVisible(SLOW);
  // A's Sync panel names the small relay as too small for it; quorum was reached, so it is not "too large for your relays".
  await expect(async () => {
    await openSync(a);
    const target = a.locator('ul.targets > li').filter({ has: a.locator('code.server-address', { hasText: small.endpoint }) });
    await expect(target).toContainText('Too large for this relay: 1', { timeout: 2_000 });
  }).toPass({ timeout: 90_000 });
  await expect(a.getByText(/Too large for your relays/)).toHaveCount(0);
  // The first close is confirmed by the second (two sends); reconnects do not hurry the row in between, and a refusal for size stands: no loop of 100 KB sends.
  const sends = small.oversized.length;
  await a.waitForTimeout(20_000);
  expect(sends).toBeLessThanOrEqual(2);
  expect(small.oversized.length).toBe(sends);
});

test('a device offline for more than a page of entries catches up fully from relays without NIP-77, a page at a time', async () => {
  test.setTimeout(300_000);
  await nav(b, '/log');
  await bContext.setOffline(true);
  await b.waitForTimeout(1_500);
  const facts = (relay: RelayFixture): number => relay.events().filter((event) => event.kind === 4460).length;
  const before = [facts(large), facts(capped)];
  const titles = Array.from({ length: 20 }, (_, i) => `Paged entry ${String(i + 1).padStart(2, '0')}`);
  for (const title of titles) await writeEntry(a, { title, text: `Written while B was away (${title}).` });
  await expect.poll(() => facts(large) >= before[0]! + titles.length && facts(capped) >= before[1]! + titles.length, SLOW).toBe(true);
  // Only the relays without NIP-77 are there when B comes back; a live REQ alone brings at most 12.
  await small.goOffline('closed');
  try {
    const readsBefore = [large, capped].map((relay) => relay.connections.length);
    await bContext.setOffline(false);
    for (const title of [titles[0]!, titles[5]!, titles.at(-1)!]) await expect(entryLink(b, title)).toBeVisible(SLOW);
    for (const title of titles) await expect(entryLink(b, title)).toBeVisible(SLOW);
    // It paged: REQs with `until` after a NEG-OPEN the relay refused, on the relays without NIP-77 (read in turn, so poll for both).
    const paged = (relay: RelayFixture, from: number): boolean => relay.connections.slice(from).flatMap((connection) => connection.reads)
      .some((read) => read.kind === 'REQ' && read.filters.some((filter) => filter.kinds?.includes(4460) && filter.until !== undefined));
    await expect.poll(() => paged(large, readsBefore[0]!) && paged(capped, readsBefore[1]!), SLOW).toBe(true);
    // B's Sync panel makes no "caught up with every server" claim while relays are read page by page, and shows when each was last checked.
    await expect(async () => {
      await openSync(b);
      await expect(b.getByText(/does not say it is caught up with every server/)).toBeVisible({ timeout: 2_000 });
      const target = b.locator('ul.targets > li').filter({ has: b.locator('code.server-address', { hasText: large.endpoint }) });
      await expect(target).toContainText('Read page by page', { timeout: 2_000 });
      await expect(target).toContainText('Last checked:', { timeout: 2_000 });
    }).toPass({ timeout: 90_000 });
    await expect(b.getByText(/Last caught up with every server/)).toHaveCount(0);
  } finally { await small.goOnline(); }
});
