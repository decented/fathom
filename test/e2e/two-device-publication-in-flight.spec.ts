import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { addDeviceByCamera, createHarness } from './fixtures/two-device';
import { firstRun, nav, writeEntry } from './helpers';

// Spec 05 §6: an ordinary termination is a clean retirement, so a device that loses the network with a publication still in flight comes back to a working pool and reads what it missed, with no reload and no button.
// The hosted run that found this (41672205749) hit it by chance in two-device.spec.ts: the pool was poisoned at the moment B went offline, and B's live lane never came back. Here the relays hold their OK for a wrap, so the publication is in flight when B goes offline, every time.
test.use(appOriginUse);
const harness = createHarness();
let relays: RelayFixture[] = [];
let a: Page, b: Page, bContext: BrowserContext;
/** How long the relays keep a wrap's sender waiting for its OK. */
let hold = 0;

async function openSettings(page: Page, section: 'storage' | 'me'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
test.beforeAll(async ({ browser }) => {
  test.setTimeout(480_000);
  await harness.start();
  const relay = () => createRelay({ tls: harness.tls, okDelayMs: (event) => event.kind === 1059 ? hold : 0 });
  relays = harness.track([await relay(), await relay()]);
  ({ page: a } = await harness.openDevice(browser, 'A'));
  await firstRun(a, { name: 'Rowan' });
  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await a.getByRole('button', { name: 'Review change' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
  ({ b, bContext } = await addDeviceByCamera(harness, browser, a, relays, 'in-flight'));
});
test.afterEach(async ({}, info) => { await harness.report(info); });
test.afterAll(async () => { await harness.stop(); });

test('B goes offline with a wrap in flight: back online, it reads what A wrote meanwhile, with no reload and no button', async () => {
  test.setTimeout(240_000);
  const wraps = (): number => relays.reduce((sum, relay) => sum + relay.events().filter((event) => event.kind === 1059).length, 0);
  await b.waitForTimeout(3_000);
  const before = wraps();
  // A change to the family record on B: B publishes envelopes for it, and the first relay keeps B waiting for its OK.
  hold = 60_000;
  await openSettings(b, 'me');
  const row = b.locator('.me-person').filter({ has: b.getByText('Rowan', { exact: true }) });
  await row.getByRole('button', { name: 'Name and colour', exact: true }).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Ro');
  await row.getByRole('button', { name: 'Review changes' }).click();
  await b.getByRole('dialog').getByRole('button', { name: 'Save name and colour' }).click();
  await expect.poll(wraps, { timeout: 30_000, intervals: [20] }).toBeGreaterThan(before);

  await bContext.setOffline(true);
  hold = 0;
  await b.waitForTimeout(1_500);
  expect(harness.problems.filter((problem) => /sync pool failed|SyncWorkerRetirementError/.test(problem))).toEqual([]);
  await writeEntry(a, { title: 'While B was away', text: 'Written while the other device was offline.' });

  await bContext.setOffline(false);
  await nav(b, '/log');
  await expect(b.getByRole('link', { name: /While B was away/ })).toBeVisible({ timeout: 60_000 });
});
