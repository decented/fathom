import { expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay } from './fixtures/relay';
import { addDeviceByCamera, createHarness } from './fixtures/two-device';
import { firstRun, nav, writeEntry } from './helpers';

// Spec 05 §1 (owner, 2026-12-14): a family can sync through one relay of its own. Device A turns on sync naming a single fixture relay, and the confirmation says what that
// means; device B is added by camera through it; an entry written on either device shows on the other; and what A writes while that relay is down reaches B once it is back.
test.use(appOriginUse);

const harness = createHarness();
const SLOW = { timeout: 120_000 };
const WARNING = 'This is your only relay. While it is down, your devices cannot sync. If it is lost, the only copies are on your devices and in your backups.';
const entryLink = (page: Page, title: string) => page.getByRole('link', { name: new RegExp(title) });

test.beforeAll(async () => { await harness.start(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });
test.afterAll(async () => { await harness.stop(); });

test('two devices on one relay: added by camera, entries both ways, and work saved while the relay is down arrives when it is back', async ({ browser }) => {
  test.setTimeout(480_000);
  const relays = harness.track([await createRelay({ tls: harness.tls })]);
  const relay = relays[0]!;
  const { page: a } = await harness.openDevice(browser, 'A');
  await firstRun(a, { name: 'Rowan' });

  await nav(a, '/settings');
  await a.locator('a[href="/settings/storage"]').first().click();
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  const form = a.getByRole('textbox', { name: 'Relays', exact: true });
  // Two relays carry no single-relay warning.
  await form.fill(`${relay.endpoint}\nwss://relay.two.example`);
  await a.getByRole('textbox', { name: 'Media servers', exact: true }).fill('');
  await a.getByRole('button', { name: 'Review change' }).click();
  const dialog = a.getByRole('dialog');
  await expect(dialog).toContainText('wss://relay.two.example');
  await expect(dialog).not.toContainText(WARNING);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // Declining closes the form, so it starts again from the suggested servers.
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await form.fill(relay.endpoint);
  await a.getByRole('textbox', { name: 'Media servers', exact: true }).fill('');
  await a.getByRole('button', { name: 'Review change' }).click();
  await expect(dialog).toContainText(WARNING);
  await dialog.getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.locator('code.server-address').filter({ hasText: relay.endpoint })).toBeVisible({ timeout: 60_000 });
  await writeEntry(a, { title: 'Written before B', text: 'Only A exists.' });

  const { b } = await addDeviceByCamera(harness, browser, a, relays, 'one-relay');
  await nav(b, '/log');
  await expect(entryLink(b, 'Written before B')).toBeVisible(SLOW);

  await writeEntry(a, { title: 'From A', text: 'Through the one relay.' });
  await expect(entryLink(b, 'From A')).toBeVisible(SLOW);
  await writeEntry(b, { title: 'From B', text: 'And back.' });
  await nav(a, '/log');
  await expect(entryLink(a, 'From B')).toBeVisible(SLOW);

  await nav(b, '/log');
  await relay.goOffline('closed');
  try {
    await writeEntry(a, { title: 'While the relay is down', text: 'Saved here first.' });
    await nav(a, '/log');
    await expect(entryLink(a, 'While the relay is down')).toBeVisible();
    await b.waitForTimeout(3_000);
    await expect(entryLink(b, 'While the relay is down')).toHaveCount(0);
  } finally { await relay.goOnline(); }
  await expect(entryLink(b, 'While the relay is down')).toBeVisible(SLOW);
  expect(harness.unexpectedProblems()).toEqual([]);
});
