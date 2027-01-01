import type { Page } from '@playwright/test';
import type { TestSignerHandle } from '../fake-signer/browser';
import type { OutboxRow } from '../../src/lib/core/store/store';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { handOver, addChildWithProfile, firstRun, nav, restoreFile, writeEntry } from './helpers';
import { tempDir } from './fixtures/exports';
import { ALIAS_RELAY, BACKEND_MEDIA, BACKEND_RELAY, BAD_MEDIA, BAD_RELAY, LONG_RELAY, STATUS_RELAYS, makeStatusFixture } from './fixtures/sync-status';

interface StatusGlobal { __statusNetwork: { workers: number; sockets: number }; __fathomTestSigner?: TestSignerHandle }
const stopped = 'Uploads are paused on this device until you choose Sync now.';
const neverSynced = 'No server has accepted anything since this profile was opened.';
const refuse = '<img src=x onerror=alert(1)> refused fixture' + 'x'.repeat(260);

async function openSection(page: Page, name: 'storage' | 'sync'): Promise<void> {
  const sidebar = page.getByRole('navigation', { name: 'Main navigation', exact: true }).locator('a[href="/settings"]');
  if (await sidebar.isVisible()) await sidebar.click();
  else {
    await page.getByRole('button', { name: /Choose whose space to show$/ }).click();
    await page.locator('#person-menu').getByRole('link', { name: 'Settings', exact: true }).click();
  }
  await expect(page).toHaveURL(/\/settings$/);
  await page.getByRole('navigation', { name: 'Settings sections', exact: true }).locator(`a[href="/settings/${name}"]`).click();
  await expect(page.getByRole('heading', { level: 1, name: name === 'storage' ? 'Storage' : 'Sync', exact: true })).toBeVisible();
  if (name === 'sync') await expect(page.getByRole('heading', { name: 'Events', exact: true })).toBeVisible();
}
async function axe(page: Page): Promise<void> {
  await expectNoSeriousViolations(page, 'Settings, Storage or Sync');
}
async function watchNetwork(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const target = globalThis as unknown as StatusGlobal; target.__statusNetwork = { workers: 0, sockets: 0 };
    globalThis.Worker = new Proxy(globalThis.Worker, { construct(ctor, args, newTarget) { target.__statusNetwork.workers++; return Reflect.construct(ctor, args, newTarget); } });
    globalThis.WebSocket = new Proxy(globalThis.WebSocket, { construct(ctor, args, newTarget) { target.__statusNetwork.sockets++; return Reflect.construct(ctor, args, newTarget); } });
  });
}
async function signatureCount(page: Page): Promise<number> {
  return page.evaluate(() => (globalThis as unknown as StatusGlobal).__fathomTestSigner?.fake.count('sign_event') ?? 0);
}
async function seedReceipts(page: Page): Promise<void> {
  await page.evaluate(async ({ relays, note }) => {
    const name = (await indexedDB.databases()).find((value) => /^fathom-[0-9a-f]{16}$/.test(value.name ?? ''))?.name;
    if (!name) throw new Error('No disposable profile database');
    const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    try {
      await new Promise<void>((done, fail) => {
        const transaction = db.transaction('outbox', 'readwrite'), store = transaction.objectStore('outbox');
        const request = store.getAll() as IDBRequest<OutboxRow[]>;
        request.onsuccess = () => {
          const rows = request.result.filter((row) => row.type === 'event').sort((a, b) => a.id.localeCompare(b.id));
          if (rows.length < 2) { transaction.abort(); return; }
          const accepted = rows[0]!, refused = rows[1]!;
          accepted.relays = Object.fromEntries(relays.map((endpoint, index) => [endpoint, { state: index < 2 ? 'ok' : 'refused', attempts: 1, nextAt: null, ...(index === 2 ? { note } : {}) }]));
          refused.relays = Object.fromEntries(relays.map((endpoint) => [endpoint, { state: 'refused', attempts: 1, nextAt: null, note }]));
          store.put(accepted); store.put(refused);
        };
        transaction.oncomplete = () => done(); transaction.onabort = () => fail(transaction.error ?? new Error('Need two local queued fixture facts')); transaction.onerror = () => fail(transaction.error);
      });
    } finally { db.close(); }
  }, { relays: STATUS_RELAYS, note: refuse });
}
async function queueBytes(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).find((value) => /^fathom-[0-9a-f]{16}$/.test(value.name ?? ''))?.name;
    if (!name) throw new Error('No disposable profile database');
    const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    try { return await new Promise<string>((done, fail) => { const request = db.transaction('outbox').objectStore('outbox').getAll(); request.onsuccess = () => done(JSON.stringify(request.result)); request.onerror = () => fail(request.error); }); }
    finally { db.close(); }
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`local sync status, ${scheme}`, () => {
    test.use({ colorScheme: scheme });
    test('restored mode2 publishes on its own; once stopped it shows configured targets and honest quorum/refusal metadata without transport or retry mutation', async ({ page }) => {
      await watchNetwork(page);
      const file = await makeStatusFixture(tempDir('sync-status-mode2'), 'mode2'); await restoreFile(page, file);
      // None of its relays answers, so the restore waits, and goes on only after a yes (02 §2).
      await page.getByRole('button', { name: 'Go on without it', exact: true }).click({ timeout: 60_000 });
      await page.getByRole('button', { name: 'Yes, go on without it', exact: true }).click();
      await expect(page.getByText(/until the restore is done|until it is done/)).toHaveCount(0, { timeout: 60_000 });
      await expect(page.getByText('A signature confirms a change. Check uploads in Sync details.', { exact: true })).toBeVisible();
      await openSection(page, 'storage');
      await expect(page.getByText('Public relays and media servers', { exact: true })).toBeVisible();
      for (const endpoint of STATUS_RELAYS) await expect(page.getByText(endpoint, { exact: true })).toBeVisible();
      await expect(page.getByText("Photos and recordings go to your media servers when every address is usable. You agreed to this when you chose the servers. It applies on all your devices.", { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /Apply|Enable sync|Repair|Test server/ })).toHaveCount(0); await axe(page);
      // Spec 05 §6: a mode-2 writer publishes on its own. The panel is read-only status plus Sync now and Stop sending.
      await openSection(page, 'sync'); await expect(page.getByRole('heading', { name: 'Network sync', exact: true })).toBeVisible();
      await expect(page.getByText(stopped, { exact: true })).toHaveCount(0);
      for (const name of ['Send encrypted changes', 'Receive one page', 'Compare changes', 'Prepare saved changes', 'Review repair']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
      // No relay answers, so this device hasn't read what its other devices wrote and its own keys wait (04 §5). Waited for before the press: a pause ahead of the first look leaves that unsaid.
      await expect(page.getByText('Reading what your other devices have sent, then sending this device’s keys.', { exact: true })).toBeVisible({ timeout: 60_000 });
      await page.getByRole('button', { name: 'Pause uploads', exact: true }).click(); await expect(page.getByText(stopped, { exact: true }).first()).toBeVisible();
      await expect(page.getByRole('button', { name: 'Pause uploads', exact: true })).toBeDisabled(); await expect(page.getByRole('button', { name: 'Sync now', exact: true })).toBeEnabled();
      // Stop sending holds only the publish lane; the live lane keeps each relay's own state on the panel.
      await expect(page.getByText(/^(Waiting to connect|Could not be reached; trying again|Connected and receiving changes|Refused this device)$/).first()).toBeVisible();
      const network = await page.evaluate(() => (globalThis as unknown as StatusGlobal).__statusNetwork);
      // While they wait no screen says "up to date" (04 §5).
      await expect(page.getByRole('banner').getByRole('link', { name: 'Working on this device', exact: true })).toBeVisible();
      await expect(page.getByRole('banner').getByRole('link', { name: /^(Up to date on this device|Synced)$/ })).toHaveCount(0);
      await seedReceipts(page);
      const before = await queueBytes(page), signed = await signatureCount(page);
      await axe(page);
      const refresh = page.getByRole('button', { name: 'Refresh status', exact: true }); await refresh.focus(); await page.keyboard.press('Enter');
      const events = page.locator('.queue-lane').filter({ has: page.getByRole('heading', { name: 'Events', exact: true }) });
      await expect(events.getByText('Accepted by enough configured servers: 1', { exact: true })).toBeVisible();
      await expect(events.getByText('Accepted by every configured server: 0', { exact: true })).toBeVisible();
      await expect(events.getByText('Refused by every configured server: 1', { exact: true })).toBeVisible();
      await expect(refresh).toBeFocused(); await expect(page.getByText(neverSynced, { exact: true })).toBeVisible();
      await page.getByText(STATUS_RELAYS[2]!, { exact: true }).locator('..').getByText('Reasons', { exact: true }).click();
      await expect(page.locator('.server-note').first()).toContainText('<img src=x onerror=alert(1)>');
      expect(await page.locator('.server-note img').count()).toBe(0);
      await expect(page.locator('a[href^="wss:"], a[href^="https://media.status"]')).toHaveCount(0);
      expect(await queueBytes(page)).toBe(before); expect(await signatureCount(page)).toBe(signed);
      // Refreshing status starts no transport. The live lane's own re-subscriptions may open sockets meanwhile, so only Workers are counted.
      expect((await page.evaluate(() => (globalThis as unknown as StatusGlobal).__statusNetwork)).workers).toEqual(network.workers);
      await axe(page);
    });
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('phone Storage and Sync wrap long aliases and invalid addresses as text', async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 }); await watchNetwork(page);
      await restoreFile(page, await makeStatusFixture(tempDir('sync-status-invalid'), 'invalid'));
      await openSection(page, 'storage');
      for (const value of [LONG_RELAY, BAD_RELAY, BAD_MEDIA]) await expect(page.getByText(value, { exact: true })).toBeVisible();
      await page.getByText('Also recorded as', { exact: true }).click(); await expect(page.getByText(ALIAS_RELAY, { exact: true })).toBeVisible();
      await expect(page.getByText('This server address cannot be used. It remains in your current settings.', { exact: true })).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await axe(page);
      await page.screenshot({ path: test.info().outputPath('storage-phone-long-addresses.png'), fullPage: true });
      await openSection(page, 'sync');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await axe(page);
      await page.screenshot({ path: test.info().outputPath('sync-phone-long-addresses.png'), fullPage: true });
      expect(await page.evaluate(() => (globalThis as unknown as StatusGlobal).__statusNetwork)).toEqual({ workers: 0, sockets: 0 });
    });
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('restored own-backend addresses stay unsupported and never look like active mode2 connections', async ({ page }) => {
      await watchNetwork(page); await restoreFile(page, await makeStatusFixture(tempDir('sync-status-backend'), 'mode3'));
      const header = page.getByRole('banner');
      await expect(header.getByRole('link', { name: 'Sync unavailable', exact: true })).toBeVisible();
      await expect(header.getByText('Up to date on this device')).toHaveCount(0);
      await expect(page.getByText('You chose your own backend. This version of Fathom cannot connect to it yet.', { exact: true })).toBeVisible();
      for (const section of ['storage', 'sync'] as const) {
        await openSection(page, section); await expect(page.getByText('Own backend', { exact: true })).toBeVisible();
        await expect(page.getByText(BACKEND_RELAY, { exact: true })).toBeVisible(); await expect(page.getByText(BACKEND_MEDIA, { exact: true })).toBeVisible();
        await expect(page.getByText('You chose your own backend. This version of Fathom cannot connect to it yet.', { exact: true })).toBeVisible();
        await expect(page.getByText('Not available in this version', { exact: true })).toHaveCount(2); await axe(page);
        if (section === 'sync') await expect(page.getByRole('button', { name: 'Sync now', exact: true })).toBeDisabled();
      }
      expect(await page.evaluate(() => (globalThis as unknown as StatusGlobal).__statusNetwork)).toEqual({ workers: 0, sockets: 0 });
    });
  });
}

test('mode1 keeps export advice and recent batch timing while child profiles keep their restricted Settings', async ({ page }) => {
  await watchNetwork(page); await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await writeEntry(page, { title: 'Recent local work', text: 'Unconfirmed work after a recent valid batch.' });
  await openSection(page, 'storage'); await expect(page.getByText('This device only', { exact: true })).toBeVisible();
  await expect(page.getByText('Turn on sync to use Fathom on more than one device. Make an export from Backup as well: if you lose your only device, sync alone doesn’t bring back what you wrote.', { exact: true })).toBeVisible();
  await openSection(page, 'sync');
  await expect(page.getByRole('button', { name: 'Sync now', exact: true })).toHaveCount(0);
  await expect(page.getByText(/^The next batch is due /)).toBeVisible(); await expect(page.getByText('A batch is due now.', { exact: true })).toHaveCount(0);
  await handOver(page); await page.getByRole('button', { name: /^Sam/ }).click();
  await nav(page, '/settings'); await expect(page.getByRole('navigation', { name: 'Settings sections', exact: true }).locator('a[href="/settings/storage"], a[href="/settings/sync"]')).toHaveCount(0);
  await page.goto('/settings/sync');
  await expect(page.getByRole('heading', { level: 1, name: 'Who is using Fathom?', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sam', exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Saved sync queue', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as unknown as StatusGlobal).__statusNetwork)).toEqual({ workers: 0, sockets: 0 });
});

test('a solo profile with one device opens This device from the header', async ({ page }) => {
  await firstRun(page, { name: 'Robin' });
  const header = page.getByRole('banner');
  await expect(header.getByText("Robin's Fathom", { exact: true })).toBeVisible();
  const local = header.getByRole('link', { name: 'On this device', exact: true });
  await expect(local).toHaveAttribute('href', '/settings/this-device');
  await local.click();
  await expect(page.getByRole('heading', { name: 'This device', exact: true })).toBeVisible();
});
