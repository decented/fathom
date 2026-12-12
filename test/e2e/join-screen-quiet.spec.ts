import { sha256 } from '@noble/hashes/sha2.js';
import { expect, type Page, test } from '@playwright/test';
import * as nip19 from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import type { ProfileRow } from '../../src/lib/app/profiles';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay } from './fixtures/relay';
import { createHarness } from './fixtures/two-device';
import { firstRun, nav } from './helpers';

// Phone finding, 9 November 2026 (docs/join-diagnostics.md): on the join screen at
// joinFound the screen's own refresh re-ran on every snapshot it caused, reading the
// device registry and the key store without end, so the Android key store's Web Lock
// queue grew until Join stalled at its answers write. Here, in a browser with real
// IndexedDB and local relay/signer stand-ins, the screen must stay quiet while
// nobody touches it, at first arrival and after a document restart, and one Join
// press must still move the saved join on. It does not model the Android key store,
// its native lock hold or phone timings.
test.use(appOriginUse);
const harness = createHarness();
const SLOW = { timeout: 120_000 };
const QUIET_MS = 5_000;
// Legitimate reads in a quiet 5 s: the screen's 15 s check-again timer and the
// controller's refresh on a real session-state change, each a few registry reads.
// The loop this guards against made thousands.
const MOST_PROFILE_READS = 20;
const MOST_KEYSTORE_LOCKS = 20;
const SAM_SEED = 'quiet join screen adult';
const SAM = getPublicKey(sha256(new TextEncoder().encode(`fathom test signer: ${SAM_SEED}`)));

interface Counts { profiles: number; keystoreLocks: number }

/** Counts, in the page itself, reads of the device registry's `profiles` store and requests for a key-store Web Lock. */
function installCounters(): void {
  const counts: Counts = { profiles: 0, keystoreLocks: 0 };
  (globalThis as { __fathomJoinQuiet?: Counts }).__fathomJoinQuiet = counts;
  const getAll = IDBObjectStore.prototype.getAll;
  IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
    if (this.name === 'profiles' && this.transaction.db.name === 'fathom-device') counts.profiles++;
    return getAll.apply(this, args);
  } as IDBObjectStore['getAll'];
  const locks = navigator.locks;
  if (locks) {
    const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>;
    (locks as unknown as { request: (...args: unknown[]) => Promise<unknown> }).request = (...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].startsWith('fathom-keystore-')) counts.keystoreLocks++;
      return request(...args);
    };
  }
}

const counts = (page: Page): Promise<Counts> => page.evaluate(() => ({ ...(globalThis as unknown as { __fathomJoinQuiet: Counts }).__fathomJoinQuiet }));

/** Read public registry metadata only; never seed or repair a join in this test. */
async function profiles(page: Page): Promise<{ id: string; state: unknown }[]> {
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
      return rows.map((row) => ({ id: row.id, state: row.setup?.['state'] ?? null }));
    } finally { db.close(); }
  });
}

async function settings(page: Page, section: 'storage' | 'family'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}

/** No input for QUIET_MS on the join question: the screen reads the registry and the key store only a bounded number of times. */
async function expectQuiet(page: Page, when: string): Promise<void> {
  const question = page.getByText('Rowan added you to their family. Join?', { exact: true });
  await expect(question).toBeVisible(SLOW);
  const before = await counts(page);
  await page.waitForTimeout(QUIET_MS);
  const after = await counts(page);
  const profileReads = after.profiles - before.profiles, keystoreLocks = after.keystoreLocks - before.keystoreLocks;
  test.info().annotations.push({ type: 'quiet join screen', description: `${when}: ${profileReads} profiles reads, ${keystoreLocks} key-store lock requests in ${QUIET_MS} ms` });
  expect.soft(profileReads, `${when}: profiles reads in ${QUIET_MS} ms with no input`).toBeLessThanOrEqual(MOST_PROFILE_READS);
  expect.soft(keystoreLocks, `${when}: key-store lock requests in ${QUIET_MS} ms with no input`).toBeLessThanOrEqual(MOST_KEYSTORE_LOCKS);
  await expect(question).toBeVisible();
}

test.beforeAll(async () => { await harness.start(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });
test.afterAll(async () => { await harness.stop(); });

test('the join screen at joinFound stays quiet with no input, and one Join press moves the saved join on', async ({ browser }) => {
  test.setTimeout(600_000);
  const relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls })]);
  const a = (await harness.openDevice(browser, 'quiet-A')).page;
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

  const opened = await harness.openDevice(browser, 'quiet-B');
  const b = opened.page;
  await opened.context.addInitScript((seed: string) => { (globalThis as { __fathomTestPersonSeed?: string }).__fathomTestPersonSeed = seed; }, SAM_SEED);
  await opened.context.addInitScript(installCounters);
  await b.goto('/setup');
  await b.getByRole('link', { name: "I've been invited", exact: true }).click();
  await b.getByRole('textbox', { name: 'Invitation link or code', exact: true }).fill(invitation);
  await b.getByRole('button', { name: 'Open the invitation', exact: true }).click();
  await b.getByRole('button', { name: 'Sign in with Signet', exact: true }).click();
  await expect(b.getByText('Rowan added you to their family. Join?', { exact: true })).toBeVisible(SLOW);
  const saved = await profiles(b);
  expect(saved).toHaveLength(1);
  expect(saved[0]!.state).toBe('joinFound');
  await expectQuiet(b, 'first arrival at joinFound');

  // The phone's case: the saved join reopened from the picker after a document restart.
  await b.goto('/');
  const unfinished = b.locator('section[aria-labelledby="unfinished-title"]');
  await expect(unfinished.locator('li')).toHaveCount(1);
  await unfinished.getByRole('button', { name: 'Continue set-up for Sam', exact: true }).click();
  await expect(b).toHaveURL(/\/setup\/invited$/);
  await expectQuiet(b, 'saved joinFound after a restart');

  await b.locator('input[name=style][value=journal]').check();
  // One Join submission only. A timeout is a failed run, never a retry cue.
  await b.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(b.getByText(/Waiting for the managing guardian to let you in/)).toBeVisible(SLOW);
  await expect.poll(async () => (await profiles(b))[0]?.state, SLOW).toBe('joinWaiting');
  expect((await profiles(b))[0]!.id).toBe(saved[0]!.id);
});
