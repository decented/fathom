import { mkdirSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';

// Spec 05 §6 identity inbox (M4 task 5b review): one browser of a family in mode 2 on three fixture relays. The live lane holds device sockets on all three, so each
// identity read must wait for the pool's fourth slot in turn. Gift wraps to the person's identity sit only on relays 2 and 3: relay 2 has no NIP-77 (the inbox pages
// it), relay 3 has it (the inbox compares windowlessly and fetches by id, which also finds a wrap back-dated far below any paged window). Each must be read, on a
// connection that never authenticated, and kept in the browser's event store.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
const SLOW = { timeout: 90_000 };
// The one person the browser build's fake My Signet signs in as (fixtures/exports.ts, fixtures/sync-family.ts).
const PERSON = getPublicKey(sha256(new TextEncoder().encode('fathom test signer: the one person')));
// Device sockets answer AUTH: a wrap to a device key needs it to be sent or read; one to the identity needs it for neither, so an identity read is served unauthenticated.
const RELAY_AUTH = {
  events: (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags[0]?.[1] !== PERSON, giftWrapRecipients: false,
  req: (filters: { kinds?: number[]; '#p'?: string[] }[]) => filters.some((filter) => filter.kinds?.includes(1059) && !filter['#p']?.includes(PERSON)),
};

let origin: AppOriginFixture;
let relays: RelayFixture[] = [];
let context: BrowserContext, page: Page;
const problems: string[] = [];

/** A NIP-59 gift wrap to the person: a seal and an inner 4466 (a concern note, not handled yet: opened and settled unread), from a random device key. */
function wrapToPerson(createdAt: number) {
  const sender = generateSecretKey(), ephemeral = generateSecretKey();
  const inner = finalizeEvent({ kind: 4466, created_at: createdAt, tags: [['p', PERSON]], content: '{}' }, sender);
  const seal = finalizeEvent({ kind: 13, created_at: createdAt, tags: [], content: nip44.encrypt(JSON.stringify(inner), nip44.getConversationKey(sender, PERSON)) }, sender);
  return finalizeEvent({ kind: 1059, created_at: createdAt, tags: [['p', PERSON]], content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(ephemeral, PERSON)) }, ephemeral);
}
async function storedIds(): Promise<string[]> {
  return page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((value) => value.name ?? '').filter((name) => name.startsWith('fathom-') && name !== 'fathom-device');
    const all: string[] = [];
    for (const name of names) {
      const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
      try {
        if (!db.objectStoreNames.contains('events')) continue;
        all.push(...await new Promise<string[]>((done, fail) => { const request = db.transaction('events').objectStore('events').getAllKeys(); request.onsuccess = () => done(request.result as string[]); request.onerror = () => fail(request.error); }));
      } finally { db.close(); }
    }
    return all;
  });
}
/** Every read (REQ or NEG-OPEN) of the person's gift wraps that `relay` saw, with whether its connection had authenticated. */
const identityReads = (relay: RelayFixture) => relay.connections.flatMap((connection) => connection.reads
  .filter((read) => read.filters.some((filter) => filter.kinds?.includes(1059) && filter['#p']?.includes(PERSON)))
  .map((read) => ({ kind: read.kind, authenticated: connection.authenticated.size > 0 })));

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  origin = await createAppOrigin({ tls });
  relays = [await createRelay({ tls, auth: RELAY_AUTH }), await createRelay({ tls, auth: RELAY_AUTH, negentropy: false }), await createRelay({ tls, auth: RELAY_AUTH })];
  context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`console: ${message.text()}`); });
  const dir = tempDir('identity-inbox');
  mkdirSync(dir, { recursive: true });
  const fixture = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), otherDevice: getPublicKey(generateSecretKey()), facts: 1 });
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(fixture.path);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
});
test.afterAll(async () => {
  await context?.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await origin?.close();
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) console.log(`${info.title}: page problems so far\n${problems.join('\n') || '(none)'}`);
});

test('reads the person\'s gift wraps from every relay on the identity connection, paging one without NIP-77 and comparing one with it', async () => {
  test.setTimeout(240_000);
  const now = Math.floor(Date.now() / 1000);
  // Relay 2 (paged): a wrap back-dated within the window. Relay 3 (compared): one back-dated 40 days, as a held wrap published late would be.
  const paged = wrapToPerson(now - 3_600), late = wrapToPerson(now - 40 * 86_400);
  relays[1]!.inject(paged); relays[2]!.inject(late);
  expect(relays[0]!.events().some((event) => event.kind === 1059 && event.tags[0]?.[1] === PERSON)).toBe(false);
  // Sync now runs a catch-up pass, then an inbox pass (it also runs on its own after the start's catch-up). Because of this press, the flow proves that
  // at most two passes read every relay, not that the start-up pass alone does: a relay skipped in the first pass (wake budget spent, a slot really busy)
  // is slow, not lost, by design (spec 05 §6), and a test demanding no skip would flake on a legitimately busy slot.
  await page.goto('/settings/sync').catch(() => {});
  const syncNow = page.getByRole('button', { name: /Sync now/ });
  // Sync now is drawn a moment after the page loads, and the family's offer to list a new device may be open over it, so this waits for it rather than asking once whether it is there yet.
  await expect(async () => {
    const offer = page.getByRole('dialog');
    if (await offer.isVisible()) await offer.getByRole('button', { name: 'Cancel', exact: true }).click({ timeout: 2_000 });
    await syncNow.first().click({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await expect.poll(async () => { const ids = await storedIds(); return [ids.includes(paged.id), ids.includes(late.id)]; }, SLOW).toEqual([true, true]);
  // Every relay was read for the person's wraps, only ever on a connection that never authenticated: relay 2 refused the comparison and was paged; relay 3 compared.
  for (const relay of relays) expect(identityReads(relay).length).toBeGreaterThan(0);
  expect(relays.flatMap(identityReads).filter((read) => read.authenticated)).toEqual([]);
  expect(identityReads(relays[1]!).some((read) => read.kind === 'REQ')).toBe(true);
  expect(identityReads(relays[2]!).map((read) => read.kind)).toContain('NEG-OPEN');
  // The device's own wrap reads did authenticate (the live lane's device-wrap REQ), so the separation is real.
  expect(relays.some((relay) => relay.connections.some((connection) => connection.authenticated.size > 0))).toBe(true);
  expect(problems).toEqual([]);
});
