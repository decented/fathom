import { mkdirSync } from 'node:fs';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { exportToFile, nav, writeEntry } from './helpers';

// Spec 05 §6, the live lane end to end: two browsers of one family on two fixture relays, mode 2, no button pressed. Device A saves an entry and device B's Log shows it; B comes back from being
// offline and catches up; one relay dies and the other one still carries the entry.
//
// How the two devices come to be (real add-a-device needs a camera and a QR code, and a restore REPLACES the exporting device, spec 02 §2, so "A exports, B restores" alone would cut A):
//   1. A and B each open "I have used Fathom before" and stop at "Restore from a file": the profile (and its device key) exists, nothing is restored.
//   2. A file is made in Node for the fake person in mode 2 with the two relays, and with B's device key already bound (a `device` fact by the exporting device).
//   3. A restores it: the exporting device is replaced by A, B's key stays bound. A lists B in the family record (the confirmation it offers) and exports from Settings → Backup.
//   4. B restores A's export. B is already bound and already listed, so the replacement is skipped and A stays live; the record B holds lists A, so B fetches A's facts.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
const SLOW = { timeout: 60_000 };
const connected = 'Connected and receiving changes';

let origin: AppOriginFixture;
let relays: RelayFixture[] = [];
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

/** "I have used Fathom before", up to the file chooser. The profile row, and with it this device's key, exists from here. */
async function openRestore(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
}
/** The device public key of the one profile this browser holds, from the profile registry. */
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
  // The recovery after a restore (closing batch, replacement, listing) finishes before the profile takes new entries.
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
}
async function listNewDevice(page: Page): Promise<void> {
  const list = page.getByRole('dialog').getByRole('button', { name: 'List the device' });
  await list.click({ timeout: 60_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
async function syncPanelText(page: Page): Promise<string> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/sync"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sync', exact: true })).toBeVisible();
  return page.locator('main').innerText();
}
async function openLog(page: Page): Promise<void> {
  await nav(page, '/log');
}
const entryLink = (page: Page, title: string) => page.getByRole('link', { name: new RegExp(title) });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(360_000);
  origin = await createAppOrigin({ tls });
  relays = [await createRelay({ tls }), await createRelay({ tls })];
  const deviceA = await openDevice(browser, 'A'), deviceB = await openDevice(browser, 'B');
  a = deviceA.page; b = deviceB.page; bContext = deviceB.context;
  await openRestore(a); await openRestore(b);
  const dir = tempDir('sync-live');
  mkdirSync(dir, { recursive: true });
  const { path: seed } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), otherDevice: await deviceKey(b), facts: 2 });
  await restoreWith(a, seed);
  // A is the managing guardian and sees a bound device the record does not list (B, bound by the file): it offers to list it (list-device.ts), which is the person's confirmation.
  await listNewDevice(a);
  const fromA = await exportToFile(a, dir);
  await restoreWith(b, fromA);
  // Both devices are writers on mode 2 with both relays configured.
  for (const page of [a, b]) {
    await nav(page, '/settings');
    await page.locator('a[href="/settings/storage"]').first().click();
    await expect(page.getByText('Public relays and media servers', { exact: true })).toBeVisible();
    for (const relay of relays) await expect(page.locator('code.server-address').filter({ hasText: relay.endpoint })).toBeVisible();
  }
  await openLog(a); await openLog(b);
  await expect(entryLink(b, 'Seed entry 2')).toBeVisible();
});
test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await origin?.close();
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) console.log(`${info.title}: page problems so far\n${problems.join('\n') || '(none)'}`);
});

test('live: an entry saved on A appears on B with no reload and no button', async () => {
  test.setTimeout(150_000);
  await writeEntry(a, { title: 'Live entry from A', text: 'Written on the first device.' });
  await expect(entryLink(b, 'Live entry from A')).toBeVisible(SLOW);
  // The standing subscription is up on a relay, and the Sync panel says so (checked last: leaving the Log is not needed for the entry above).
  await expect(async () => {
    const text = await syncPanelText(b);
    expect(text).toContain(connected);
  }).toPass({ timeout: 30_000 });
  await openLog(b);
  expect(problems.filter((problem) => problem.startsWith('B'))).toEqual([]);
});

test('catch-up: B offline while A saves, then back online, shows the missed entry', async () => {
  test.setTimeout(180_000);
  await bContext.setOffline(true);
  // Give B's offline handling a moment (lanes stop on `offline`, spec 05 §6), then A saves.
  await b.waitForTimeout(1_500);
  await writeEntry(a, { title: 'Missed while offline', text: 'B was not there.' });
  // It is on a relay, and B, offline, does not show it.
  await expect.poll(() => relays.some((relay) => relay.events().some((event) => event.kind === 4460)), SLOW).toBe(true);
  await b.waitForTimeout(3_000);
  await expect(entryLink(b, 'Missed while offline')).toHaveCount(0);
  await bContext.setOffline(false);
  await expect(entryLink(b, 'Missed while offline')).toBeVisible(SLOW);
});

test('one relay down: A saves and B still gets the entry through the other relay', async () => {
  test.setTimeout(180_000);
  await relays[0]!.goOffline('closed');
  try {
    await writeEntry(a, { title: 'While one relay is down', text: 'Only the second relay is up.' });
    await expect(entryLink(b, 'While one relay is down')).toBeVisible(SLOW);
    // B says honestly which relay is gone and which is not.
    await expect(async () => {
      const text = await syncPanelText(b);
      expect(text).toContain(connected);
      expect(text).toMatch(/Could not be reached; trying again|Waiting to connect/);
    }).toPass({ timeout: 60_000 });
    await openLog(b);
  } finally { await relays[0]!.goOnline(); }
});
