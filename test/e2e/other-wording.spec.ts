import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { expectNoSeriousViolationsInBothSchemes } from './axe';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay } from './fixtures/relay';
import { makeChildFamilyFixture } from './fixtures/sync-family';
import { addDeviceByCamera, createHarness } from './fixtures/two-device';
import { nav, writeEntry, pressRestoreIt, restoreOver } from './helpers';

// Spec 06 §3 "Other wording on screen" and "Still shared", by keyboard and on a narrow phone. A guardian's two browsers: the second shares a project and corrects an entry while it is offline; the first,
// which hasn't seen that, shares the project and takes it back. Once the second is back, the first finds what is still shared, ends it, and reads the second's words in the entry's other wording.

test.use({ ...appOriginUse, actionTimeout: 60_000 });

const harness = createHarness();
const { tls } = harness;

test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const LINE = "There's other wording of this that isn't shown. See it";
const STILL = /things? you took back (is|are) still shared\. See (it|them)$/;

async function setShared(page: Page, shared: boolean): Promise<void> {
  await nav(page, '/plan');
  await page.getByRole('link', { name: /Garden/ }).first().click();
  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await page.locator('#pf-share').setChecked(shared);
  await page.getByRole('button', { name: 'Save project', exact: true }).click();
  if (shared) await page.getByRole('dialog', { name: /^Share Garden with / }).getByRole('button', { name: 'Share', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
}

/** Nothing reaches past the side of the screen. */
const fits = async (page: Page): Promise<void> => {
  expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('dialog[open]')].every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
};

test('what is still shared and an entry\'s other wording: by keyboard, with the focus given back, at 320 px', async ({ browser }) => {
  test.setTimeout(480_000);
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  const dir = tempDir('other-wording');
  mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeChildFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint) });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(a); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  // Loading the page again before the restore has ended and sent its facts would start the set-up too early.
  await restoreOver(a);
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
  const { b, bContext } = await addDeviceByCamera(harness, browser, a, relays, 'wording');

  await nav(a, '/plan');
  await a.getByRole('link', { name: 'New project', exact: true }).click();
  await a.locator('#pf-title').fill('Garden');
  await a.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
  const id = await writeEntry(a, { title: 'Digging', text: 'First words.' });
  await a.locator('article a[href*="/edit"]').click();
  await a.getByRole('button', { name: 'Done', exact: true }).click();
  await a.getByRole('group', { name: 'Projects' }).getByRole('button', { name: 'Garden', exact: true }).click();
  await a.locator('.actions button.primary').click();
  await expect(a).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await nav(b, '/log');
  await expect(b.getByRole('link', { name: /Digging/ })).toBeVisible({ timeout: 120_000 });
  // The entry comes before the later save that puts it in Garden. A share made here without that save would leave the entry out.
  await b.getByRole('link', { name: /Digging/ }).click();
  await expect(b.locator('article').getByText('Garden', { exact: true })).toBeVisible({ timeout: 120_000 });
  await nav(b, '/log');

  // The service worker answers from the next load on: load the page once more, online, so that every screen opens offline.
  await b.evaluate(async () => { await navigator.serviceWorker.ready; });
  await b.reload();
  await expect.poll(() => b.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect(b.getByRole('link', { name: /Digging/ })).toBeVisible({ timeout: 60_000 });
  await bContext.setOffline(true);
  await setShared(b, true);
  await nav(b, '/log');
  await b.getByRole('link', { name: /Digging/ }).click();
  await b.locator('article a[href*="/edit"]').click();
  await b.locator('#entry-text').fill('Words from the second device.');
  await b.getByRole('button', { name: 'Done', exact: true }).click();
  await b.locator('.actions button.primary').click();
  await expect(b).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  // The first device writes more, so that its share is the later one.
  for (let n = 1; n <= 5; n++) await writeEntry(a, { title: `Other ${n}`, text: 'Something else.' });
  await setShared(a, true);
  await setShared(a, false);
  await bContext.setOffline(false);

  await a.setViewportSize({ width: 320, height: 568 });
  await nav(a, '/plan');
  const still = a.getByRole('button', { name: STILL });
  await expect(still).toBeVisible({ timeout: 180_000 });
  await fits(a);
  await still.focus();
  await a.keyboard.press('Enter');
  const view = a.getByRole('dialog', { name: 'Still shared' });
  await expect(view.getByRole('heading', { name: 'Still shared' })).toBeFocused();
  await expect(view.getByRole('link', { name: 'Digging' })).toBeVisible();
  await fits(a);
  await expectNoSeriousViolationsInBothSchemes(a, 'what is still shared');
  await a.keyboard.press('Escape');
  await expect(view).toHaveCount(0);
  await expect(still).toBeFocused();
  await a.keyboard.press('Enter');
  const stop = view.getByRole('button', { name: /^Stop sharing (it|them all)$/ });
  await stop.focus();
  await a.keyboard.press('Enter');
  await expect(view.getByText('Sharing is ending. That takes about a week once this device is online. Devices that already had it may keep their copy, and one added before then may still get one.')).toBeFocused();
  await a.keyboard.press('Escape');
  // The line has gone, so the focus goes to the page's heading.
  await expect(still).toHaveCount(0);
  await expect(a.getByRole('heading', { level: 1 })).toBeFocused();

  await a.goto(`/log/${id}`);
  const line = a.getByRole('button', { name: LINE });
  await line.focus();
  await a.keyboard.press('Enter');
  const wording = a.getByRole('dialog', { name: 'Other wording' });
  await expect(wording.getByRole('heading', { name: 'Other wording' })).toBeFocused();
  await expect(wording.getByText('Words from the second device.')).toBeVisible();
  await fits(a);
  await expectNoSeriousViolationsInBothSchemes(a, 'other wording');
  await wording.getByRole('button', { name: 'Close', exact: true }).focus();
  await a.keyboard.press('Enter');
  await expect(line).toBeFocused();
  expect(harness.unexpectedProblems()).toEqual([]);
});
