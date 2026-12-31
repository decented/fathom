import { mkdirSync } from 'node:fs';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { nav, runBatch, writeEntry, pressRestoreIt, restoreOver } from './helpers';

// Spec 05 §1 and §7 end to end on fixture relays: a mode-2 family changes its relays and the record version that does it reaches the old and the new relays, while new
// entries are published to the new ones (the old relays get what they lack only through the 30-day repair); a deleted entry, once its tombstone has settled and the device erases it, is asked off the relays with a NIP-09 deletion signed by the
// device that wrote it. (Blossom deletes are covered by unit tests: photo upload end to end comes with the media task.)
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
  for (let i = 0; i < 6; i++) relays.push(await createRelay({ tls }));
});
test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await origin?.close();
});

test('a relay change goes to the old and the new relays; new entries are published to the new ones (spec 05 §1)', async ({ browser }) => {
  test.setTimeout(300_000);
  const [r1, r2, r3, r4] = relays as [RelayFixture, RelayFixture, RelayFixture, RelayFixture];
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true }); contexts.push(context);
  const page = await context.newPage();
  await restoreFamily(page, [r1.endpoint, r2.endpoint], 'relay-change');
  // The device publishes what it holds to the family's two relays.
  await expect.poll(() => ids(r1, 4460).size, SLOW).toBeGreaterThan(0);
  await quiet(page, r1, r2);
  const before = { r1: ids(r1, 4460), r2: ids(r2, 4460) };

  await nav(page, '/settings');
  await page.locator('a[href="/settings/storage"]').first().click();
  await page.getByRole('button', { name: 'Change servers' }).click();
  await page.getByRole('textbox', { name: 'Relays', exact: true }).fill(`${r3.endpoint}\n${r4.endpoint}`);
  await page.getByRole('button', { name: 'Review change' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Save servers' }).click();
  await expect(page.locator('code.server-address').filter({ hasText: r3.endpoint })).toBeVisible();

  // The record version that changed the relays (its `family` fact) reaches both old relays and both new ones.
  await expect.poll(() => fresh(r1, 4460, before.r1).filter((id) => ids(r3, 4460).has(id) && ids(r4, 4460).has(id)).length, SLOW).toBe(1);
  const [record] = fresh(r1, 4460, before.r1).filter((id) => ids(r3, 4460).has(id));
  await expect.poll(() => ids(r2, 4460).has(record!), SLOW).toBe(true);
  // Nothing else went to the old relays.
  expect(fresh(r1, 4460, before.r1)).toEqual([record]);
  expect(fresh(r2, 4460, before.r2)).toEqual([record]);

  // A new entry is published to the new relays. (The old relays may get it too, but only through the weekly repair that fills them for 30 days.)
  // The device sends its whole history to the new relays first.
  await quiet(page, r3, r4);
  const onNew = ids(r3, 4460);
  await writeEntry(page, { title: 'After the change', text: 'Published to the new relays.' });
  await expect.poll(() => fresh(r3, 4460, onNew).length, SLOW).toBe(1);
  const [entry] = fresh(r3, 4460, onNew);
  await expect.poll(() => ids(r4, 4460).has(entry!), SLOW).toBe(true);
  // This device keeps syncing (and repairing the old relays) while it is open: close it so the next test runs alone.
  await context.close();
});

test('a deleted entry, once erased, is asked off the relays with a NIP-09 deletion from the device that wrote it (spec 05 §7)', async ({ browser }) => {
  test.setTimeout(300_000);
  const [r1, r2] = relays.slice(4) as [RelayFixture, RelayFixture];
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true }); contexts.push(context);
  const page = await context.newPage();
  await page.clock.install();
  await restoreFamily(page, [r1.endpoint, r2.endpoint], 'relay-deletion');
  await expect.poll(() => ids(r1, 4460).size, SLOW).toBeGreaterThan(0);
  await quiet(page, r1, r2);
  const before = ids(r1, 4460);
  await writeEntry(page, { title: 'Soon deleted', text: 'This entry is deleted and erased.' });
  await expect.poll(() => fresh(r1, 4460, before).length, SLOW).toBeGreaterThan(0);
  const written = new Set(fresh(r1, 4460, before));
  const authors = new Set(r1.events().filter((event) => written.has(event.id)).map((event) => event.pubkey));

  await page.getByRole('button', { name: 'Delete entry' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(/\/log\?deleted=1$/);
  // Nothing is asked off a relay before the device erases: the tombstone must settle first (confirmed in a batch, held 7 days).
  await page.waitForTimeout(1_000);
  expect(r1.events().filter((event) => event.kind === 5)).toEqual([]);
  // The tombstone is confirmed by a batch (condition 1). Wait for the batch fact to reach the relay before jumping the clock and reloading: a batch request still out at the
  // reload is not asked again for the signer's 5-minute window (spec 03 §3), which outlasts this test, and nothing would be erased.
  await quiet(page, r1, r2);
  const beforeBatch = ids(r1, 4460);
  await runBatch(page);
  await expect.poll(() => fresh(r1, 4460, beforeBatch).length, { ...SLOW, message: 'the batch that confirms the tombstone is published' }).toBeGreaterThan(0);
  await page.clock.fastForward(170 * 3_600_000);
  // Opening the profile again settles, and the settle erases.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => r1.events().filter((event) => event.kind === 5).length, { timeout: 90_000 }).toBeGreaterThan(0);
  const deletion = r1.events().find((event) => event.kind === 5)!;
  const named = deletion.tags.filter((tag) => tag[0] === 'e').map((tag) => tag[1]);
  expect(named.some((id) => written.has(id!))).toBe(true);
  expect(deletion.tags.at(-1)).toEqual(['k', '4460']);
  // Signed by the device that wrote the entry (the only one a relay honours it from).
  expect([...authors]).toEqual([deletion.pubkey]);
  await expect.poll(() => r2.events().some((event) => event.id === deletion.id), SLOW).toBe(true);
});
