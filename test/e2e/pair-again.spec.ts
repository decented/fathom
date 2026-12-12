import { expect, test } from '@playwright/test';
import { getPublicKey } from 'nostr-tools/pure';
import { appOriginUse } from './fixtures/app-origin';
import { pairingUriFromQr } from './fixtures/pairing-uri';
import { buildWithRealSigner } from './fixtures/real-signer-build';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { expectNoDeviceKeyOnSignerRelay, forgetSessionSlot, restoreOnFixtures, whereKeyShows, wireKeys } from './fixtures/signer-wire';
import { authRelay, createHarness, deviceKeys, emulateSigner } from './fixtures/two-device';
import { writeEntry } from './helpers';
import { npubShort } from '../../src/lib/views/people';

test.use(appOriginUse);
test.describe.configure({ mode: 'default' });

// Spec 01 §2, 16 §27: pairing again on an open profile. A build with the real signer and the signer relays answered on this machine, so the wire is read too: a trial profile, seeded (a bunker URI and no session value).
// Local stand-ins, not a real My Signet. A corrupt value, a different signer, a link outside the build's relays and a crash part way are unit tests (runtime.test.ts): they hold sealed values a page cannot seed.

const harness = createHarness();
const { tls } = harness;
const TODAY = { level: 1 as const, name: /^Today/ };
const LINE = /Fathom needs to connect to Signet again/;

test.beforeAll(async () => { test.setTimeout(420_000); await harness.start({ root: buildWithRealSigner(), onMachine: true }); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const familyRelays = async (count: number): Promise<RelayFixture[]> => {
  const made: RelayFixture[] = [];
  for (let n = 0; n < count; n++) made.push(await createRelay({ tls, ...authRelay, recordFrames: true }));
  return harness.track(made);
};

test('a trial profile: nothing on the wire, the line stands, saving goes on; pairing again joins on a new key, the device key on no frame', async ({ browser }) => {
  test.setTimeout(300_000);
  const relays = await familyRelays(1);
  const { context, page } = await harness.openDevice(browser, 'A');
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  await restoreOnFixtures(page, relays, 'pair-again', (uri) => { signer.authorize(uri); });
  const device = (await deviceKeys(page))[0]!;
  const firstClient = signer.clients.at(-1)!;

  await forgetSessionSlot(page);
  signer.frames.length = 0;
  const opened = signer.opened();
  await page.reload();
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(LINE).first()).toBeVisible({ timeout: 30_000 });
  // The old row is named once, for the person to end by hand: a trial row is the device key's.
  await expect(page.getByText(new RegExp(`disconnect ${npubShort(device).replace('…', '.')} if it is still there`))).toBeVisible();
  expect(signer.opened() - opened, 'no signer socket opened').toBe(0);

  // Read and done with, it does not come back.
  await page.locator('.notice.shown button').click();
  // Non-blocking: a save goes on, and the line is still there after it.
  await writeEntry(page, { title: 'Written while waiting', text: 'Not lost.' });
  await page.goto('/log');
  await expect(page.getByText('Written while waiting').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(LINE).first()).toBeVisible();

  // A reload keeps the line, though the slot is gone by now, and says nothing new of the old row.
  await page.reload();
  await expect(page.getByText(LINE).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.notice.shown')).toHaveCount(0);
  // This device's row says what the line says, not that My Signet lists a connection it has lost.
  await page.goto('/settings/devices');
  await expect(page.locator('li').filter({ has: page.getByText('This device', { exact: true }) }).getByText('This device needs to connect to Signet again.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('link', { name: 'Connect to Signet' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Connect to Signet again' })).toBeVisible();
  signer.authorize(await pairingUriFromQr(page));
  await expect(page.getByText(/^Connected to Signet\./)).toBeVisible({ timeout: 60_000 });

  const client = signer.clients.at(-1)!;
  expect(client).not.toBe(firstClient);
  expect(client).not.toBe(device);
  expectNoDeviceKeyOnSignerRelay(signer.frames, { client, deviceKeys: [device], label: 'pairing again' });
  expect(signer.methods.some((method) => method.startsWith('nip44')), 'the Allow always check ran').toBe(true);

  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(LINE)).toHaveCount(0);

  // Opening again reconnects on the new key, and the device key stays off.
  signer.frames.length = 0;
  await page.reload();
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => wireKeys(signer.frames).authors.has(client), { timeout: 60_000 }).toBe(true);
  await expect(page.getByText(LINE)).toHaveCount(0);
  expect(whereKeyShows(signer.frames, device)).toEqual([]);
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('the wrong person: nothing kept, the attempt named, and the right Signet still works', async ({ browser }) => {
  test.setTimeout(300_000);
  const relays = await familyRelays(1);
  const { context, page } = await harness.openDevice(browser, 'A');
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  await restoreOnFixtures(page, relays, 'pair-again-wrong', (uri) => { signer.authorize(uri); });
  const device = (await deviceKeys(page))[0]!;
  await forgetSessionSlot(page);
  await page.reload();
  await page.getByRole('link', { name: 'Connect to Signet' }).first().click({ timeout: 60_000 });

  const stranger = new Uint8Array(32).fill(7);
  expect(getPublicKey(stranger)).not.toBe(device);
  signer.authorize(await pairingUriFromQr(page), { transport: stranger, persona: stranger });
  await expect(page.getByRole('heading', { level: 2, name: "That Signet is someone else's" })).toBeVisible({ timeout: 60_000 });
  const attempt = signer.clients.at(-1)!;
  await expect(page.getByRole('alert').filter({ hasText: npubShort(attempt) })).toBeVisible();
  // Given up on a live connection: a logout, on the attempt's own key (01 §2), and the device key still on no frame.
  await expect.poll(() => signer.methods.includes('logout'), { timeout: 30_000 }).toBe(true);

  await page.getByRole('button', { name: 'Try again' }).click();
  signer.authorize(await pairingUriFromQr(page));
  await expect(page.getByText(/^Connected to Signet\./)).toBeVisible({ timeout: 60_000 });
  expect(signer.clients.at(-1)).not.toBe(attempt);
  expect(whereKeyShows(signer.frames, device)).toEqual([]);
  expect(harness.unexpectedProblems()).toEqual([]);
});
