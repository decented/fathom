import { expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { setupCodeText, qrPicture } from './fixtures/setup-code-pictures';
import { cameraShowing, createHarness } from './fixtures/two-device';

// Spec 02 §3: the new device's scan screen. While the camera looks for the other device's code the screen says how to hold it, and what it says when nothing is read; Cancel leaves the step as Back does;
// a camera that stops by itself says so. The browser's fake camera shows no setup code, so the scan simply goes on until one of these ends it.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const HOLD = 'Hold the other device’s code in front of the camera, about 20 cm away and flat on. Move it slowly until it’s read.';
const STILL = 'Still nothing? Try a brighter spot.';
const PAUSED = 'Setup has paused. Nothing is lost. Press Back, then start this step again.';
const STOPPED = 'The camera stopped, for example because Fathom went into the background or another app took the camera. Nothing is lost. Press Back, then start this step again.';

async function scanning(browser: import('@playwright/test').Browser, before?: (context: import('@playwright/test').BrowserContext) => Promise<unknown>, waitForPreview = true): Promise<Page> {
  const { context, page } = await harness.openDevice(browser, 'B');
  await before?.(context);
  await page.goto('/setup/device');
  await page.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
  if (waitForPreview) await expect.poll(() => page.evaluate(() => { const v = document.querySelector('video'); return !!v && !v.paused && v.readyState >= 2; }), { timeout: 30_000 }).toBe(true);
  return page;
}
const setHidden = (page: Page, hidden: boolean): Promise<void> => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

test('pressing Cancel on the scan goes back to the start of the step, without saying setup has paused', async ({ browser }) => {
  const page = await scanning(browser);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(PAUSED)).toHaveCount(0);
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('the scan says how to hold the code once the preview plays, and one more line after 30 seconds without a read', async ({ browser }) => {
  test.setTimeout(150_000);
  const page = await scanning(browser);
  await expect(page.getByText(HOLD, { exact: true })).toBeVisible();
  await expect(page.getByText('Loading', { exact: true })).toHaveCount(0);
  await expect(page.getByText(STILL, { exact: true })).toHaveCount(0);
  await expect(page.getByText(STILL, { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText(HOLD, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
});

test('a computer with no camera says so, plainly, and not that setup has paused', async ({ browser }) => {
  const page = await scanning(browser, (context) => context.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => { throw new DOMException('Requested device not found', 'NotFoundError'); } });
  }), false);
  await expect(page.getByText('This device doesn\'t have a camera Fathom can use. Adding it needs one, to read the code on your other device.', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(PAUSED)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
});

test('a camera that stops because the page was hidden says so, not that setup has paused', async ({ browser }) => {
  const page = await scanning(browser);
  await setHidden(page, true);
  await expect(page.getByText(STOPPED, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(PAUSED)).toHaveCount(0);
  await expect(page.getByText(HOLD, { exact: true })).toHaveCount(0);
  await setHidden(page, false);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
});

/** Records, from before the page loads, whether the screen ever drew `text`, even for a moment. */
const watchFor = (context: import('@playwright/test').BrowserContext, text: string): Promise<unknown> => context.addInitScript((needle: string) => {
  (window as unknown as { __drew: boolean }).__drew = false;
  new MutationObserver(() => { if (document.body?.textContent?.includes(needle)) (window as unknown as { __drew: boolean }).__drew = true; })
    .observe(document, { subtree: true, childList: true, characterData: true });
}, text);
const drew = (page: Page): Promise<boolean> => page.evaluate(() => (window as unknown as { __drew: boolean }).__drew);

test('pressing the frame\'s Back during the scan leaves without ever drawing "Setup has paused"', async ({ browser }) => {
  const page = await scanning(browser, (context) => watchFor(context, PAUSED));
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
  expect(await drew(page)).toBe(false);
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('after the camera stopped by itself, Cancel leaves the step as Back does', async ({ browser }) => {
  const page = await scanning(browser);
  await setHidden(page, true);
  await expect(page.getByText(STOPPED, { exact: true })).toBeVisible({ timeout: 15_000 });
  await setHidden(page, false);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
  expect(harness.unexpectedProblems()).toEqual([]);
});

// A QR that is not a set-up code this step can use (someone else's, or the other kind's) does not end the scan: the screen says so once and keeps looking. The fake camera is fed real frames:
// a canvas stream showing the picture of the code, as in child-device.spec.ts.
const UNUSABLE = 'That isn’t a set-up code this step can use. Keep looking for the code on the other device.';
const EXPIRED = 'That set-up code has expired. On the other device, make a new code. Then press Back and scan the new one. If this keeps happening, check the date and time in this device’s settings.';
const now = (): number => Math.floor(Date.now() / 1000);
const showing = (browser: import('@playwright/test').Browser, text: string, waitForPreview = true): Promise<Page> =>
  scanning(browser, async (context) => cameraShowing(context, await qrPicture(text)), waitForPreview);

for (const [name, text] of [['a stranger’s QR', 'https://example.test/not-a-fathom-code'], ['a child’s set-up code', setupCodeText('fathom-child-device-setup', now())]] as const) {
  test(`${name} on the scan is said once, plainly, and the scan carries on`, async ({ browser }) => {
    test.setTimeout(150_000);
    const page = await showing(browser, text);
    const notice = page.getByText(UNUSABLE, { exact: true });
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('status').filter({ hasText: UNUSABLE })).toHaveCount(1);
    await expect(page.getByText(PAUSED)).toHaveCount(0);
    await expect(page.getByText(HOLD, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => { const v = document.querySelector('video'); return !!v && !v.paused && v.readyState >= 2; })).toBe(true);
    // It clears by itself, and the same code held in view for longer is not announced again.
    await expect(notice).toHaveCount(0, { timeout: 20_000 });
    await page.waitForTimeout(12_000);
    await expect(notice).toHaveCount(0);
    expect(await page.evaluate(() => { const v = document.querySelector('video'); return !!v && !v.paused && v.readyState >= 2; })).toBe(true);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
    expect(harness.unexpectedProblems()).toEqual([]);
  });
}

test('a set-up code that has expired ends the scan and says so, not that setup has paused', async ({ browser }) => {
  // The code reads on the first frame, so the scan is over before the preview could be seen playing.
  const page = await showing(browser, setupCodeText('fathom-adult-device-setup', now() - 7200), false);
  await expect(page.getByText(EXPIRED, { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(PAUSED)).toHaveCount(0);
  await expect(page.getByText(UNUSABLE)).toHaveCount(0);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeVisible({ timeout: 30_000 });
});
