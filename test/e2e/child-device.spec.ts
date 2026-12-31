import { mkdirSync } from 'node:fs';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import * as nip44 from 'nostr-tools/nip44';
import { getPublicKey } from 'nostr-tools/pure';
import { expectNoSeriousViolationsInBothSchemes } from './axe';
import { appOriginUse, type AppOriginFixture, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay, type RelayFixture, type RelayOptions } from './fixtures/relay';
import { makeChildFamilyFixture } from './fixtures/sync-family';
import { selfSignedTls } from './fixtures/tls';
import { nav, writeEntry, pressRestoreIt, restoreOver } from './helpers';
import { readFactHeader } from '../../src/lib/core/crypto/fact-cipher';

// Spec 01 §7, 02 §3, 04 §5, 06 §5 (a)/(e), 06 §6 (M4 task 10), a child's device set up by a guardian's camera over relays: device A is the managing guardian
// (restored from a file: a family in mode 2 on two fixture relays with one child, Sam, and an adult-only entry). A shows Sam's set-up code in Settings, Family;
// browser B (a fresh device: no sign-in, a child has no signer here) scans it, sends its hello to the code's relays; both show the same four words; A confirms,
// writes Sam's `device` fact and sends the setup data (facts, the record chain and epoch keys of Sam's `own` tier and A's `family` tier, never a root or an
// adult-only tier) over the same relays; B receives it, proves it, installs Sam's profile and opens in child mode. A lists B in the next record version. An
// entry Sam writes on B reaches A; nothing outside Sam's readers reaches B: B never reads A's `private` tier from the relays (every `#v` read needs AUTH here,
// so each read is tied to the device key that made it) and B never shows A's adult-only entries, the seeded one or one A writes live.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const tls = selfSignedTls();
let origin: AppOriginFixture;
const relays: RelayFixture[] = [];
const contexts: BrowserContext[] = [];
const problems: string[] = [];
/** What the removal scenario takes over from the set-up one (the tests run in order on the same devices and relays). */
let shared: { a: Page; b: Page; aDevice: string; bDevice: string; secret: Uint8Array; child: string; ownTier: string; familyTier: string } | null = null;

async function openSettings(page: Page, section: 'devices'): Promise<void> {
  await nav(page, '/settings');
  await expect(async () => {
    await page.getByRole('navigation', { name: 'Settings sections' }).locator(`a[href="/settings/${section}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/settings/${section}$`), { timeout: 3_000 });
  }).toPass({ timeout: 30_000 });
}

async function openDevice(browser: Browser, name: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
  page.on('console', (message) => { if (message.type() === 'error') problems.push(`${name} console: ${message.text()}`); });
  return { context, page };
}

/** B's camera: a canvas stream showing A's rendered setup code. */
async function cameraShowing(context: BrowserContext, png: Buffer): Promise<void> {
  await context.addInitScript((encoded: string) => {
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = document.createElement('canvas'); canvas.width = image.width * 2; canvas.height = image.height * 2;
      const drawing = canvas.getContext('2d')!;
      drawing.imageSmoothingEnabled = false; drawing.fillStyle = 'white'; drawing.fillRect(0, 0, canvas.width, canvas.height);
      drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
      const stream = canvas.captureStream(30);
      setInterval(() => { drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 1, 1); }, 50);
      return stream;
    } });
  }, png.toString('base64'));
}

/**
 * B's device key is made in the page from `crypto.getRandomValues`; every 32-byte draw is passed to the test (it survives the reload after install), so the
 * test can find the secret whose public key is B's and open every gift wrap addressed to B. No product hook.
 */
async function recordDraws(context: BrowserContext, draws: string[]): Promise<void> {
  await context.exposeFunction('recordDraw', (hex: string) => { draws.push(hex); });
  await context.addInitScript(() => {
    const original = crypto.getRandomValues.bind(crypto) as (array: unknown) => unknown;
    crypto.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
      const out = original(array) as T;
      if (array instanceof Uint8Array && array.length === 32) (window as unknown as { recordDraw(hex: string): void }).recordDraw(Array.from(array, (x) => x.toString(16).padStart(2, '0')).join(''));
      return out;
    }) as typeof crypto.getRandomValues;
  });
}

/** Opens a gift wrap addressed to `secret`'s key: the epoch delivery's tier ids, `record` for a record envelope, or `other` with the inner kind. */
function openWrap(secret: Uint8Array, wrap: { pubkey: string; content: string }): { kind: 'epochs'; tiers: string[] } | { kind: 'other'; inner: number } {
  const layer = (peer: string, content: string): string => nip44.decrypt(content, nip44.getConversationKey(secret, peer));
  const seal = JSON.parse(layer(wrap.pubkey, wrap.content)) as { pubkey: string; content: string };
  const inner = JSON.parse(layer(seal.pubkey, seal.content)) as { kind: number; pubkey: string; content: string };
  if (inner.kind !== 4462) return { kind: 'other', inner: inner.kind };
  const body = JSON.parse(layer(inner.pubkey, inner.content)) as { tiers: Record<string, unknown> };
  return { kind: 'epochs', tiers: Object.keys(body.tiers) };
}

/** The epoch ids an epoch delivery addressed to `secret`'s key carries (none for any other wrap). */
function epochIdsIn(secret: Uint8Array, wrap: { pubkey: string; content: string }): string[] {
  const layer = (peer: string, content: string): string => nip44.decrypt(content, nip44.getConversationKey(secret, peer));
  const seal = JSON.parse(layer(wrap.pubkey, wrap.content)) as { pubkey: string; content: string };
  const inner = JSON.parse(layer(seal.pubkey, seal.content)) as { kind: number; pubkey: string; content: string };
  if (inner.kind !== 4462) return [];
  const body = JSON.parse(layer(inner.pubkey, inner.content)) as { tiers: Record<string, Record<string, string>> };
  return Object.values(body.tiers).flatMap((keys) => Object.keys(keys));
}

async function deviceKeys(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done, fail) => { const request = indexedDB.open('fathom-device'); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
    try {
      return await new Promise<string[]>((done, fail) => {
        const request = db.transaction('profiles').objectStore('profiles').getAll();
        request.onsuccess = () => done((request.result as { device: string }[]).map((row) => row.device)); request.onerror = () => fail(request.error);
      });
    } finally { db.close(); }
  });
}

/** Every `#v` (fact) read needs AUTH, so the relay ties each read to the device key that made it; gift wraps need AUTH and go only to their recipient. */
const authRelay: Partial<RelayOptions> = { auth: { kinds: [4460, 1059], req: (filters) => filters.some((filter) => filter['#v'] !== undefined) } };

test.beforeAll(async () => { origin = await createAppOrigin({ tls }); });
test.afterAll(async () => {
  for (const context of contexts) await context.close().catch(() => {});
  for (const relay of relays) await relay.close().catch(() => {});
  await origin?.close();
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus) console.log(`${info.title}: page problems\n${problems.join('\n') || '(none)'}`);
});

/** The tier ids a device key read facts of (`#v`) on the relays, over every connection authenticated as it. */
const tiersRead = (key: string): Set<string> => new Set(relays.flatMap((relay) => relay.connections.filter((connection) => connection.authenticated.has(key))
  .flatMap((connection) => connection.reads.flatMap((read) => read.filters.flatMap((filter) => filter['#v'] ?? [])))));

/** Spec 05 §2, 16 §2 and §3: the relays see only facts (4460), gift wraps (1059), deletions (5) and a guardian's notices of removals (4470, 02 §4; the restore removes the old device), and of those the child's device signs only facts and deletions. */
function expectOnlyFathomKinds(childDevice: string): void {
  for (const relay of relays) {
    const events = relay.events(), own = events.filter((event) => event.pubkey === childDevice);
    expect(events.filter((event) => ![4460, 1059, 5, 4470].includes(event.kind)).map((event) => event.kind)).toEqual([]);
    expect(own.some((event) => event.kind === 4460)).toBe(true);
    expect(own.filter((event) => ![4460, 5].includes(event.kind)).map((event) => event.kind)).toEqual([]);
  }
}

test('a guardian sets up a child\'s device over relays: the child\'s entries reach the guardian, nothing adult-only reaches the child', async ({ browser }) => {
  test.setTimeout(480_000);
  relays.push(await createRelay({ tls, ...authRelay }), await createRelay({ tls, ...authRelay }));
  const { page: a } = await openDevice(browser, 'A');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('child-device');
  mkdirSync(dir, { recursive: true });
  const family = await makeChildFamilyFixture(dir, 'family.fathom', { relays: relays.map((relay) => relay.endpoint) });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(family.path);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(a); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(a);
  const aDevice = (await deviceKeys(a))[0]!;

  // A shows Sam's set-up code (Settings, Family).
  await nav(a, '/settings');
  await a.locator('a[href="/settings/family"]').first().click();
  await a.getByRole('link', { name: 'Set up Sam’s device', exact: true }).click();
  // Spec 16 §9: the guardian's pages for a child's device and the child device's pages, in light and dark.
  await expect(a.getByRole('heading', { level: 1, name: 'Set up Sam’s device' })).toBeVisible();
  await expectNoSeriousViolationsInBothSchemes(a, 'Settings/child-device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  await expect(a.locator('svg.qr')).toBeVisible({ timeout: 60_000 });
  await expectNoSeriousViolationsInBothSchemes(a, 'Settings/child-device-setup, the code to scan');
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });

  // B scans it: no sign-in; its hello reaches the relays on its own and both screens show the same words.
  const { context: bContext, page: b } = await openDevice(browser, 'B');
  const draws: string[] = [];
  await recordDraws(bContext, draws);
  await cameraShowing(bContext, code);
  await b.goto('/setup');
  await b.getByRole('link', { name: 'Set this up as a child\'s device', exact: true }).click();
  await expect(b.getByRole('heading', { level: 1, name: 'Set this up as a child’s device' })).toBeVisible();
  await expectNoSeriousViolationsInBothSchemes(b, 'a child\'s device, before scanning');
  await b.getByRole('button', { name: 'Scan the guardian’s code', exact: true }).click();
  const words = b.locator('#target-words');
  await expect(words).toBeVisible({ timeout: 60_000 });
  await expectNoSeriousViolationsInBothSchemes(b, 'a child\'s device, the words to compare');
  const targetWords = (await words.textContent())!.trim();
  expect(targetWords.split(' ')).toHaveLength(4);
  await expect(a.locator('#source-words')).toHaveText(targetWords, { timeout: 60_000 });

  // A confirms: Sam's device fact, then the setup data over the relays.
  await a.getByRole('button', { name: 'The words match — set up this device', exact: true }).click();
  await expect(a.locator('#child-device-setup-delivery')).toHaveText('The setup data is sent. Sam’s device can finish now.', { timeout: 120_000 });

  // B receives it, proves it, installs Sam's profile and opens in child mode.
  await b.getByRole('button', { name: 'Receive setup data', exact: true }).click();
  await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 180_000 });
  const bDevice = (await deviceKeys(b))[0]!;
  expect(bDevice).not.toBe(aDevice);

  // A, back on its ordinary screens, lists B in the next record version (it manages the family); its lanes then send B that version and A's family-tier
  // epochs (04 §5) as wraps to B's key, which B's receiver takes (no page problem below).
  const wrapsToB = (): number => Math.min(...relays.map((relay) => relay.events().filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === bDevice)).length));
  const packetWraps = wrapsToB();
  await a.getByRole('button', { name: 'Back', exact: true }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'List the device' }).click({ timeout: 60_000 });
  await expect(a.getByRole('dialog')).toHaveCount(0);
  await expect.poll(wrapsToB, { timeout: 120_000 }).toBeGreaterThan(packetWraps);

  // An entry Sam writes on B reaches A (A switches to Sam's space).
  await writeEntry(b, { title: 'Sam wrote this', text: 'On my own device.' });
  await nav(a, '/log');
  await a.getByRole('button', { name: /Choose whose space to show$/ }).click();
  await a.locator('#person-menu').getByRole('button', { name: 'Sam', exact: true }).click();
  await expect(a.getByRole('link', { name: /Sam wrote this/ })).toBeVisible({ timeout: 180_000 });

  // A writes an adult-only entry; nothing outside Sam's readers reaches B: B reads facts only of Sam's `own` tier and the guardians' `family` tiers, never A's
  // `private` tier, and shows neither adult-only entry.
  await a.getByRole('button', { name: /Choose whose space to show$/ }).click();
  await a.locator('#person-menu').getByRole('button', { name: /^Sync Mum/ }).click();
  await writeEntry(a, { title: 'Adult-only live', text: 'Only the guardian reads this.' });
  await nav(b, '/log');
  await expect(b.getByRole('link', { name: /Sam wrote this/ })).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.pubkey === aDevice && event.tags.some((tag) => tag[0] === 'v' && tag[1] === family.privateTier)
    && event.created_at >= Math.floor(Date.now() / 1000) - 600)), { timeout: 60_000 }).toBe(true);
  const read = tiersRead(bDevice);
  expect(read.has(family.ownTier)).toBe(true);
  expect(read.has(family.privateTier)).toBe(false);
  // After a reload (the log again, from this device's own store and the relays).
  await b.reload();
  await expect(b.getByRole('link', { name: /Sam wrote this/ })).toBeVisible({ timeout: 120_000 });
  await expect(b.getByText(/Adult-only/)).toHaveCount(0);
  expect(tiersRead(bDevice).has(family.privateTier)).toBe(false);

  // Every gift wrap on the relays addressed to B, opened with B's own device key: the epoch deliveries name only Sam's `own` tier and A's `family` tier (the
  // fixture has no audience tier with Sam); the rest are record envelopes (4464) and the setup index (4467). Nothing else was ever addressed to B.
  const secretHex = draws.find((hex) => getPublicKey(Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16))) === bDevice);
  expect(secretHex).toBeDefined();
  const secret = Uint8Array.from(secretHex!.match(/../g)!, (x) => parseInt(x, 16));
  const toB = new Map(relays.flatMap((relay) => relay.events()).filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === bDevice)).map((event) => [event.id, event]));
  const opened = [...toB.values()].map((event) => openWrap(secret, event));
  const tiers = new Set(opened.flatMap((value) => value.kind === 'epochs' ? value.tiers : []));
  expect([...tiers].sort()).toEqual([family.ownTier, family.familyTier].sort());
  expect(opened.filter((value) => value.kind === 'other').every((value) => value.kind === 'other' && [4464, 4467].includes(value.inner))).toBe(true);
  expect(opened.filter((value) => value.kind === 'epochs').length).toBeGreaterThan(0);
  // The entry Sam wrote reached A over one relay at least; both hold it before the kinds are judged.
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.pubkey === bDevice)), { timeout: 60_000 }).toBe(true);
  expectOnlyFathomKinds(bDevice);
  shared = { a, b, aDevice, bDevice, secret, child: family.child, ownTier: family.ownTier, familyTier: family.familyTier };
  expect(problems.filter((problem) => !/net::ERR|Failed to load resource|WebSocket is already in CLOSING or CLOSED state/.test(problem))).toEqual([]);
});

// Spec 02 §4, 04 §6 (M4 task 10): A removes Sam's device B in Settings, Devices. Once the removal's batch is signed, A moves Sam's `own` tier and its own
// `family` tier to their next epoch (`e2-…`); what A saves from then on is sealed under them. B never gets the new keys: no wrap addressed to B ever carries
// an epoch of the rotation. (A child's device has no Sync panel to show what it cannot open; the unit tests show the remaining devices get the new epochs.)
test('removing Sam\'s device: the child\'s and the guardian\'s tiers move to a new epoch that never reaches the removed device', async () => {
  test.setTimeout(300_000);
  expect(shared).not.toBeNull();
  const { a, b, aDevice, bDevice, secret, child, ownTier, familyTier } = shared!;
  problems.length = 0;
  await openSettings(a, 'devices');
  const sam = a.locator(`section[aria-labelledby="dev-${child}"]`);
  const row = sam.locator('li').filter({ has: a.getByRole('button', { name: 'Remove this device' }) });
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Remove this device' }).click();
  await expect(a.getByRole('dialog').getByRole('heading', { name: 'Remove Sam’s device?' })).toBeVisible();
  await a.getByRole('dialog').getByRole('button', { name: 'Remove it now' }).click(); // the question is there before all is read (02 §4)
  await expect(sam.locator('li').filter({ has: a.getByText('Removed', { exact: true }) })).toHaveCount(1, { timeout: 90_000 });

  // A's own later facts in its `family` tier (its batches) are sealed under the new epoch: the rotation happened and reached the relays.
  const rotated = (): boolean => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.pubkey === aDevice
    && event.tags.some((tag) => tag[0] === 'v' && tag[1] === familyTier) && readFactHeader(event.content).epochId.startsWith('e2-')));
  await expect.poll(rotated, { timeout: 120_000 }).toBe(true);
  // A's lanes have had time to stage and send their fan-out of the new epochs; none of it, nor anything else after the rotation, is addressed to B.
  await a.waitForTimeout(15_000);
  const toB = new Map(relays.flatMap((relay) => relay.events()).filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === bDevice)).map((event) => [event.id, event]));
  const epochs = [...toB.values()].map((event) => openWrap(secret, event)).flatMap((value) => value.kind === 'epochs' ? value.tiers : []);
  expect(epochs.every((tier) => tier === ownTier || tier === familyTier)).toBe(true);
  const newEpochs = [...toB.values()].flatMap((event) => epochIdsIn(secret, event)).filter((epoch) => epoch.startsWith('e2-'));
  expect(newEpochs).toEqual([]);
  expectOnlyFathomKinds(bDevice);
  expect(problems.filter((problem) => !/net::ERR|Failed to load resource|WebSocket is already in CLOSING or CLOSED state/.test(problem))).toEqual([]);
});
