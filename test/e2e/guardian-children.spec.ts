import { sha256 } from '@noble/hashes/sha2.js';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import * as nip19 from 'nostr-tools/nip19';
import * as nip44 from 'nostr-tools/nip44';
import { getPublicKey } from 'nostr-tools/pure';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { cameraShowing, createHarness, deviceKeys } from './fixtures/two-device';
import { firstRun, nav, writeEntry } from './helpers';

// Spec 01 §6 steps 2-3, 01 §7, 04 §3, §5, 06 §6 (M4 task 11c part 3): adding a guardian to a family that already has a child. Rowan (A, the managing guardian)
// adds a child, Sam, and sets up Sam's own device (C1) by camera; Sam writes an entry there. Rowan then adds Bea as a guardian: Sam's Signet signs Sam's guardian
// link to Bea, one record version names Bea and the link, and Sam's root is locked to Bea's identity. Bea joins from the invitation; Bea's device opens that lock
// (its identity inbox), reads Sam's entry, and delivers its own `family` tier to Sam's device; and Bea, not managing, sets up a second device of Sam's (C2) by
// camera, which reads what Sam wrote with the keys Bea's device gave it, and which Rowan lists.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const SLOW = { timeout: 120_000 };
const BEA_SEED = 'second adult';
const BEA = getPublicKey(sha256(new TextEncoder().encode(`fathom test signer: ${BEA_SEED}`)));
let relays: RelayFixture[] = [];
let a: Page, b: Page | undefined, c1: Page | undefined, c2: Page | undefined;
let c1Secret: Uint8Array | null = null;
/** What the polls saw, printed when a test fails. */
const trail: string[] = [];

async function openSettings(page: Page, section: 'storage' | 'family' | 'devices' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
/** Runs the device's catch-up and identity inbox now (the same pass the lane runs every five minutes). */
async function syncNow(page: Page): Promise<void> {
  await page.locator('nav[aria-label="Main navigation"] a[href="/settings"]').first().click({ timeout: 10_000 });
  await page.locator('a[href="/settings/sync"]').first().click({ timeout: 10_000 });
  await expect(page).toHaveURL(/\/settings\/sync$/);
  const button = page.getByRole('button', { name: 'Sync now', exact: true });
  await expect(button).toBeEnabled(SLOW);
  // Bounded like the clicks above: a question can open while this step runs, and its modal dialog then covers the button, so an unbounded click would retry
  // until the caller's poll ran out without that poll ever looking for the dialog (`confirmWhenAsked`).
  await button.click({ timeout: 10_000 });
}
/** Presses Sync now until `dialog` shows (each press is one catch-up and inbox pass), then answers it. */
async function confirmWhenAsked(page: Page, title: RegExp, action: string): Promise<void> {
  const dialog = page.getByRole('dialog');
  await expect.poll(async () => {
    if (await dialog.isVisible()) return true;
    await syncNow(page).catch(() => undefined);
    return dialog.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  }, { timeout: 240_000, intervals: [1_000] }).toBe(true);
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(title);
  await dialog.getByRole('button', { name: action }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
async function sharedProject(page: Page, title: string): Promise<void> {
  await nav(page, '/plan');
  // The person's own space (a guardian may be showing a child's).
  await page.getByRole('button', { name: /Choose whose space to show$/ }).click();
  await page.locator('#person-menu').getByRole('button', { name: /\(you\)/ }).click();
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill(title);
  await page.locator('#pf-share').check();
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}
/** Shows Sam's space in the log (a guardian's person switcher). */
async function showSam(page: Page): Promise<void> {
  await page.locator('nav[aria-label="Main navigation"] a[href="/log"]').first().click({ timeout: 10_000 });
  await expect(page).toHaveURL(/\/log(\?.*)?$/);
  await page.getByRole('button', { name: /Choose whose space to show$/ }).click({ timeout: 10_000 });
  await page.locator('#person-menu').getByRole('button', { name: 'Sam', exact: true }).click({ timeout: 10_000 });
}

/** A child's device key is made in the page from `crypto.getRandomValues`; every 32-byte draw is passed to the test, so it can open wraps addressed to it. */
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
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!, (x) => parseInt(x, 16));
/** Opens a gift wrap addressed to `secret`'s key: the inner event's author and, for an epoch delivery, the tier ids it carries. */
function openWrap(secret: Uint8Array, wrap: { pubkey: string; content: string }): { from: string; kind: number; tiers: string[] } {
  const layer = (peer: string, content: string): string => nip44.decrypt(content, nip44.getConversationKey(secret, peer));
  const seal = JSON.parse(layer(wrap.pubkey, wrap.content)) as { pubkey: string; content: string };
  const inner = JSON.parse(layer(seal.pubkey, seal.content)) as { kind: number; pubkey: string; content: string };
  if (inner.kind !== 4462) return { from: inner.pubkey, kind: inner.kind, tiers: [] };
  const body = JSON.parse(layer(inner.pubkey, inner.content)) as { tiers?: Record<string, unknown> };
  return { from: inner.pubkey, kind: inner.kind, tiers: Object.keys(body.tiers ?? {}) };
}

/** A child's device set up by `guardian`'s camera code (Settings, Family): returns the new device's page, its key and its secret. */
async function childDeviceByCamera(browser: import('@playwright/test').Browser, guardian: Page, name: string): Promise<{ page: Page; key: string; secret: Uint8Array }> {
  await openSettings(guardian, 'family');
  await guardian.getByRole('link', { name: 'Set up Sam’s device', exact: true }).click();
  await guardian.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const code = await guardian.locator('svg.qr').screenshot({ timeout: 60_000 });
  const { context, page } = await harness.openDevice(browser, name);
  const draws: string[] = [];
  await recordDraws(context, draws);
  await cameraShowing(context, code);
  await page.goto('/setup');
  await page.getByRole('link', { name: 'Set this up as a child\'s device', exact: true }).click();
  await page.getByRole('button', { name: 'Scan the guardian’s code', exact: true }).click();
  const words = page.locator('#target-words');
  await expect(words).toBeVisible({ timeout: 60_000 });
  await expect(guardian.locator('#source-words')).toHaveText((await words.textContent())!.trim(), { timeout: 60_000 });
  await guardian.getByRole('button', { name: 'The words match — set up this device', exact: true }).click();
  await expect(guardian.locator('#child-device-setup-delivery')).toHaveText('The setup data is sent. Sam’s device can finish now.', { timeout: 120_000 });
  await page.getByRole('button', { name: 'Receive setup data', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 180_000 });
  const key = (await deviceKeys(page))[0]!;
  const secretHex = draws.find((hex) => getPublicKey(hexBytes(hex)) === key);
  expect(secretHex).toBeDefined();
  await guardian.getByRole('button', { name: 'Back', exact: true }).click();
  return { page, key, secret: hexBytes(secretHex!) };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  await harness.start();
  relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls })]);
  a = (await harness.openDevice(browser, 'A')).page;
  await firstRun(a, { name: 'Rowan', family: true });
  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await a.getByRole('button', { name: 'Review change' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
});
test.afterEach(async ({}, info) => {
  await harness.report(info);
  if (info.status === info.expectedStatus) return;
  console.log(trail.join('\n'));
  console.log(`wraps to Bea's identity per relay: ${relays.map((relay) => relay.events().filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === BEA)).length).join(', ')}`);
  for (const [name, page] of [['A', a], ['B', b], ['C1', c1], ['C2', c2]] as const) {
    if (!page) continue;
    try { console.log(`${name} at ${page.url()}:\n${await page.locator('main').innerText({ timeout: 5_000 })}`); } catch (error) { console.log(`${name} page unreadable: ${String(error)}`); }
  }
  relays.forEach((relay, index) => console.log(`relay ${index}: ${JSON.stringify(Object.entries(relay.events().reduce<Record<number, number>>((count, event) => ({ ...count, [event.kind]: (count[event.kind] ?? 0) + 1 }), {})))}`));
});
test.afterAll(async () => { await harness.stop(); });

test('Rowan adds Sam and sets up Sam\'s own device by camera; Sam writes an entry there', async ({ browser }) => {
  test.setTimeout(600_000);
  await openSettings(a, 'family');
  await a.evaluate(() => { (globalThis as unknown as { __fathomTestSigner: { approveAfterMs: number } }).__fathomTestSigner.approveAfterMs = 300; });
  await a.locator('#child-name').fill('Sam');
  await a.locator('#child-birth').fill('2016-04');
  // Sam has their own device: no profile on Rowan's.
  await a.getByRole('checkbox', { name: /Make a profile for them on this device now/ }).uncheck();
  await a.getByRole('button', { name: 'Add child' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Add Sam', exact: true }).click();
  await expect(a.locator('section[aria-labelledby="members-h"] li').filter({ hasText: 'Sam' })).toHaveCount(1, SLOW);
  await expect(a.getByRole('link', { name: 'Set up Sam’s device', exact: true })).toBeVisible(SLOW);

  const set = await childDeviceByCamera(browser, a, 'C1');
  c1 = set.page; c1Secret = set.secret;
  // Rowan manages the family: it lists the device in the next record version.
  await a.getByRole('dialog').getByRole('button', { name: 'List the device' }).click({ timeout: 60_000 });
  await expect(a.getByRole('dialog')).toHaveCount(0);
  await writeEntry(c1, { title: 'Sam wrote this', text: 'On my own device.' });
  await showSam(a);
  // A remote child's device is not a second local profile.
  await expect(a.getByRole('button', { name: 'Hand over', exact: true })).toHaveCount(0);
  await expect(a.getByRole('link', { name: /Sam wrote this/ })).toBeVisible({ timeout: 180_000 });
});

test('Rowan adds Bea as a guardian: Sam\'s Signet accepts Bea, and the invitation follows', async () => {
  test.setTimeout(300_000);
  await openSettings(a, 'family');
  // Sam's Signet is the persona this page paired first (adding Sam).
  await a.evaluate(() => { (globalThis as unknown as { __fathomTestSigner: { nextChild?: number; approveAfterMs: number } }).__fathomTestSigner.nextChild = 0; });
  await a.getByRole('textbox', { name: 'Their Signet ID' }).fill(nip19.npubEncode(BEA));
  await a.locator('#guardian-name').fill('Bea');
  await a.getByRole('button', { name: 'Add guardian', exact: true }).click();
  const dialog = a.getByRole('dialog');
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText('Add Bea as a guardian?');
  await expect(dialog.getByText(/Bea will also be a guardian of Sam\./)).toBeVisible();
  await dialog.getByRole('button', { name: 'Add guardian' }).click();
  const link = a.locator('input.invite-link');
  await expect(link).toBeVisible(SLOW);
  await expect(a.getByRole('dialog')).toHaveCount(0, SLOW);
  // The record's versions reach the relays as wraps to Bea's key (the chain copies, 01 §3). Sam's root, locked to Bea's identity, is held until the record lists
  // Bea's vault (a lock reaching a joiner earlier would stand in their vault rule, 04 §3).
  const toBea = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === BEA);
  await expect.poll(() => Math.min(...relays.map((relay) => relay.events().filter(toBea).length)), SLOW).toBeGreaterThanOrEqual(2);
});

test('Bea joins, opens Sam\'s root from the lock to their identity, reads Sam\'s entry, and delivers their family tier to Sam\'s device', async ({ browser }) => {
  test.setTimeout(900_000);
  await openSettings(a, 'family');
  const invitation = await a.locator('input.invite-link').inputValue();
  const opened = await harness.openDevice(browser, 'B');
  b = opened.page;
  await opened.context.addInitScript((seed: string) => { (globalThis as { __fathomTestPersonSeed?: string }).__fathomTestPersonSeed = seed; }, BEA_SEED);
  await b.goto(new URL(invitation).pathname + new URL(invitation).hash);
  await b.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(b.getByText('Rowan added you to their family. Join?')).toBeVisible(SLOW);
  await b.locator('input[name=style][value=journal]').check();
  await b.getByRole('button', { name: 'Join', exact: true }).click();
  await confirmWhenAsked(a, /^Let Bea join\?$/, 'Let them join');
  await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 240_000 });
  const beaDevice = (await deviceKeys(b))[0]!;
  await confirmWhenAsked(a, /^List Bea's new device\?$/, 'List the device');

  // Bea's identity inbox opens Sam's root lock once Rowan's device binding is readable there (Rowan's family tier, delivered to Bea's listed device); a first
  // try before that backs off, and is released for the next pass once that binding arrives (05 §6), not after the 5-minute back-off. Then Sam's entry shows in
  // Sam's space on Bea's device.
  const started = Date.now();
  await expect.poll(async () => {
    await syncNow(b!).catch(() => undefined);
    await b!.waitForTimeout(3_000);
    const panel = (await b!.locator('main').innerText({ timeout: 10_000 }).catch(() => '')).replace(/\s+/g, ' ');
    trail.push(`${Math.round((Date.now() - started) / 1000)}s B sync: ${/\d+ waiting for keys/.exec(panel)?.[0] ?? 'none waiting'}; ${/Opening messages[^.]*/.exec(panel)?.[0] ?? ''}; ${panel.slice(panel.indexOf('Relays and media'), panel.indexOf('Relays and media') + 400)}`);
    await showSam(b!).catch(async (error) => { trail.push(`showSam: ${String(error).slice(0, 300)} menu: ${(await b!.locator('#person-menu').innerText({ timeout: 2_000 }).catch(() => 'none')).replace(/\s+/g, ' ')}`); });
    trail.push(`log: ${(await b!.locator('main').innerText({ timeout: 5_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(-300)}`);
    return b!.getByRole('link', { name: /Sam wrote this/ }).isVisible({ timeout: 10_000 }).catch(() => false);
  }, { timeout: 720_000, intervals: [5_000] }).toBe(true);
  console.log(`Bea's device read Sam's entry ${Math.round((Date.now() - started) / 1000)} s after Bea's device was listed`);

  // Bea writes a shared project (Bea's family tier); Bea's device delivers that tier's epochs to Sam's device (04 §5: every guardian's family-tier fan-out
  // includes the children's devices), wrapped to Sam's device key and sent from Bea's device.
  await sharedProject(b, 'Garden from Bea');
  const c1Key = c1 ? (await deviceKeys(c1))[0]! : null;
  const fromBea = (): number => relays.flatMap((relay) => relay.events())
    .filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === (c1Key ?? '')))
    .map((event) => { try { return openWrap(c1Secret!, event); } catch { return null; } })
    .filter((value) => value !== null && value.from === beaDevice && value.kind === 4462 && value.tiers.length > 0).length;
  await expect.poll(async () => { await syncNow(b!).catch(() => undefined); return fromBea(); }, { timeout: 300_000, intervals: [5_000] }).toBeGreaterThan(0);
});

test('Bea, not managing, sets up a second device of Sam\'s by camera: it reads Sam\'s entry with the keys Bea\'s device gave it, and Rowan lists it', async ({ browser }) => {
  test.setTimeout(600_000);
  const set = await childDeviceByCamera(browser, b!, 'C2');
  c2 = set.page;
  // Bea does not sign record versions: Rowan's device sees the new device bound to Sam (its `device` fact in Sam's vault) and asks to list it.
  // Keys and reading go to listed devices only, so Sam's earlier entry comes after that yes.
  await confirmWhenAsked(a, /new device\?$/, 'List the device');
  await nav(c2, '/log');
  await expect(c2.getByRole('link', { name: /Sam wrote this/ })).toBeVisible({ timeout: 180_000 });
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('with both guardians present, the checked add-child option creates a local profile that survives reopening', async () => {
  test.setTimeout(180_000);
  await openSettings(a, 'family');
  const localProfile = a.getByRole('checkbox', { name: /Make a profile for them on this device now/ });
  await expect(localProfile).toBeChecked();
  await a.locator('#child-name').fill('Ada');
  await a.locator('#child-birth').fill('2018-03');
  await a.getByRole('button', { name: 'Add child', exact: true }).click();
  await expect(a.getByText('Set your own lock first', { exact: true })).toBeVisible();
  await a.locator('#lockfirst-new').fill('123456');
  await a.locator('#lockfirst-again').fill('123456');
  await a.getByRole('button', { name: 'Set the lock and continue', exact: true }).click();
  const dialog = a.getByRole('dialog');
  await expect(dialog.getByText('Ada will also get a profile on this device, listed in the family record.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Add Ada', exact: true }).click();
  const made = a.getByRole('button', { name: "Remove Ada's profile from this device", exact: true });
  await expect(async () => {
    const listing = a.getByRole('dialog').getByRole('button', { name: 'List the device', exact: true });
    if (await listing.isVisible()) await listing.click();
    await expect(made).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 60_000, intervals: [250, 500, 1_000] });
  await a.reload();
  await expect(a.getByRole('heading', { name: 'Who is using Fathom?', exact: true })).toBeVisible();
  await expect(a.getByRole('button', { name: 'Rowan Locked', exact: true })).toBeVisible();
  await a.getByRole('button', { name: 'Ada', exact: true }).click();
  await writeEntry(a, { title: 'Ada local profile', text: 'Created by the checked option with two guardians.' });
  await expect(a.getByRole('heading', { level: 1, name: 'Ada local profile', exact: true })).toBeVisible();
  await expect(a.getByText('Created by the checked option with two guardians.', { exact: true })).toBeVisible();
  expect(harness.unexpectedProblems()).toEqual([]);
});
