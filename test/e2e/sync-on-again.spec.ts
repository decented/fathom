import { mkdirSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { expectNoSeriousViolationsInBothSchemes } from './axe';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { addDeviceByCamera, authRelay, createHarness } from './fixtures/two-device';
import { firstRun, nav, writeEntry } from './helpers';

// Spec 05 §1 "Sync turned off, and on again" (decided 25 December 2026): one adult on two devices and two relays, the second of which asks who reads. A turns sync off and later on again. B took
// the "off", opens no connection to a relay by itself, and one press of "Look for it now" brings it back, with what both wrote in between. SYNC_PICTURES names a folder for pictures of each screen.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness(), SLOW = { timeout: 120_000 }, PICTURES = process.env['SYNC_PICTURES'];
let relays: RelayFixture[] = [];
let a: Page, b: Page, bDevice: string;

async function openSettings(page: Page, section: 'storage' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
/** The screen as it stands, at both widths and in both colour schemes. */
async function pictures(page: Page, name: string, of?: string): Promise<void> {
  if (!PICTURES) return;
  mkdirSync(PICTURES, { recursive: true });
  const size = page.viewportSize()!;
  for (const [width, scheme] of [[390, 'light'], [390, 'dark'], [1100, 'light'], [1100, 'dark']] as const) {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ colorScheme: scheme });
    await (of ? page.locator(of).screenshot({ path: `${PICTURES}/${name}-${width}-${scheme}.png` }) : page.screenshot({ path: `${PICTURES}/${name}-${width}-${scheme}.png` }));
  }
  await page.setViewportSize(size); await page.emulateMedia({ colorScheme: null });
}
/** How often each relay was asked for the messages to B's key: B alone may ask that. */
const askedByB = (): number[] => relays.map((relay) => relay.connections.flatMap((connection) => connection.reads).filter((read) => read.filters.some((filter) => filter['#p']?.includes(bDevice))).length);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(480_000);
  await harness.start();
  relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls, ...authRelay })]);
  a = (await harness.openDevice(browser, 'A')).page;
  await firstRun(a, { name: 'Rowan' });
  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await a.getByRole('button', { name: 'Review change' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
  await writeEntry(a, { title: 'Written before B', text: 'Only A exists.' });
  ({ b, bDevice } = await addDeviceByCamera(harness, browser, a, relays, 'sync-on-again'));
});
test.afterEach(async ({}, info) => { await harness.report(info); });
test.afterAll(async () => { await harness.stop(); });

test('B asks no relay after the "off", and one press brings it back with what both wrote in between', async () => {
  test.setTimeout(480_000);
  await openSettings(b, 'storage');
  await expect(b.getByText('Public relays and media servers', { exact: true })).toBeVisible(SLOW);

  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Switch to this device only' }).click();
  await expect(a.getByRole('dialog')).toContainText('press “Look for it now” once');
  await pictures(a, 'turning-off');
  await a.getByRole('dialog').getByRole('button', { name: 'Switch to this device only' }).click();
  await expect(a.getByText('This device only', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(b.getByText('This device only', { exact: true })).toBeVisible(SLOW);
  await writeEntry(b, { title: 'Written on B in between', text: 'No relay is asked.' });
  await writeEntry(a, { title: 'Written on A in between', text: 'Nor from here.' });

  // Still off: said after every relay was read, the one that asks who reads too.
  await openSettings(b, 'sync');
  const section = b.locator('section[aria-labelledby="look-h"]'), press = section.getByRole('button', { name: 'Look for it now' });
  await expect(section).toContainText(new URL(relays[0]!.endpoint).host);
  await pictures(b, 'sync-off');
  const off = askedByB();
  await press.click();
  await expect(section.getByRole('status')).toContainText('Sync is still off in the newest version of your settings on these relays.', SLOW);
  for (const [n, count] of askedByB().entries()) expect(count).toBeGreaterThan(off[n]!);
  await expectNoSeriousViolationsInBothSchemes(b, 'Look for it now, still off');
  await pictures(b, 'still-off', 'section[aria-labelledby="look-h"]');

  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await a.getByRole('button', { name: 'Review change' }).click();
  await expect(a.getByRole('dialog')).toContainText('You had sync on before.');
  await pictures(a, 'turning-on');
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });

  // B is opened anew, and still asks nothing by itself.
  const quiet = askedByB(); await b.reload(); await openSettings(b, 'sync'); await b.waitForTimeout(8_000);
  expect(askedByB()).toEqual(quiet);
  await expect(press).toBeVisible();
  await press.click();
  await expect(section.getByRole('status')).toHaveText('Sync is on again. What was written in between now goes out and comes in by itself.', SLOW);
  await expect(press).toHaveCount(0);
  await pictures(b, 'on-again');
  for (const [page, title] of [[b, 'Written on A in between'], [a, 'Written on B in between']] as const) { await nav(page, '/log'); await expect(page.getByText(title).first()).toBeVisible(SLOW); }
});
