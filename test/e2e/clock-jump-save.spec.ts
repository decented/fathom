import { mkdirSync } from 'node:fs';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { nav, runBatch, writeEntry, pressRestoreIt, restoreOver } from './helpers';

// A deleted entry is erased once its tombstone has been held 7 days and a batch confirmed it (spec 05 §7). A long clock jump in an open tab makes the running session erase it, and the
// next save must still go through (it was refused as "would un-accept an own fact" and the editor said "That could not be saved").
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
const SLOW = { timeout: 60_000 };
let origin: AppOriginFixture;
const relays: RelayFixture[] = [];
const contexts: BrowserContext[] = [];

async function restoreFamily(page: Page, endpoints: string[], name: string): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir(name);
  mkdirSync(dir, { recursive: true });
  const { path } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: endpoints, facts: 1 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(path);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(page);
}
const ids = (relay: RelayFixture, kind: number): Set<string> => new Set(relay.events().filter((event) => event.kind === kind).map((event) => event.id));
const fresh = (relay: RelayFixture, kind: number, before: ReadonlySet<string>): string[] => [...ids(relay, kind)].filter((id) => !before.has(id));
/** Waits until the device has published everything it holds: both relays hold the same facts and nothing new arrives for five seconds. */
async function quiet(page: Page, a: RelayFixture, b: RelayFixture): Promise<void> {
  let last = -1;
  await expect.poll(async () => {
    const now = ids(a, 4460).size, settled = now === last && [...ids(a, 4460)].every((id) => ids(b, 4460).has(id));
    last = now;
    if (!settled) await page.waitForTimeout(5_000);
    return settled;
  }, { timeout: 120_000, intervals: [100] }).toBe(true);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  origin = await createAppOrigin({ tls });
  for (let i = 0; i < 2; i++) relays.push(await createRelay({ tls }));
});
test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await origin?.close();
});


test('an entry saves in the same session after the device erased one of its own deleted entries (spec 05 §3, §7)', async ({ browser }) => {
  test.setTimeout(300_000);
  const [r1, r2] = relays as [RelayFixture, RelayFixture];
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true }); contexts.push(context);
  const page = await context.newPage();
  await page.clock.install();
  await restoreFamily(page, [r1.endpoint, r2.endpoint], 'clock-jump');
  await expect.poll(() => ids(r1, 4460).size, SLOW).toBeGreaterThan(0);
  await quiet(page, r1, r2);
  await writeEntry(page, { title: 'Soon deleted', text: 'This entry is deleted.' });
  await page.getByRole('button', { name: 'Delete entry' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(/\/log\?deleted=1$/);
  await quiet(page, r1, r2);
  await runBatch(page);
  await page.clock.fastForward(170 * 3_600_000);
  // The running session settles and erases the entry; the NIP-09 deletion it owes reaching the relay shows that it has.
  await expect.poll(() => r1.events().filter((event) => event.kind === 5).length, { timeout: 90_000 }).toBeGreaterThan(0);
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('After the jump');
  await page.locator('#entry-text').fill('Saved after a long time.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page.getByText('That could not be saved')).toHaveCount(0);
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
});
