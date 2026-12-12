import { readFileSync } from 'node:fs';
import { expect, test } from './base';
import { firstRun, nav, writeEntry } from './helpers';

// Plan Task 21 flows: two tabs on one profile (spec 05 §4: one writer, the second tab is read-only, then takes over) and an offline reload (spec 14 §2: the shell opens).

test('two tabs: the second is read-only, then takes over when the first closes', async ({ context, page }) => {
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'From the first tab', text: 'Written by the writer.' });

  const second = await context.newPage();
  await second.goto('/');
  const notice = second.getByText('Fathom is open in another tab, so this one is read-only.');
  await expect(notice).toBeVisible();
  // Read-only means reading works and writing is not offered.
  await nav(second, '/log');
  await expect(second.getByRole('link', { name: /From the first tab/ })).toBeVisible();
  await expect(second.locator('a[href="/log/new"]')).toHaveCount(0);

  // The writer goes away without a word (a closed tab); the second tab asks again on its 5-second retry and becomes the writer.
  await page.close();
  await expect(notice).toBeHidden({ timeout: 30_000 });
  await expect(second.locator('a[href="/log/new"]').first()).toBeVisible();
  await writeEntry(second, { title: 'From the second tab', text: 'Written by the new writer.' });
});

test('offline reload opens the shell from the service worker', async ({ context, page }) => {
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Kept offline', text: 'On this device.' });
  // The service worker precaches the build on install (src/service-worker.ts); wait for it to control the page.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  // A worker that installs during the first visit controls the next load, not this one: reload once, online, so the page is controlled.
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

  await nav(page, '/');
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 30_000 });
  // A device with only this one profile and no sync shows "On this device" in the frame, not a sync state, so there is no "Offline" label to wait for.
  await expect(page.getByRole('link', { name: 'On this device', exact: true })).toBeVisible();
  // The data is on the device, so the Log still opens and writing still works offline.
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Kept offline/ })).toBeVisible();
  await writeEntry(page, { title: 'Written offline', text: 'No network.' });
  await context.setOffline(false);
});

test('the first visit to About while offline shows this build’s third-party notices', async ({ context, page }) => {
  await firstRun(page, { name: 'Alex' });
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await context.setOffline(true);
  await page.goto('/settings/about/notices');
  const notices = page.locator('main pre');
  await expect(notices).toBeVisible();
  expect(await notices.textContent()).toBe(readFileSync('build/third-party-notices.txt', 'utf8'));
  const closure = await page.evaluate(async () => {
    const response = await fetch('/third-party-notices.json', { cache: 'no-cache' });
    return response.text();
  });
  expect(closure).toBe(readFileSync('build/third-party-notices.json', 'utf8'));
});
