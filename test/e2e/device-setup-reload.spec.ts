import { mkdirSync } from 'node:fs';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { pairingUriFromQr } from './fixtures/pairing-uri';
import { createRelay } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { createHarness, emulateSigner, cameraShowing } from './fixtures/two-device';

// Reload is the way on where a set-up screen has latched (a key read refused, so Back and Send could only return the same rejection: docs/m5-desktop-keystore.md, "Latched controllers"). Everything here is
// mounted: the real build, the real frame, screens and routes, and a real `location.reload()` or `location.replace`. The one stand-in is the refusal: `Storage.prototype.getItem` and `key` throw a named `Busy` for a
// profile's slots from the moment it is armed, which is the web target's holder refusing at the point the desktop's keychain would (the keychain's own words are only drawn when the error is named
// `KeychainUnavailable`, which only the desktop app makes). It is armed on the page it is wanted on, so a reload clears it, as the keychain coming back would.
test.use({ ...appOriginUse, actionTimeout: 30_000 });
test.describe.configure({ mode: 'serial' });
const harness = createHarness();
const { tls } = harness;
test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const PAUSED = 'Setup has paused. Press Reload, then start this step again.';
const SENT = 'Sending finished. Check the other device to finish setup.';
const MAY_HAVE_SENT = 'Some data may have been sent.';
const setHidden = (page: Page, hidden: boolean): Promise<void> => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (value ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const awayTooLong = (page: Page): Promise<void> => page.evaluate(() => { const real = Date.now.bind(Date); Date.now = () => real() + 130_000; });
const shown = async (page: Page): Promise<{ text: string; buttons: string[]; url: string }> => ({
  text: (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').replace(/’/g, "'"),
  buttons: (await page.locator('main button').allInnerTexts()).map((b) => b.trim()),
  url: new URL(page.url()).pathname,
});
/** Waits for the screen to say `pattern`, then returns it. */
async function saying(page: Page, pattern: RegExp, timeout = 90_000): Promise<Awaited<ReturnType<typeof shown>>> {
  await expect.poll(async () => (await shown(page)).text, { timeout, intervals: [500] }).toMatch(pattern);
  return shown(page);
}
/** Every read of a profile's slots in this document is refused with a `Busy` while the element with this id (a screen's title) is on the page. */
const refuseAt = (page: Page, titleId: string): Promise<void> => page.evaluate((id) => {
  const get = Storage.prototype.getItem, key = Storage.prototype.key;
  const on = (): boolean => document.getElementById(id) !== null;
  const no = (): never => { throw Object.assign(new Error('stand-in refusal'), { name: 'Busy' }); };
  Storage.prototype.getItem = function (this: Storage, k: string) { return on() && /^fathom-[0-9a-f]{32}\./.test(k) ? no() : get.call(this, k); };
  Storage.prototype.key = function (this: Storage, i: number) { const v = key.call(this, i); return on() && v && /^fathom-[0-9a-f]{32}\./.test(v) ? no() : v; };
}, titleId);
/** The refusal arms when `signal` first sees the page's set-up Worker carry set-up data (a fact, kind 4460): `messages` are what comes back from the Worker (the new device's collection has what it came for),
 * `posts` what the page sends to it (the existing device's first publication is on its way). The Worker is the set-up's own, so this is the first real data, with nothing else touched. */
const armOnData = (page: Page, direction: 'messages' | 'posts', backOnRefusal = false): Promise<void> => page.evaluate(([way, backFirst]) => {
  const get = Storage.prototype.getItem, key = Storage.prototype.key; let armed = false, backPressed = false;
  // With `backFirst`, the frame's Back is pressed at the moment of the first refused read, before the refusal reaches the controller: a person leaving during a Receive whose key read is about to be refused. Back is
  // still drawn then (nothing has latched), `close` waits on the running Receive, and when that latches the close rejects: the failed screen, with the saved set-up stored. The press is made by the refusal itself,
  // so it does not depend on the timing of a timer. `window.__backPressed` says whether Back was there to press.
  const press = (): void => {
    if (!backFirst || backPressed) return; backPressed = true;
    const back = [...document.querySelectorAll('main.setup-owner > .actions button')].find((x) => /Back/.test(x.textContent ?? '')) as HTMLElement | undefined;
    (window as never as { __backPressed: boolean }).__backPressed = back !== undefined; back?.click();
  };
  const no = (): never => { press(); throw Object.assign(new Error('stand-in refusal'), { name: 'Busy' }); };
  Storage.prototype.getItem = function (this: Storage, k: string) { return armed && /^fathom-[0-9a-f]{32}\./.test(k) ? no() : get.call(this, k); };
  Storage.prototype.key = function (this: Storage, i: number) { const v = key.call(this, i); return armed && v && /^fathom-[0-9a-f]{32}\./.test(v) ? no() : v; };
  // A fact, kind 4460: an object whose `kind` is 4460, or a relay message (a string) whose event says `"kind":4460`. Not a hex id or a time that happens to contain the digits, nor a request for the kind (`kinds:[4460]`).
  const carries = (data: unknown, depth = 0): boolean => {
    if (typeof data === 'string') return /"kind"\s*:\s*4460(?![0-9])/.test(data);
    if (typeof data !== 'object' || data === null || depth > 6) return false;
    if ((data as { kind?: unknown }).kind === 4460) return true;
    return Object.values(data).some((value) => carries(value, depth + 1));
  };
  const Real = window.Worker;
  window.Worker = class extends Real {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      if (way === 'messages') this.addEventListener('message', (event) => { if (carries(event.data)) armed = true; });
    }
    postMessage(message: unknown, ...rest: unknown[]): void {
      (super.postMessage as (...a: unknown[]) => void)(message, ...rest);
      if (way === 'posts' && carries(message)) armed = true;
    }
  } as typeof Worker;
}, [direction, backOnRefusal] as const);

async function restoredAdult(browser: Browser) {
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-setup-reload'); mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await a.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
  return { a, relays };
}
const targetWords = (b: Page) => b.locator('p.words[aria-label="Device check words"]');
const confirm = (a: Page) => a.getByRole('button', { name: 'The words match — link this device', exact: true });

/** The existing device `a` shows its code, a second browser device scans it and signs in; both show the same words. */
async function paired(browser: Browser, a: Page, label: string) {
  await a.goto('/settings/device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });
  const { context, page: b } = await harness.openDevice(browser, label);
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  await cameraShowing(context, code);
  await b.goto('/setup/device');
  await b.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
  signer.authorize(await pairingUriFromQr(b));
  await expect(targetWords(b)).toBeVisible({ timeout: 60_000 });
  const words = (await targetWords(b).textContent())!.trim();
  await expect(a.locator('#source-words')).toHaveText(words, { timeout: 60_000 });
  return { b, words };
}
/** Reload pressed on `page`: a new document, loaded. */
async function reload(page: Page): Promise<void> {
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Reload', exact: true }).click()]);
  await page.waitForLoadState('load');
}
/** After a Reload on the existing device: the first screen is the step, the saved preparation; pressing it sends again and finishes. */
async function stepAgain(a: Page): Promise<void> {
  const resume = a.locator('main li button').first();
  await expect(resume).toBeVisible({ timeout: 60_000 });
  expect((await shown(a)).text).toContain('Prepare setup for device');
  await resume.click();
  await expect(a.locator('#device-setup-source-delivery')).toHaveText(SENT, { timeout: 120_000 });
}
const WAITING = 'Waiting for confirmation and data from the other device.';
/** Presses Receive on the new device until the press is seen to take; arm any refusal before it. The step sends its hello again whenever its words are drawn
 * (after a Continue too), and the button is disabled while that runs (`helloBusy`), so a press can find it enabled and land as it turns disabled: the trace of
 * a failed run shows the button `disabled` at the moment of the click, no read on the relays after it, and the button enabled again two seconds later. That press
 * is dropped, as any press on a disabled button is, and a person sees a greyed button and presses again; nothing is lost. A Receive that starts takes the
 * words and "Waiting for confirmation…" off the screen at once and for good, whatever it ends in, so their staying means the press did not take. */
async function pressReceive(b: Page): Promise<void> {
  const receive = b.getByRole('button', { name: 'Receive setup data', exact: true });
  const waiting = b.locator('main').getByText(WAITING, { exact: true });
  await expect(receive).toBeEnabled({ timeout: 90_000 });
  await expect(waiting).toBeVisible();
  await expect(async () => {
    if (!(await waiting.isVisible())) return;
    await receive.click({ timeout: 5_000 });
    await expect(waiting).toBeHidden({ timeout: 5_000 });
  }).toPass({ timeout: 90_000 });
}
/** The new device finishes: Receive, saved, Continue, Today. */
async function finishes(b: Page): Promise<void> {
  await pressReceive(b);
  await expect(b.locator('#device-setup-target-input')).toHaveText('Setup data is saved on this device. Continue to finish setup.', { timeout: 90_000 });
  await b.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 180_000 });
}

test('the existing device, latched before anything went out: Reload only, still so after the page was away too long, and Reload carries the step on to finished on both devices', async ({ browser }) => {
  test.setTimeout(540_000);
  const { a } = await restoredAdult(browser);
  const { b } = await paired(browser, a, 'B');
  await refuseAt(a, 'device-setup-source-delivery-title');
  await confirm(a).click();
  const latched = await saying(a, /Press Reload/);
  expect(latched.text).toContain(PAUSED); expect(latched.buttons).toEqual(['Reload']); expect(latched.text).not.toContain(MAY_HAVE_SENT);
  // Hidden past the limit ends the delivery (Spec 02 §3). It is still latched: its Back would only return the same rejection, so no word may send the person to it, and nothing says it is merely closed.
  await setHidden(a, true); await awayTooLong(a); await setHidden(a, false);
  await a.waitForTimeout(2_500);
  const away = await shown(a);
  expect(away.text).toContain(PAUSED); expect(away.text).not.toContain('Press Back'); expect(away.text).not.toContain('This transfer is closed'); expect(away.text).not.toContain('Fathom was in the background');
  expect(away.buttons).toEqual(['Reload']);
  await reload(a);
  await stepAgain(a);
  await finishes(b);
});

test('the existing device, latched once its first publication was handed to the set-up Worker: the words say some data may have been sent, Reload only, and Reload sends in full and finishes both devices', async ({ browser }) => {
  test.setTimeout(540_000);
  const { a } = await restoredAdult(browser);
  const { b } = await paired(browser, a, 'B');
  await armOnData(a, 'posts');
  await confirm(a).click();
  const latched = await saying(a, /Press Reload/);
  expect(latched.text).toContain(PAUSED); expect(latched.text).toContain(MAY_HAVE_SENT);
  expect(latched.text).not.toContain('could not all be sent'); expect(latched.buttons).toEqual(['Reload']);
  await reload(a);
  await stepAgain(a);
  await finishes(b);
});

test('the new device by the camera, then on the paused screen: each latch says Reload only, and Reload lands on the step, which finishes', async ({ browser }) => {
  test.setTimeout(540_000);
  const { a } = await restoredAdult(browser);
  const { b } = await paired(browser, a, 'B');
  await confirm(a).click();
  await expect(a.locator('#device-setup-source-delivery')).toHaveText(SENT, { timeout: 120_000 });
  const receive = b.getByRole('button', { name: 'Receive setup data', exact: true });
  await expect(receive).toBeEnabled({ timeout: 90_000 });
  // The camera route: the data comes in, then the key read is refused.
  await armOnData(b, 'messages');
  await pressReceive(b);
  const camera = await saying(b, /Press Reload/);
  expect(camera.url).toBe('/setup/device');
  expect(camera.text).toContain(PAUSED); expect(camera.buttons).toEqual(['Reload']);
  // Reload loads `/` as a new document: the first thing seen is the saved set-up, not a scan asking for a code.
  await reload(b);
  const picker = await saying(b, /Finish setting up this device/);
  expect(picker.url).toBe('/'); expect(picker.text).not.toContain('Scan the other device'); expect(picker.buttons).toEqual(['Continue', 'Remove set-up']);
  // The paused screen: Continue, then a Receive refused after the data came in.
  await b.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(receive).toBeEnabled({ timeout: 90_000 });
  await armOnData(b, 'messages');
  await pressReceive(b);
  const paused = await saying(b, /Press Reload/);
  expect(paused.url).toBe('/');
  expect(paused.text).toContain(PAUSED); expect(paused.text).toContain('Finish setting up this device'); expect(paused.buttons).toEqual(['Reload']);
  await reload(b);
  await saying(b, /Finish setting up this device/);
  await b.getByRole('button', { name: 'Continue', exact: true }).click();
  await finishes(b);
});

test('the new device by the camera, Back pressed during a Receive that then latches: the failed screen says Reload only, and Reload lands on the picker\'s step, not the scan', async ({ browser }) => {
  test.setTimeout(540_000);
  const { a } = await restoredAdult(browser);
  const { b } = await paired(browser, a, 'B');
  await confirm(a).click();
  await expect(a.locator('#device-setup-source-delivery')).toHaveText(SENT, { timeout: 120_000 });
  const receive = b.getByRole('button', { name: 'Receive setup data', exact: true });
  await expect(receive).toBeEnabled({ timeout: 90_000 });
  await armOnData(b, 'messages', true);
  await pressReceive(b);
  const failed = await saying(b, /Press Reload/);
  expect(await b.evaluate(() => (window as never as { __backPressed?: boolean })['__backPressed']), 'Back was drawn, and pressed, before the Receive latched').toBe(true);
  expect(failed.url).toBe('/setup/device');
  expect(failed.text).toContain(PAUSED); expect(failed.buttons).toEqual(['Reload']);
  // The saved set-up is stored, so the first screen must be the picker's step, not the scan the route would start again.
  await reload(b);
  const picker = await saying(b, /Finish setting up this device|Scan the other device/);
  expect(picker.url).toBe('/'); expect(picker.text).not.toContain('Scan the other device'); expect(picker.text).toContain('Finish setting up this device'); expect(picker.buttons).toEqual(['Continue', 'Remove set-up']);
  await b.getByRole('button', { name: 'Continue', exact: true }).click();
  await finishes(b);
});
