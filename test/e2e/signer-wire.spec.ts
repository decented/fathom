import { expect, type Page, test } from '@playwright/test';
import { getPublicKey } from 'nostr-tools/pure';
import { appOriginUse } from './fixtures/app-origin';
import { buildWithRealSigner } from './fixtures/real-signer-build';
import { pairingUriFromQr } from './fixtures/pairing-uri';
import { createRelay, type RecordedFrame, type RelayFixture } from './fixtures/relay';
import { expectFamilyRelayClean, expectNoDeviceKeyOnSignerRelay, forgetSessionSlot, restoreOnFixtures, whereKeyShows, wireKeys } from './fixtures/signer-wire';
import { PERSON } from './fixtures/sync-family';
import { addDeviceByCamera, authRelay, createHarness, deviceKeys, type EmulatedSigner, emulateSigner, relaySigner, routeSignerRelaysTo } from './fixtures/two-device';
import { firstRunAnswers, nav } from './helpers';

// Spec 05 §10, 16 §27 (M5 task 10a part 1): the device key never reaches a signer relay. The adapter would pass any key it was given, so this drives the app's own screens, on a build with the real signer
// and the signer relays answered on this machine (routeWebSocket, or a fixture relay), and reads every frame. It is the callers on trial. Local stand-ins, not a real My Signet: that is the physical trial.
// Nothing leaves the machine: a page socket to anywhere else fails the run (`onMachine`), and the family's relays are fixtures.
test.use(appOriginUse);
// Not serial: each path's result stands on its own, so a red one does not hide the next. One at a time, in order.
test.describe.configure({ mode: 'default' });

const harness = createHarness();
const { tls } = harness;
const TODAY = { level: 1 as const, name: /^Today/ };
const PIN = '123456';

test.beforeAll(async () => { test.setTimeout(420_000); await harness.start({ root: buildWithRealSigner(), onMachine: true }); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

const familyRelays = async (count: number): Promise<RelayFixture[]> => {
  const made: RelayFixture[] = [];
  for (let n = 0; n < count; n++) made.push(await createRelay({ tls, ...authRelay, recordFrames: true }));
  return harness.track(made);
};

/** The welcome page, then the sign-in the emulated Signet approves. Returns the client key the URI named. */
async function signIn(page: Page, signer: EmulatedSigner): Promise<string> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  signer.authorize(await pairingUriFromQr(page));
  expect(await page.evaluate(() => '__fathomTestSigner' in globalThis), 'this is the build with the real signer').toBe(false);
  return signer.clients.at(-1)!;
}

test('an adult, first run and opening again: the device key is on no signer frame; the client key is on no family frame', async ({ browser }) => {
  test.setTimeout(300_000);
  const relays = await familyRelays(2);
  const { context, page } = await harness.openDevice(browser, 'A');
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  const client = await signIn(page, signer);
  await firstRunAnswers(page, { name: 'Rowan' });

  // Pairing, the "Allow always" check and first run's signatures.
  const device = (await deviceKeys(page))[0]!;
  await expect.poll(() => signer.methods.filter((m) => m.startsWith('sign_event')).length, { timeout: 60_000 }).toBeGreaterThan(0);
  expect(signer.methods).toEqual(expect.arrayContaining(['nip44_encrypt', 'nip44_decrypt', 'get_public_key']));
  expectNoDeviceKeyOnSignerRelay(signer.frames, { client, deviceKeys: [device], label: 'first run' });

  // Turning on sync: the device publishes to the family's relays; the signer signs the record.
  await nav(page, '/settings');
  await page.locator('a[href="/settings/storage"]').first().click();
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  await page.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await page.getByRole('button', { name: 'Review change' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(page.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => relays.every((relay) => wireKeys(relay.frames).auths.length > 0), { timeout: 60_000 }).toBe(true);

  // Opening again: the stored connection, with the same client key, and nothing asked of the person.
  signer.frames.length = 0;
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => signer.frames.filter((f) => f.direction === 'in' && f.frame[0] === 'EVENT').length, { timeout: 60_000 }).toBeGreaterThan(0);
  expectNoDeviceKeyOnSignerRelay(signer.frames, { client, deviceKeys: [device], label: 'open' });
  expect(signer.clients, 'opening asked for no new pairing').toHaveLength(1);

  for (const relay of relays) expectFamilyRelayClean(relay.frames, { client, deviceKeys: [device], label: 'family relay' });
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('a restored adult: the device key is on no signer frame, for the restore or the session after it', async ({ browser }) => {
  test.setTimeout(300_000);
  const relays = await familyRelays(1);
  const { context, page } = await harness.openDevice(browser, 'A');
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  await restoreOnFixtures(page, relays, 'restore', (uri) => { signer.authorize(uri); });
  const device = (await deviceKeys(page))[0]!, client = signer.clients[0]!;
  // Sign-in, backup.ts's stored reconnect, then the session's.
  expectNoDeviceKeyOnSignerRelay(signer.frames, { client, deviceKeys: [device], label: 'restore' });
  expect(signer.opened(), 'more than the one connection').toBeGreaterThan(1);
  await expect.poll(() => wireKeys(relays[0]!.frames).auths.length, { timeout: 60_000 }).toBeGreaterThan(0);
  expectFamilyRelayClean(relays[0]!.frames, { client, deviceKeys: [device], label: 'family relay' });
  expect(harness.unexpectedProblems()).toEqual([]);
});

// Red before the fix for its own reason: only what follows the reload is read. A seeded profile, not a real old install: its `signer` was paired on a session key if this build makes one, and the code reads the same two slots either way.
test('a trial profile with no session key: opening it puts nothing on a signer relay', async ({ browser }) => {
  test.setTimeout(300_000);
  const relays = await familyRelays(1);
  const { context, page } = await harness.openDevice(browser, 'A');
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  await restoreOnFixtures(page, relays, 'trial', (uri) => { signer.authorize(uri); });
  const device = (await deviceKeys(page))[0]!;
  expect(signer.frames.length, 'the recorder is live before the slot goes').toBeGreaterThan(0);

  await forgetSessionSlot(page);
  signer.frames.length = 0;
  const before = signer.opened(), familyBefore = relays[0]!.frames.length;
  await page.reload();
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  // The page is really open: its family lane is talking. Then time for a reconnect, which starts at open (the first test sees one in under this).
  await expect.poll(() => relays[0]!.frames.length, { timeout: 60_000 }).toBeGreaterThan(familyBefore);
  await page.waitForTimeout(8_000);
  expect(whereKeyShows(signer.frames, device), 'the device key on the signer relay, opening a trial profile').toEqual([]);
  expect(signer.frames, 'no frame at all: the guard runs before any socket').toEqual([]);
  expect(signer.opened() - before, 'no signer socket opened').toBe(0);
  expect(harness.unexpectedProblems()).toEqual([]);
});

test('device set-up, target: pairing, each phase and the installed device opening: the device key is on no signer frame', async ({ browser }) => {
  test.setTimeout(420_000);
  const relays = await familyRelays(2);
  const { context, page: a } = await harness.openDevice(browser, 'A');
  const aSigner = await emulateSigner(context, harness.problems, harness.notes);
  await restoreOnFixtures(a, relays, 'target', (uri) => { aSigner.authorize(uri); });
  const added = await addDeviceByCamera(harness, browser, a, relays, 'signer-wire');
  const client = added.bSigner.clients[0]!;
  expect(added.bSigner.methods, 'the target paired and used the signer').toContain('get_public_key');
  expectNoDeviceKeyOnSignerRelay(added.bSigner.frames, { client, deviceKeys: [added.bDevice], label: 'target' });
  expectNoDeviceKeyOnSignerRelay(aSigner.frames, { client: aSigner.clients[0]!, deviceKeys: [added.aDevice], label: 'source' });
  for (const relay of relays) expectFamilyRelayClean(relay.frames, { client, deviceKeys: [added.aDevice, added.bDevice], label: 'family relay' });
});

test('one fixture URL on both lists: separate sockets, and the same holds on each', async ({ browser }) => {
  test.setTimeout(300_000);
  const [relay] = await familyRelays(1);
  const signer = relaySigner(relay!, harness.problems);
  try {
    const { context, page } = await harness.openDevice(browser, 'A');
    await routeSignerRelaysTo(context, relay!);
    let client = '';
    await restoreOnFixtures(page, [relay!], 'both-lists', async (uri) => { client = await signer.authorize(uri); });
    const device = (await deviceKeys(page))[0]!;
    await expect.poll(() => wireKeys(relay!.frames).auths.length, { timeout: 60_000 }).toBeGreaterThan(0);
    const socketsOf = (frames: readonly RecordedFrame[]): Set<number> => new Set(frames.map((f) => f.connection));
    const isSignerFrame = (f: RecordedFrame): boolean => {
      const event = (f.frame[0] === 'EVENT' ? (typeof f.frame[1] === 'string' ? f.frame[2] : f.frame[1]) : null) as { kind?: number } | null;
      return event?.kind === 24133 || (f.frame[0] === 'REQ' && (f.frame.slice(2) as { kinds?: number[] }[]).some((filter) => filter.kinds?.includes(24133)));
    };
    const signerSockets = socketsOf(relay!.frames.filter(isSignerFrame));
    const signerFrames = relay!.frames.filter((f) => signerSockets.has(f.connection)), familyFrames = relay!.frames.filter((f) => !signerSockets.has(f.connection));
    expect(signerSockets.size, 'signer sockets').toBeGreaterThan(0);
    expect(socketsOf(familyFrames).size, 'family sockets').toBeGreaterThan(0);
    // The relay's own challenge is not an answer; only what a client sent counts, and that is what the helpers read.
    expectNoDeviceKeyOnSignerRelay(signerFrames.filter((f) => f.frame[0] !== 'AUTH'), { client, deviceKeys: [device], label: 'both lists: signer sockets' });
    expect(wireKeys(signerFrames).auths, 'both lists: signer sockets answered no AUTH').toEqual([]);
    expectFamilyRelayClean(familyFrames, { client, deviceKeys: [device], label: 'both lists: family sockets' });
  } finally { signer.stop(); }
});

test('regression guard, green before and after the fix: a child persona session uses client:links, answered from a transport key, with no device key and no persona on the wire', async ({ browser }) => {
  test.setTimeout(300_000);
  const { context, page } = await harness.openDevice(browser, 'A');
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  const adultClient = await signIn(page, signer);
  await firstRunAnswers(page, { name: 'Rowan', family: true });

  const transport = crypto.getRandomValues(new Uint8Array(32)), persona = crypto.getRandomValues(new Uint8Array(32));
  const transportKey = getPublicKey(transport), personaKey = getPublicKey(persona);
  await nav(page, '/settings');
  await page.locator('a[href="/settings/family"]').first().click();
  await page.locator('#child-name').fill('Sam');
  await page.locator('#child-birth').fill('2016-04');
  await page.getByRole('button', { name: 'Add child' }).click();
  await expect(page.getByText('Set your own lock first')).toBeVisible();
  await page.locator('#lockfirst-new').fill(PIN);
  await page.locator('#lockfirst-again').fill(PIN);
  await page.getByRole('button', { name: 'Set the lock and continue' }).click();
  await page.getByRole('button', { name: 'Add Sam', exact: true }).click();
  signer.authorize(await pairingUriFromQr(page), { transport, persona });
  const links = signer.clients.at(-1)!;
  const listDevice = page.getByRole('button', { name: 'List the device' });
  const profileMade = page.getByRole('button', { name: "Remove Sam's profile from this device" });
  await expect(async () => {
    if (await listDevice.isVisible()) await listDevice.click();
    await expect(profileMade).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 120_000, intervals: [250, 500, 1000] });

  const keys = await deviceKeys(page);
  expect(keys.length, 'the guardian and the child each have a device key').toBe(2);
  expect(links, 'client:links is not the guardian\'s own client key').not.toBe(adultClient);
  expect(keys, 'client:links is not a device key').not.toContain(links);
  // The child's session: its conversation with the transport key.
  const childFrames = signer.frames.filter((f) => {
    const seen = wireKeys([f]);
    return seen.authors.has(links) || seen.ps.has(links) || seen.reqPs.has(links) || seen.reqAuthors.has(links);
  });
  expect(wireKeys(childFrames).requests, 'the child\'s session is on the recorder').toBeGreaterThan(0);
  expect(signer.methods).toContain('sign_event:4465');
  expect(wireKeys(childFrames).authors.has(transportKey), 'the transport key answers').toBe(true);
  for (const key of keys) expect(whereKeyShows(childFrames, key), 'a device key on the child\'s session').toEqual([]);
  expect(whereKeyShows(signer.frames, personaKey), 'the persona on any signer frame').toEqual([]);
  expect(PERSON.pubkey).not.toBe(personaKey);
});
