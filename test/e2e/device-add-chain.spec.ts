import { mkdirSync } from 'node:fs';
import { type Browser, expect, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { addDeviceByCamera, createHarness } from './fixtures/two-device';

// Spec 02 §3: a device added by camera (B) can add a further device (C) straight away. B keeps the wraps of its own set-up; they must not hold its packet for ever.
test.use(appOriginUse);
const harness = createHarness();
const { tls } = harness;
test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

async function restoredAdult(browser: Browser) {
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-add-chain'); mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await a.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
  return { a, relays };
}

// The set-up renews the ordinary session; the family flows' ports must follow it (the offer to list the device, and everything else that asks the person).
test('the existing device offers to list the new device with no page load around the ceremony', async ({ browser }) => {
  test.setTimeout(300_000);
  const { a, relays } = await restoredAdult(browser);
  await addDeviceByCamera(harness, browser, a, relays, 'b', { samePage: true });
});

test('a device added by camera adds another device, and so does the first', async ({ browser }) => {
  test.setTimeout(600_000);
  const { a, relays } = await restoredAdult(browser);
  const { b } = await addDeviceByCamera(harness, browser, a, relays, 'b');
  await addDeviceByCamera(harness, browser, b, relays, 'c');
  // The first device can add another as well: what it kept of its first ceremony holds nothing.
  await addDeviceByCamera(harness, browser, a, relays, 'd');
});
