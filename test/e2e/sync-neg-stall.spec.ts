import { mkdirSync } from 'node:fs';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFilter, type RelayFixture, type RelayOptions } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { exportToFile, nav, writeEntry } from './helpers';

// Spec 05 §6 (M4 task 12c): an ingress operation holds the Core's one finite receive only while it ingests, never while it waits on the network, so live
// entries keep arriving while a catch-up comparison or a paged read waits on a relay. Two browsers of one family on two fixture relays: one normal, one other:
//   - `disabled` answers NEG-OPEN with relay.primal.net's NOTICE ("negentropy disabled"): B's comparison ends as refused at once.
//   - `silent` answers with a NOTICE that does not name Negentropy ("could not parse command", as nostr-rs-relay does), so B's comparison waits for the
//     first-reply deadline (15 s); an entry saved on A meanwhile still shows on B within a few seconds.
//   - `slow-neg` has NIP-77 but sends each NEG-MSG 10 s late (below that deadline): an entry saved on A while B's comparison waits shows on B within a few
//     seconds, and the comparison still ends in agreement (B's Sync panel says it caught up with every server).
//   - `slow-page` has no NIP-77 (B pages it) and sends a page's stored events 10 s late: an entry saved on A while B's page read waits shows on B within a few
//     seconds.
//
// How the two devices come to be (as in sync-live.spec.ts) (real add-a-device needs a camera and a QR code, and a restore REPLACES the exporting device, spec 02 §2, so "A exports, B restores" alone would cut A):
//   1. A and B each open "I have used Fathom before" and stop at "Restore from a file": the profile (and its device key) exists, nothing is restored.
//   2. A file is made in Node for the fake person in mode 2 with the two relays, and with B's device key already bound (a `device` fact by the exporting device).
//   3. A restores it: the exporting device is replaced by A, B's key stays bound. A lists B in the family record (the confirmation it offers) and exports from Settings → Backup.
//   4. B restores A's export. B is already bound and already listed, so the replacement is skipped and A stays live; the record B holds lists A, so B fetches A's facts.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
const SLOW = { timeout: 60_000 };

let origin: AppOriginFixture;
let contexts: BrowserContext[] = [];
const problems: string[] = [];

async function openDevice(browser: Browser, name: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`${name} console: ${message.text()}`); });
  return { context, page };
}

/** "I have used Fathom before", up to the file chooser. The profile row, and with it this device's key, exists from here. */
async function openRestore(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
}
/** The device public key of the one profile this browser holds, from the profile registry. */
async function deviceKey(page: Page): Promise<string> {
  const keys = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open('fathom-device'); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    try {
      return await new Promise<string[]>((done, fail) => {
        const request = db.transaction('profiles').objectStore('profiles').getAll();
        request.onsuccess = () => done((request.result as { device: string }[]).map((row) => row.device)); request.onerror = () => fail(request.error);
      });
    } finally { db.close(); }
  });
  expect(keys).toHaveLength(1);
  return keys[0]!;
}
async function restoreWith(page: Page, file: string): Promise<void> {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(file);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  // The recovery after a restore (closing batch, replacement, listing) finishes before the profile takes new entries.
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
}
async function listNewDevice(page: Page): Promise<void> {
  const list = page.getByRole('dialog').getByRole('button', { name: 'List the device' });
  await list.click({ timeout: 60_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
async function openLog(page: Page): Promise<void> {
  await nav(page, '/log');
}
const entryLink = (page: Page, title: string) => page.getByRole('link', { name: new RegExp(title) });

const negOpens = (relay: RelayFixture): number => relay.connections.flatMap((connection) => connection.reads).filter((read) => read.kind === 'NEG-OPEN' && read.filters.some((filter) => filter.kinds?.includes(4460))).length;

test.beforeAll(async () => { origin = await createAppOrigin({ tls }); });
test.afterAll(async () => { await origin?.close(); });

const DELAY_MS = 10_000;
const factPage = (filters: RelayFilter[]): boolean => filters.some((filter) => filter.kinds?.includes(4460) && filter.limit === 32);
const pageReads = (relay: RelayFixture): number => relay.connections.flatMap((connection) => connection.reads).filter((read) => read.kind === 'REQ' && factPage(read.filters)).length;
const cases: { mode: string; relay: Omit<RelayOptions, 'tls'>; started: (relay: RelayFixture) => number; title: string; agreed?: true }[] = [
  { mode: 'disabled', relay: { negentropy: 'disabled' }, started: negOpens, title: 'an entry saved on A shows on B within a few seconds when B\'s comparison is refused with a NOTICE naming Negentropy' },
  { mode: 'silent', relay: { negentropy: 'silent' }, started: negOpens, title: 'an entry saved on A shows on B within a few seconds while B\'s comparison waits for a first reply that never comes' },
  { mode: 'slow-neg', relay: { negentropyDelayMs: DELAY_MS }, started: negOpens, agreed: true,
    title: 'an entry saved on A shows on B within a few seconds while B\'s comparison waits on a slow NIP-77 relay, and that comparison then ends in agreement' },
  { mode: 'slow-page', relay: { negentropy: false, reqDelayMs: DELAY_MS, slowReq: factPage }, started: pageReads,
    title: 'an entry saved on A shows on B within a few seconds while B\'s paged read waits on a slow relay without NIP-77' },
];
for (const { mode, relay: relayOptions, started, title, agreed } of cases) test.describe(`other relay: '${mode}'`, () => {
  let normal: RelayFixture, other: RelayFixture, a: Page, b: Page, startedBeforeB = 0;
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(360_000);
    normal = await createRelay({ tls }); other = await createRelay({ tls, ...relayOptions });
    const deviceA = await openDevice(browser, `${mode} A`), deviceB = await openDevice(browser, `${mode} B`);
    a = deviceA.page; b = deviceB.page;
    await openRestore(a); await openRestore(b);
    const dir = tempDir(`sync-neg-stall-${mode}`);
    mkdirSync(dir, { recursive: true });
    const { path: seed } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: [normal.endpoint, other.endpoint], otherDevice: await deviceKey(b), facts: 2 });
    await restoreWith(a, seed);
    await listNewDevice(a);
    const fromA = await exportToFile(a, dir);
    startedBeforeB = started(other);
    await restoreWith(b, fromA);
    await openLog(a); await openLog(b);
    await expect(entryLink(b, 'Seed entry 2')).toBeVisible(SLOW);
  });
  test.afterAll(async () => {
    for (const context of contexts.splice(0)) await context.close().catch(() => {});
    for (const relay of [normal, other]) await relay?.close().catch(() => {});
  });
  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus) console.log(`${info.title}: page problems so far\n${problems.join('\n') || '(none)'}`);
  });

  test(title, async () => {
    test.setTimeout(240_000);
    // B's catch-up reaches the other relay (a NEG-OPEN, or a page REQ); on a slow relay, A saves an entry while its reply is still held back.
    await expect.poll(() => started(other), SLOW).toBeGreaterThan(startedBeforeB);
    if (relayOptions.negentropyDelayMs || relayOptions.reqDelayMs) await expect.poll(() => other.delayed, SLOW).toBeGreaterThan(0);
    const waiting = Date.now();
    await writeEntry(a, { title: `Live while B compares (${mode})`, text: 'Written while B compares with, or pages, the other relay.' });
    const saved = Date.now();
    await expect(entryLink(b, `Live while B compares \\(${mode}\\)`)).toBeVisible({ timeout: 120_000 });
    const shown = Date.now();
    console.log(`neg-stall ${mode}: waiting to save ${saved - waiting} ms, save to shown on B ${shown - saved} ms`);
    expect(shown - saved).toBeLessThan(5_000);
    // On a slow relay the entry showed before the held-back reply could have been sent: the comparison or page read was still waiting.
    if (relayOptions.negentropyDelayMs || relayOptions.reqDelayMs) expect(shown - waiting).toBeLessThan(DELAY_MS);
    if (agreed) {
      await nav(b, '/settings');
      await b.locator('a[href="/settings/sync"]').first().click();
      await expect(b.getByRole('heading', { level: 1, name: 'Sync', exact: true })).toBeVisible();
      await expect(b.getByText(/Last caught up with every server/)).toBeVisible({ timeout: 90_000 });
    }
    expect(problems.filter((problem) => problem.startsWith(`${mode} B`))).toEqual([]);
  });
});
