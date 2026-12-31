import { mkdirSync } from 'node:fs';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { pairingUriFromQr } from './fixtures/pairing-uri';
import { createRelay } from './fixtures/relay';
import { makeChildFamilyFixture, makeSyncFamilyFixture } from './fixtures/sync-family';
import { addDeviceByCamera, createHarness, emulateSigner, cameraShowing } from './fixtures/two-device';
import { pressRestoreIt, restoreOver } from './helpers';

// Spec 02 §3: with the signer on the same phone, opening it hides Fathom in the middle of the ceremony. Being hidden pauses what needs the screen and does not end an adult's
// set-up; more than two minutes does, and the screen says so. A child's session still ends at once (15 §3; child-profile.test.ts).
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const { tls } = harness;
test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const setHidden = (page: Page, hidden: boolean): Promise<void> => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
/** The clock moves on while the page is hidden; background timers may not have run, so it decides on return. */
const awayTooLong = (page: Page): Promise<void> => page.evaluate(() => { const real = Date.now.bind(Date); Object.assign(globalThis, { realNow: real }); Date.now = () => real() + 130_000; });
/** Back to the signer's time, for what comes next: its answers are dated by its own clock. */
const clockBack = (page: Page): Promise<void> => page.evaluate(() => { Date.now = (globalThis as unknown as { realNow: () => number }).realNow; });
const ENDED = 'Fathom was in the background for more than two minutes, so this step stopped. Nothing saved is lost. Press Back, then start this step again.';

async function restoredAdult(browser: Browser) {
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-add-hidden'); mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(a); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
  return { a, relays };
}
const targetWords = (b: Page) => b.locator('p.words[aria-label="Device check words"]');

test('hidden and back within two minutes: every step carries on, and nothing is drawn while hidden', async ({ browser }) => {
  test.setTimeout(420_000);
  const { a, relays } = await restoredAdult(browser);
  await addDeviceByCamera(harness, browser, a, relays, 'b', {
    async codeShowing(page) {
      const code = await page.locator('svg.qr path').getAttribute('d');
      await setHidden(page, true);
      await expect(page.locator('svg.qr')).toHaveCount(0);
      await setHidden(page, false);
      await expect(page.locator('svg.qr path')).toHaveAttribute('d', code!); // the same code, not a new one
    },
    async afterWords({ targetWords: words, b }) {
      await setHidden(a, true);
      await expect(a.locator('#source-words')).toHaveCount(0);
      await setHidden(a, false);
      await expect(a.locator('#source-words')).toHaveText(words);
      await setHidden(b, true);
      await expect(targetWords(b)).toHaveCount(0);
      await setHidden(b, false);
      await expect(targetWords(b)).toHaveText(words);
    },
    // From the press on it prepares and sends by itself: all of that happens hidden.
    async afterConfirm(page) { await setHidden(page, true); },
    async afterSent() { await setHidden(a, false); },
    async beforeFinish(b, signer) {
      await setHidden(b, true);
      await expect(b.locator('#device-setup-target-input')).toHaveText('Setup data is saved on this device. Continue to finish setup.');
      await setHidden(b, false);
      await expect(b.locator('#device-setup-target-input')).toHaveText('Setup data is saved on this device. Continue to finish setup.');
      signer.sleep();
      await b.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(b.locator('#device-setup-pending-slow')).toBeVisible({ timeout: 60_000 });
      await setHidden(b, true);
      signer.wake();
      await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 180_000 });
      await setHidden(b, false);
    },
  });
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('hidden for more than two minutes: the screen says it ended and what to do, and a saved set-up carries on', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a } = await restoredAdult(browser);
  await a.goto('/settings/device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });
  const { context: bContext, page: b } = await harness.openDevice(browser, 'B-away');
  const signer = await emulateSigner(bContext, harness.problems, harness.notes);
  await cameraShowing(bContext, code);
  await b.goto('/setup/device');
  await b.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
  signer.authorize(await pairingUriFromQr(b));
  await expect(targetWords(b)).toBeVisible({ timeout: 60_000 });
  const words = (await targetWords(b).textContent())!.trim();
  await expect(a.locator('#source-words')).toHaveText(words, { timeout: 60_000 });

  // The source: not left on Loading with its button disabled.
  await setHidden(a, true); await awayTooLong(a); await setHidden(a, false);
  await expect(a.locator('#device-setup-hidden-ended')).toHaveText(ENDED);
  await expect(a.locator('#source-words')).toHaveCount(0);
  await expect(a.getByText('Loading', { exact: true })).toHaveCount(0);
  await a.waitForTimeout(2_500); // past the screen's next clock poll, which must not read the closed screen as a problem
  await expect(a.getByText('Setup has paused', { exact: false })).toHaveCount(0);
  await expect(a.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
  await a.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(a.getByRole('heading', { level: 1, name: /^Settings/ })).toBeVisible({ timeout: 60_000 });

  // The target: likewise; its set-up is saved, and carries on with its own words.
  await setHidden(b, true); await awayTooLong(b); await setHidden(b, false);
  await expect(b.locator('#device-setup-hidden-ended')).toHaveText(ENDED);
  await expect(targetWords(b)).toHaveCount(0);
  await expect(b.getByText('Loading', { exact: true })).toHaveCount(0);
  await expect(b.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
  await clockBack(b);
  await b.getByRole('button', { name: 'Back', exact: true }).click();
  await b.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 60_000 });
  await expect(targetWords(b)).toHaveText(words, { timeout: 60_000 });
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('the sign-in step is not limited: time away before the words exist does not count, and the words then show', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a } = await restoredAdult(browser);
  await a.goto('/settings/device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });
  const { context: bContext, page: b } = await harness.openDevice(browser, 'B-sign-in');
  const signer = await emulateSigner(bContext, harness.problems, harness.notes);
  await cameraShowing(bContext, code);
  await b.goto('/setup/device');
  await b.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
  const uri = await pairingUriFromQr(b);
  // Hidden for sign-in, as if more than two minutes ago: the page's clock reads back then for the hide, and the real time from here on.
  await b.evaluate(() => { const real = Date.now.bind(Date); Object.assign(globalThis, { realNow: real }); Date.now = () => real() - 130_000; });
  await setHidden(b, true);
  await clockBack(b);
  signer.authorize(uri);
  // The words exist by now: the other device has the hello they go out with. They are not drawn here.
  await expect(a.locator('#source-words')).toBeVisible({ timeout: 60_000 });
  await expect(targetWords(b)).toHaveCount(0);
  await setHidden(b, false);
  await expect(targetWords(b)).toHaveText((await a.locator('#source-words').textContent())!.trim(), { timeout: 60_000 });
  await expect(b.locator('#device-setup-hidden-ended')).toHaveCount(0);
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('a child’s set-up screens follow the same rule: nothing drawn while hidden, back within two minutes carries on, past that they say it ended', async ({ browser }) => {
  test.setTimeout(300_000);
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A-child');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-add-hidden-child'); mkdirSync(dir, { recursive: true });
  const family = await makeChildFamilyFixture(dir, 'family.fathom', { relays: relays.map((relay) => relay.endpoint) });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(family.path);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(a); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(a);
  await a.locator('nav[aria-label="Main navigation"] a[href="/settings"]').first().click();
  await a.locator('a[href="/settings/family"]').first().click();
  await a.getByRole('link', { name: 'Set up Sam’s device', exact: true }).click();
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const shown = await a.locator('svg.qr path').getAttribute('d');
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });
  await setHidden(a, true);
  await expect(a.locator('svg.qr')).toHaveCount(0);
  await setHidden(a, false);
  await expect(a.locator('svg.qr path')).toHaveAttribute('d', shown!);
  const { context: cContext, page: c } = await harness.openDevice(browser, 'C-child');
  await cameraShowing(cContext, code);
  await c.goto('/setup');
  await c.getByRole('link', { name: 'Set this up as a child\'s device', exact: true }).click();
  await c.getByRole('button', { name: 'Scan the guardian’s code', exact: true }).click();
  const words = c.locator('#target-words');
  await expect(words).toBeVisible({ timeout: 60_000 });
  const said = (await words.textContent())!.trim();
  await expect(a.locator('#source-words')).toHaveText(said, { timeout: 60_000 });
  // Back within two minutes: the same words, on both.
  await setHidden(a, true);
  await expect(a.locator('#source-words')).toHaveCount(0);
  await setHidden(a, false);
  await expect(a.locator('#source-words')).toHaveText(said);
  await setHidden(c, true);
  await expect(words).toHaveCount(0);
  await setHidden(c, false);
  await expect(words).toHaveText(said);
  // Past two minutes: each says it ended.
  await setHidden(c, true); await awayTooLong(c); await setHidden(c, false);
  await expect(c.locator('#device-setup-hidden-ended')).toHaveText(ENDED);
  await expect(words).toHaveCount(0);
  await setHidden(a, true); await awayTooLong(a); await setHidden(a, false);
  await expect(a.locator('#device-setup-hidden-ended')).toHaveText(ENDED);
  await expect(a.locator('#source-words')).toHaveCount(0);
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('a source whose process is killed while hidden (no pagehide, so no cancel) leaves nothing that stops the next set-up', async ({ browser }) => {
  test.setTimeout(420_000);
  const { a, relays } = await restoredAdult(browser);
  await a.goto('/settings/device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const first = await a.locator('svg.qr path').getAttribute('d');
  await setHidden(a, true);
  const context = a.context(), cdp = await context.newCDPSession(a);
  // The renderer dies with no page lifecycle events. The command itself never answers.
  const crashed = a.waitForEvent('crash');
  void cdp.send('Page.crash').catch(() => {});
  await crashed;
  const again = await context.newPage();
  await again.goto('/');
  await expect(again.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  // A later ceremony from the same store works all the way through.
  await addDeviceByCamera(harness, browser, again, relays, 'b-after-kill', {
    async codeShowing(page) { await expect(page.locator('svg.qr path')).not.toHaveAttribute('d', first!); },
  });
  expect(harness.unexpectedProblems()).toEqual([]);
});
