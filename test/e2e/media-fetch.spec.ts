import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { createBlossomServer, type BlossomFixture } from './fixtures/blossom-server';
import { tempDir } from './fixtures/exports';
import { makeMediaFamilyFixture } from './fixtures/media-family';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';
import { nav, pressRestoreIt, restoreOver } from './helpers';

// Spec 05 §6 (M4 task 8): a device in mode 2 whose entry names a photo it does not hold shows "on another device", fetches the photo from the family's media server by itself
// and then shows it. The profile is seeded by restoring a file made in Node whose entry names a photo that is not in it; the photo's ciphertext is put on the Blossom fixture later.
// The two-device photo flow (a photo written on A shows on B) belongs to the task 7 end-to-end.
test.use(appOriginUse);

const tls = selfSignedTls();
let origin: AppOriginFixture, blossom: BlossomFixture, relays: RelayFixture[] = [], context: BrowserContext, page: Page;
const problems: string[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  origin = await createAppOrigin({ tls });
  blossom = await createBlossomServer({ tls });
  relays = [await createRelay({ tls }), await createRelay({ tls })];
  context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
});
test.afterAll(async () => {
  await context?.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await blossom?.close();
  await origin?.close();
});

test('an entry whose photo is on the media server shows "on another device", then the photo once it is fetched', async () => {
  test.setTimeout(240_000);
  const seed = await makeMediaFamilyFixture(tempDir('media-fetch'), 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), media: [blossom.origin] });
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed.path);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(page);

  // The server does not have the photo yet: the device asks, is told no, and the entry says where the photo is.
  await nav(page, '/log');
  await page.getByRole('link', { name: new RegExp(seed.title) }).click();
  await expect(page.getByText(/on another device/i).first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => blossom.requests.some((request) => request === `GET /${seed.sha256}`), { timeout: 60_000 }).toBe(true);
  expect(blossom.requests.filter((request) => request.startsWith('PUT'))).toEqual([]);
  await expect(page.getByAltText('Attached photo')).toHaveCount(0);

  // The photo reaches the server (another device uploaded it); the network comes back and the entry shows it, with no reload.
  blossom.inject(seed.ciphertext, 'a'.repeat(64));
  await context.setOffline(true);
  await context.setOffline(false);
  const photo = page.getByAltText('Attached photo');
  await expect(photo).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(/on another device/i)).toHaveCount(0);
  expect(await photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  expect(problems.filter((problem) => !/ERR_|net::|Failed to load resource|WebSocket/.test(problem))).toEqual([]);
});
