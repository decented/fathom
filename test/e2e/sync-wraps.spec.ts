import { mkdirSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { exportToFile, nav, pressRestoreIt, restoreOver } from './helpers';

// Spec 05 §5–6, M4 task 5: gift wraps over relays. Two browsers of one family on two fixture relays, mode 2 (set up as in sync-live.spec.ts). The managing guardian (A) changes the
// family record; its publish lane stages the record's envelopes and sends them, device-addressed ones on the device connection and the one to the person's identity on a separate
// unauthenticated connection; B's live lane receives the wrap addressed to its device key and opens it through the 1059 router, and B follows the new record.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
const SLOW = { timeout: 90_000 };
// The one person the browser build's fake My Signet signs in as (fixtures/exports.ts, fixtures/sync-family.ts).
const PERSON_SECRET = sha256(new TextEncoder().encode('fathom test signer: the one person'));
const PERSON = getPublicKey(PERSON_SECRET);
// Spec 05 §6: the relays ask every connection for AUTH and require it for a gift wrap to a device key, never for one to an identity. The device connection answers
// the challenge as the device; the identity connection never does, so an identity-addressed wrap sent there is accepted and one sent on the device connection would show.
const RELAY_AUTH = { events: (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags[0]?.[1] !== PERSON };

let origin: AppOriginFixture;
let relays: RelayFixture[] = [];
const contexts: BrowserContext[] = [];
let a: Page, b: Page, aDevice: string, bDevice: string, exportingDevice: string, configTier: string;
const problems: string[] = [];

async function openDevice(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`${name} console: ${message.text()}`); });
  return page;
}
async function openRestore(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
}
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
  await pressRestoreIt(page); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(page);
}
async function openMe(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/me"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Me', exact: true })).toBeVisible();
}
const memberRow = (page: Page, name: string) => page.locator('.me-person').filter({ has: page.getByText(name, { exact: true }) });
/** Gift wraps on every relay addressed to `recipient`, by id. */
const wrapsTo = (recipient: string): Set<string> => new Set(relays.flatMap((relay) => relay.events()
  .filter((event) => event.kind === 1059 && event.tags.length === 1 && event.tags[0]![0] === 'p' && event.tags[0]![1] === recipient).map((event) => event.id)));
const onEveryRelay = (id: string): boolean => relays.every((relay) => relay.events().some((event) => event.id === id));
/** Every relay connection a wrap arrived on (spec 05 §6 connection roles). */
const carriers = (id: string) => relays.flatMap((relay) => relay.connections.filter((connection) => connection.events.includes(id)));
/** Device-addressed wraps travel only on a connection that authenticated as one of the family's devices; identity-addressed ones only on a connection that never authenticated.
 * (Both browsers are the managing guardian's devices, so each also stages the record's envelope to its own device key.
 * The file's exporting device stays live, so wraps to its key are held to the same rule; only the two browsers may carry them.) */
function expectConnectionRoles(): void {
  const wrong: string[] = [];
  for (const recipient of [aDevice, bDevice, exportingDevice]) for (const id of wrapsTo(recipient)) for (const connection of carriers(id)) {
    const keys = [...connection.authenticated];
    if (keys.length !== 1 || ![aDevice, bDevice].includes(keys[0]!)) wrong.push(`device wrap ${id} on connection ${connection.id} authenticated as [${keys}]`);
  }
  expect(wrapsTo(PERSON).size).toBeGreaterThan(0);
  for (const id of wrapsTo(PERSON)) {
    if (!carriers(id).length) wrong.push(`identity wrap ${id} on no recorded connection`);
    for (const connection of carriers(id)) if (connection.authenticated.size) wrong.push(`identity wrap ${id} on connection ${connection.id} authenticated as [${[...connection.authenticated]}]`);
  }
  expect(wrong).toEqual([]);
}
/** The kind of the signed inner event of a wrap to the person's identity, opened with the person's key (a record envelope 4464, a root lock 4462). */
function innerKindToPerson(id: string): number {
  // wrapsTo collects the union: a newly observed wrap may reach either relay first.
  // Quorum checks stay at the call sites; decoding only needs the observed event.
  const wrap = relays.flatMap((relay) => relay.events()).find((event) => event.id === id);
  if (!wrap) throw new Error(`No observed identity wrap for ${id}`);
  const seal = JSON.parse(nip44.decrypt(wrap.content, nip44.getConversationKey(PERSON_SECRET, wrap.pubkey))) as { pubkey: string; content: string };
  return (JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(PERSON_SECRET, seal.pubkey))) as { kind: number }).kind;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(360_000);
  origin = await createAppOrigin({ tls });
  relays = [await createRelay({ tls, auth: RELAY_AUTH }), await createRelay({ tls, auth: RELAY_AUTH })];
  a = await openDevice(browser, 'A'); b = await openDevice(browser, 'B');
  await openRestore(a); await openRestore(b);
  const dir = tempDir('sync-wraps');
  mkdirSync(dir, { recursive: true });
  aDevice = await deviceKey(a); bDevice = await deviceKey(b);
  const fixture = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), listed: [{ device: aDevice, label: 'First browser' }, { device: bDevice, label: 'Second browser' }], facts: 1 });
  exportingDevice = fixture.exportingDevice;
  const seed = fixture.path; configTier = fixture.configTier;
  await restoreWith(a, seed);
  // The file binds and lists both browsers, so neither restore runs a recovery or asks about a device; B restores A's export.
  await restoreWith(b, await exportToFile(a, dir));
});
test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await origin?.close();
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) console.log(`${info.title}: page problems so far\n${problems.join('\n') || '(none)'}`);
});

test('a record change on the managing guardian\'s device reaches the other device as a gift wrap, and it follows the record', async () => {
  test.setTimeout(240_000);
  // Wraps to B's key are on the relays before any edit: let them land on both relays first, so only the edit's count as new below.
  await expect.poll(() => [...wrapsTo(bDevice)].filter(onEveryRelay).length, SLOW).toBeGreaterThan(0);
  let settled = -1;
  await expect.poll(async () => { const now = wrapsTo(bDevice).size + wrapsTo(PERSON).size, same = now === settled; settled = now; await a.waitForTimeout(1_000); return same; }, SLOW).toBe(true);
  const before = { device: wrapsTo(bDevice), identity: wrapsTo(PERSON) };
  await openMe(a);
  const row = memberRow(a, 'Sync Mum');
  await row.getByRole('button', { name: 'Name and colour', exact: true }).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Sync Mother');
  await row.getByRole('radio', { name: 'Orange', exact: true }).check();
  await row.getByRole('button', { name: 'Review changes' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Save name and colour' }).click();
  await expect(memberRow(a, 'Sync Mother')).toBeVisible();
  // A's publish lane sent a new envelope of the record to B's device key and one to the person's identity, each to both relays (no button pressed).
  await expect.poll(() => [...wrapsTo(bDevice)].filter((id) => !before.device.has(id) && onEveryRelay(id)).length, SLOW).toBeGreaterThan(0);
  await expect.poll(() => [...wrapsTo(PERSON)].filter((id) => !before.identity.has(id) && onEveryRelay(id)).length, SLOW).toBeGreaterThan(0);
  // B follows the new record.
  await openMe(b);
  await expect(memberRow(b, 'Sync Mother')).toBeVisible(SLOW);
  // B kept the wrap addressed to it (the live lane's wrap subscription, then the router).
  await expect.poll(async () => b.evaluate(async (wanted) => {
    const names = (await indexedDB.databases()).map((value) => value.name ?? '').filter((name) => name.startsWith('fathom-') && name !== 'fathom-device');
    for (const name of names) {
      const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
      try {
        if (!db.objectStoreNames.contains('events')) continue;
        const ids = await new Promise<string[]>((done, fail) => { const request = db.transaction('events').objectStore('events').getAllKeys(); request.onsuccess = () => done(request.result as string[]); request.onerror = () => fail(request.error); });
        if (wanted.some((id) => ids.includes(id))) return true;
      } finally { db.close(); }
    }
    return false;
  }, [...wrapsTo(bDevice)].filter((id) => !before.device.has(id))), SLOW).toBe(true);
  expect(problems.filter((problem) => problem.startsWith('B'))).toEqual([]);
  expectConnectionRoles();
});

/** The ids of the EVENT frames `relay` received, in arrival order, across all its connections. */
const arrivals = (relay: RelayFixture): string[] => relay.received.flatMap((text) => {
  try { const frame = JSON.parse(text) as unknown[]; return frame[0] === 'EVENT' && typeof (frame[1] as { id?: unknown })?.id === 'string' ? [(frame[1] as { id: string }).id] : []; } catch { return []; }
});

test('a re-root\'s identity root lock goes to the person\'s identity on the unauthenticated connection only, and reaches every relay before the successor note naming its root', async () => {
  test.setTimeout(240_000);
  const before = wrapsTo(PERSON);
  const already = new Set(relays.flatMap((relay) => relay.events().map((event) => event.id)));
  // A removes B: the person's vault is re-rooted, its new root locked to the person's identity (04 §3, §6) and the record re-signed.
  await nav(a, '/settings');
  await a.locator('a[href="/settings/devices"]').first().click();
  await expect(a.getByRole('heading', { level: 1, name: 'Devices', exact: true })).toBeVisible();
  const row = a.locator('li').filter({ has: a.getByText('Second browser', { exact: true }) });
  await row.getByRole('button', { name: 'Remove this device' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Remove it now' }).click(); // the question is there before all is read (02 §4)
  await expect(row.getByText('Removed', { exact: true })).toBeVisible({ timeout: 60_000 });
  const lockKind = 4462;
  await expect.poll(() => [...wrapsTo(PERSON)].filter((id) => !before.has(id) && onEveryRelay(id) && innerKindToPerson(id) === lockKind).length, SLOW).toBeGreaterThan(0);
  expectConnectionRoles();
  // Spec 04 §6 step 4, 05 §5: the successor note (a new 4460 under the config's tier) is published only once the new root's locks have reached quorum (both relays),
  // so on each relay the lock arrives first.
  const successors = (): string[] => [...new Set(relays.flatMap((relay) => relay.events()
    .filter((event) => event.kind === 4460 && !already.has(event.id) && event.tags[0]?.[0] === 'v' && event.tags[0]?.[1] === configTier).map((event) => event.id)))];
  await expect.poll(() => successors().filter(onEveryRelay).length, SLOW).toBeGreaterThan(0);
  const locks = [...wrapsTo(PERSON)].filter((id) => !before.has(id) && innerKindToPerson(id) === lockKind);
  for (const relay of relays) {
    const order = arrivals(relay), firstLock = Math.min(...locks.map((id) => order.indexOf(id)).filter((at) => at >= 0)), firstNote = Math.min(...successors().map((id) => order.indexOf(id)).filter((at) => at >= 0));
    expect(firstLock).toBeLessThan(firstNote);
  }
});
