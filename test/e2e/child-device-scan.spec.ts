import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { qrPicture, setupCodeText } from './fixtures/setup-code-pictures';
import { cameraShowing, createHarness } from './fixtures/two-device';

// Spec 02 §3 and 01 §7: a child's own device scans the guardian's code. The same scan screen as the adult's: how to hold the code, the camera stopping by itself, the person's own exit, and a QR that is not
// the guardian's code. The fake camera shows no code unless a test feeds it a picture.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const HOLD = 'Hold the other device’s code in front of the camera, about 20 cm away and flat on. Move it slowly until it’s read.';
const PROBLEM = 'The code couldn’t be read. Allow the camera if this device asks, then scan the code again.';
const STOPPED = 'The camera stopped, for example because Fathom went into the background or another app took the camera. Nothing is lost. Press Back, then start this step again.';
const UNUSABLE = 'That isn’t a set-up code this step can use. Keep looking for the code on the other device.';
const playing = (page: Page): Promise<boolean> => page.evaluate(() => { const v = document.querySelector('video'); return !!v && !v.paused && v.readyState >= 2; });

async function scanning(browser: Browser, before?: (context: BrowserContext) => Promise<unknown>): Promise<Page> {
  const { context, page } = await harness.openDevice(browser, 'B');
  await before?.(context);
  await page.goto('/setup');
  await page.getByRole('link', { name: 'Set this up as a child\'s device', exact: true }).click();
  await page.getByRole('button', { name: 'Scan the guardian’s code', exact: true }).click();
  await expect.poll(() => playing(page), { timeout: 30_000 }).toBe(true);
  return page;
}
const setHidden = (page: Page, hidden: boolean): Promise<void> => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

test('the child\'s scan has a square phone preview and says how to hold the code', async ({ browser }) => {
  const page = await scanning(browser);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(page.getByText(HOLD, { exact: true })).toBeVisible();
  const preview = await page.locator('video').evaluate((video) => {
    const { width, height, left, right } = video.getBoundingClientRect();
    return { width, height, left, right, objectFit: getComputedStyle(video).objectFit };
  });
  expect(preview.width).toBeGreaterThan(0);
  expect(preview.height).toBeCloseTo(preview.width, 1);
  expect(preview.left).toBeGreaterThanOrEqual(0);
  expect(preview.right).toBeLessThanOrEqual(320);
  expect(preview.objectFit).toBe('cover');
  await expect(page.getByText('Loading', { exact: true })).toHaveCount(0);
  await expect(page.getByText(PROBLEM)).toHaveCount(0);
});

test('a camera that stops by itself says so on the child\'s scan, not that the code couldn’t be read', async ({ browser }) => {
  const page = await scanning(browser);
  await setHidden(page, true);
  await expect(page.getByText(STOPPED, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(PROBLEM)).toHaveCount(0);
  await expect(page.getByText(HOLD, { exact: true })).toHaveCount(0);
  await setHidden(page, false);
  // The step can be started again from the same screen.
  await expect(page.getByRole('button', { name: 'Scan the guardian’s code', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
});

test('pressing the frame\'s Back during the child\'s scan leaves without ever saying that the code couldn’t be read', async ({ browser }) => {
  const page = await scanning(browser, (context) => context.addInitScript((needle: string) => {
    (window as unknown as { __drew: boolean }).__drew = false;
    new MutationObserver(() => { if (document.body?.textContent?.includes(needle)) (window as unknown as { __drew: boolean }).__drew = true; })
      .observe(document, { subtree: true, childList: true, characterData: true });
  }, PROBLEM));
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => (window as unknown as { __drew: boolean }).__drew)).toBe(false);
  expect(harness.unexpectedProblems()).toEqual([]);
});

const now = Math.floor(Date.now() / 1000);
for (const [name, text] of [['a stranger’s QR', 'https://example.test/not-a-fathom-code'], ['an adult device\'s set-up code', setupCodeText('fathom-adult-device-setup', now)]] as const) {
  test(`${name} on the child's scan is said once, plainly, and the scan carries on`, async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await scanning(browser, async (context) => cameraShowing(context, await qrPicture(text)));
    const notice = page.getByText(UNUSABLE, { exact: true });
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('status').filter({ hasText: UNUSABLE })).toHaveCount(1);
    await expect(page.getByText(PROBLEM)).toHaveCount(0);
    await expect(page.getByText(HOLD, { exact: true })).toBeVisible();
    expect(await playing(page)).toBe(true);
    await expect(notice).toHaveCount(0, { timeout: 20_000 });
    await page.waitForTimeout(12_000);
    await expect(notice).toHaveCount(0);
    expect(await playing(page)).toBe(true);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
    expect(harness.unexpectedProblems()).toEqual([]);
  });
}
