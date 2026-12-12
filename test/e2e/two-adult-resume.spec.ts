import { sha256 } from '@noble/hashes/sha2.js';
import { expect, type Page, test } from '@playwright/test';
import * as nip19 from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import type { ProfileRow } from '../../src/lib/app/profiles';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay } from './fixtures/relay';
import { createHarness, deviceKeys } from './fixtures/two-device';
import { firstRun, nav } from './helpers';

// Spec 01 §4, §6: the saved invitation and identity survive reopening. These are
// browser document restarts with real IndexedDB and local relay/signer stand-ins;
// they do not model Android process death or establish the stalled phone's cause.
// Keep the original fresh-join calibration in two-adult.spec.ts unchanged.
test.use(appOriginUse);
const harness = createHarness();
const SLOW = { timeout: 120_000 };
const SAM_SEED = 'resuming second adult';
const SAM = getPublicKey(sha256(new TextEncoder().encode(`fathom test signer: ${SAM_SEED}`)));

interface SavedProfile {
  id: string;
  person: string;
  device: string;
  state: unknown;
}

/** Read public registry metadata only; never seed or repair a join in this test. */
async function profiles(page: Page): Promise<SavedProfile[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('fathom-device');
      request.onupgradeneeded = () => request.transaction?.abort();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const rows = await new Promise<ProfileRow[]>((resolve, reject) => {
        const transaction = db.transaction('profiles', 'readonly');
        const request = transaction.objectStore('profiles').getAll();
        transaction.oncomplete = () => resolve(request.result as ProfileRow[]);
        transaction.onabort = () => reject(transaction.error);
      });
      return rows.map((row) => ({ id: row.id, person: row.person, device: row.device, state: row.setup?.['state'] ?? null }));
    } finally { db.close(); }
  });
}

async function settings(page: Page, section: 'storage' | 'family' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}

async function syncNow(page: Page): Promise<void> {
  await settings(page, 'sync');
  const sync = page.getByRole('button', { name: 'Sync now', exact: true });
  await expect(sync).toBeEnabled(SLOW);
  await sync.click();
}

async function confirmWhenAsked(page: Page, title: RegExp, action: string): Promise<void> {
  const dialog = page.getByRole('dialog');
  await expect.poll(async () => {
    if (await dialog.isVisible()) return true;
    // The dialog can arrive between the visibility check and the navigation.
    // The required heading/action below still fail if it never arrives.
    await syncNow(page).catch(() => undefined);
    return dialog.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  }, { timeout: 180_000, intervals: [1_000] }).toBe(true);
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(title);
  await dialog.getByRole('button', { name: action, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

async function restartAndContinue(page: Page, saved: SavedProfile): Promise<void> {
  // A full document navigation discards the open session and the in-memory flow.
  // Starting at / is essential: reopening the old /setup/invited URL skips the picker.
  await page.goto('/');
  const unfinished = page.locator('section[aria-labelledby="unfinished-title"]');
  await expect(unfinished.locator('li')).toHaveCount(1);
  await expect(unfinished.getByRole('button', { name: /^Remove / })).toBeVisible();
  expect(await profiles(page)).toEqual([saved]);
  await unfinished.getByRole('button', { name: 'Continue set-up for Sam', exact: true }).click();
  await expect(page).toHaveURL(/\/setup\/invited$/);
  await expect(page.getByRole('button', { name: 'Sign in with Signet', exact: true })).toHaveCount(0);
}

async function sharedProject(page: Page, title: string): Promise<string> {
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project', exact: true }).first().click();
  await page.getByLabel('Project title').fill(title);
  await page.locator('#pf-share').check();
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
  const url = new URL(page.url());
  expect(url.pathname).toMatch(/^\/plan\/project\/[0-9a-f]+$/);
  return url.pathname + url.search;
}

test.beforeAll(async () => { await harness.start(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });
test.afterAll(async () => { await harness.stop(); });

for (const restartAt of ['joinFound', 'joinWaiting'] as const) {
  test(`an invited adult restarts at ${restartAt}, continues the same profile and exchanges shared projects`, async ({ browser }) => {
    test.setTimeout(600_000);
    const relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls })]);
    const a = (await harness.openDevice(browser, 'resume-A')).page;
    await firstRun(a, { name: 'Rowan', family: true });
    await settings(a, 'storage');
    await a.getByRole('button', { name: 'Turn on sync', exact: true }).click();
    await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
    await a.getByRole('button', { name: 'Review change', exact: true }).click();
    await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync', exact: true }).click();
    await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible(SLOW);

    await settings(a, 'family');
    await a.getByRole('textbox', { name: 'Their Signet ID', exact: true }).fill(nip19.npubEncode(SAM));
    await a.locator('#guardian-name').fill('Sam');
    await a.getByRole('button', { name: 'Add guardian', exact: true }).click();
    await a.getByRole('dialog').getByRole('button', { name: 'Add guardian', exact: true }).click();
    const link = a.locator('input.invite-link');
    await expect(link).toBeVisible(SLOW);
    const invitation = await link.inputValue();
    await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === SAM))), SLOW).toBe(true);

    const opened = await harness.openDevice(browser, 'resume-B');
    const b = opened.page;
    await opened.context.addInitScript((seed: string) => { (globalThis as { __fathomTestPersonSeed?: string }).__fathomTestPersonSeed = seed; }, SAM_SEED);
    await b.goto('/setup');
    await b.getByRole('link', { name: "I've been invited", exact: true }).click();
    await b.getByRole('textbox', { name: 'Invitation link or code', exact: true }).fill(invitation);
    await b.getByRole('button', { name: 'Open the invitation', exact: true }).click();
    await b.getByRole('button', { name: 'Sign in with Signet', exact: true }).click();
    await expect(b.getByText('Rowan added you to their family. Join?', { exact: true })).toBeVisible(SLOW);
    const before = await profiles(b);
    expect(before).toHaveLength(1);
    const saved = before[0]!;
    expect(saved.person).toBe(SAM);
    expect(saved.state).toBe('joinFound');

    if (restartAt === 'joinFound') {
      await restartAndContinue(b, saved);
      await expect(b.getByText('Rowan added you to their family. Join?', { exact: true })).toBeVisible(SLOW);
    }
    await b.locator('input[name=style][value=journal]').check();
    // One Join submission only. A timeout is a failed run, never a retry cue.
    await b.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(b.getByText(/Waiting for the managing guardian to let you in/)).toBeVisible(SLOW);
    await expect.poll(async () => (await profiles(b))[0]?.state, SLOW).toBe('joinWaiting');
    const waiting = (await profiles(b))[0]!;
    expect({ ...waiting, state: saved.state }).toEqual(saved);

    if (restartAt === 'joinWaiting') {
      await restartAndContinue(b, waiting);
      await expect(b.getByText(/Waiting for the managing guardian to let you in/)).toBeVisible(SLOW);
      await expect(b.getByRole('button', { name: 'Join', exact: true })).toHaveCount(0);
    }
    await confirmWhenAsked(a, /^Let Sam join\?$/, 'Let them join');
    await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 240_000 });
    const completed = await profiles(b);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ id: saved.id, person: SAM, device: saved.device, state: 'done' });
    const samDevice = (await deviceKeys(b))[0]!;
    await confirmWhenAsked(a, /^List Sam's new device\?$/, 'List the device');
    await expect.poll(() => relays.some((relay) => relay.events().some((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === samDevice))), SLOW).toBe(true);
    for (const page of [a, b]) {
      await settings(page, 'family');
      await expect(page.locator('section[aria-labelledby="members-h"] li')).toHaveCount(2);
    }

    // A relay publication or an empty "waiting for keys" count cannot prove
    // receipt. Open the actual project on the other adult's device and read it.
    for (const [writer, reader, title] of [[a, b, 'Rowan shared after restart'], [b, a, 'Sam shared after restart']] as const) {
      const path = await sharedProject(writer, title);
      await syncNow(reader);
      await reader.goto(path);
      await expect(reader.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible(SLOW);
      await expect(reader.locator('a[href$="/edit"]')).toHaveCount(0);
    }
  });
}
