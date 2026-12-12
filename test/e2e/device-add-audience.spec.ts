import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { addDeviceByCamera, createHarness } from './fixtures/two-device';
import { nav, writeEntry } from './helpers';

// Spec 02 §3 with a calendar audience on the family: the source makes a calendar event the ordinary way (the editor creates the audience, which adds an `a:<tier id>` tier to
// the family record and the vault configuration), and only then adds a device over relays, through to the new device syncing. Nothing else in the end-to-end set goes past issuing a
// set-up code with an audience on the family; the source's history checks refused every code once one existed (device-setup-config-claims.ts), which no test saw for two weeks.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const { tls } = harness;
const DATE = '2026-10-20';

test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

test('a family with a calendar audience adds a device over relays: B installs the family and syncs live', async ({ browser }) => {
  test.setTimeout(480_000);
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A-audience');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-add-audience');
  mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect(a.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[0] === 'v' && event.tags[0]?.[1] === privateTier)),
    { timeout: 60_000 }).toBe(true);

  // The calendar event, through the editor: saving the first event creates its audience (a `vault.config` tier named `a:<tier id>` and a record version listing it).
  await a.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await expect(a.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
  await a.locator('#calendar-date').fill(DATE);
  await a.getByRole('link', { name: 'New event', exact: true }).click();
  await a.locator('#event-summary').fill('Dentist appointment');
  await a.locator('#event-start-time').fill('14:30');
  await a.locator('#event-zone').fill('Europe/London');
  await a.getByRole('button', { name: 'Save event', exact: true }).click();
  const dialog = a.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Set up your calendar', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Create audience', exact: true }).click();
  await expect(a).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
  await expect(a.getByRole('heading', { level: 1, name: 'Dentist appointment', exact: true })).toBeVisible();

  // The whole set-up with that audience on the family: the code, the words, the data over the relays, B installing and opening.
  const { b } = await addDeviceByCamera(harness, browser, a, relays, 'audience');

  await nav(b, '/log');
  await expect(b.getByRole('link', { name: /Seed entry 1/ })).toBeVisible({ timeout: 120_000 });
  await nav(a, '/log');
  await writeEntry(a, { title: 'Live entry after audience setup', text: 'Written on the first device.' });
  await expect(b.getByRole('link', { name: /Live entry after audience setup/ })).toBeVisible({ timeout: 120_000 });
  expect(harness.unexpectedProblems()).toEqual([]);
});
