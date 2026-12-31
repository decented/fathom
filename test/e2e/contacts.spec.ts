import { createSocket } from 'node:dgram';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import { markedSignerRelays, SUGGESTED_MEDIA, SUGGESTED_RELAYS } from '../../scripts/signer-relays-check.mjs';
import { validBundle } from '../fixtures/proof';
import { encodePcalLink } from '../../src/lib/core/calendar/pcal-link';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta } from '../../src/lib/core/calendar/pcal-wire';
import { appOriginUse } from './fixtures/app-origin';
import { createBlossomServer, type BlossomFixture } from './fixtures/blossom-server';
import { type Contact, hostPortOf, instrument, type LaunchOptions, launchRecorded as launchRecordedBrowser, type NetLogHosts, type RecordedBrowser, unexpectedContacts } from './fixtures/contacts';
import { createCalendarServer } from './fixtures/calendar-server';
import { createExplorerServer, fakeBlock, proofForBatch } from './fixtures/explorer';
import { tempDir } from './fixtures/exports';
import { pairingUriFromQr } from './fixtures/pairing-uri';
import { createRelay, type RelayFixture, type RelayOptions } from './fixtures/relay';
import { buildWithRealSigner } from './fixtures/real-signer-build';
import { makeChildFamilyFixture, makeSyncFamilyFixture } from './fixtures/sync-family';
import { authRelay, cameraShowing, createHarness, type EmulatedSigner, emulateSigner } from './fixtures/two-device';
import { firstRunAnswers, nav, png, pressRestoreIt, restoreOver } from './helpers';

// Spec 14 §10, 05 §1, 16 §27 "Contacts" (M5 task 10a part 8): with the network recorded, each build contacts only what 14 §10 lists. The web build with the real signer (the build a recipient gets, target web) is run in Chromium with
// its network recorded at the browser boundary (fixtures/contacts.ts): a proxy of ours that every non-local connection must pass, a resolver that refuses every name but localhost, and the browser's own net-log as a witness.
// Nothing here reaches a public host. The relay names of the shipped list and of the suggested list are recorded as attempted and answered by fixtures on this machine; they are never contacted.
//
// The allowed set of each path is computed from the sources the build uses: the signer relays are the list in the build's own marker (what scripts/signer-relays-check.mjs reads), and the family's relays and media server are
// chosen from the suggested list the app pre-fills (src/lib/app/suggested-endpoints.json). Nothing is copied into this file. Android and desktop are covered by static inspection only, not by this test (docs/m5-notices-and-contacts.md).
test.use(appOriginUse);
test.describe.configure({ mode: 'default' });

const harness = createHarness();
const { tls } = harness;
const BUILD = buildWithRealSigner;
let root = '';
const TODAY = { level: 1 as const, name: /^Today/ };

test.beforeAll(async () => { test.setTimeout(420_000); root = BUILD(); await harness.start({ root }); });
test.afterAll(async () => { await harness.stop(); });
// Every browser a test starts is closed after it, whether or not the test got as far as `finish`; a failed test says what was recorded.
const launched: { name: string; rec: RecordedBrowser }[] = [];
async function launchRecorded(name: string, options?: LaunchOptions): Promise<RecordedBrowser> { const rec = await launchRecordedBrowser(name, options); launched.push({ name, rec }); return rec; }
/**
 * FATHOM_CONTACTS_REPORT=<file>: appends one JSON line per browser of each test, with every destination recorded by each of the four records, classified (loopback or not) and compared with the declared list
 * (the build's signer relays, and the family's relays and media server). Evidence for the report; the assertions of the tests are the same with or without it.
 */
function contactReport(title: string, status: string | undefined, name: string, rec: RecordedBrowser): Record<string, unknown> {
  const declared = set(signerHosts(), familyHosts(), proofHosts());
  const proxied = [...rec.proxy.contacts, ...rec.routed];
  const byHost = (rows: readonly { host: string; kind: string; outcome?: string }[]): Record<string, Record<string, number>> => {
    const out: Record<string, Record<string, number>> = {};
    for (const row of rows) { const key = `${row.kind}${row.outcome ? `/${row.outcome}` : ''}`; (out[row.host] ??= {})[key] = (out[row.host]![key] ?? 0) + 1; }
    return out;
  };
  const nonLoopback = new Set([...proxied.map((c) => c.host), ...rec.seen.filter((s) => !s.loopback).map((s) => s.host), ...(rec.netLog?.requested ?? [])]);
  return {
    test: title, status, browser: name,
    declaredContactList: [...declared].sort(),
    nonLoopbackDestinations: [...nonLoopback].sort(),
    notOnDeclaredList: unexpectedContacts(nonLoopback, declared),
    proxyAndRoutes: byHost(proxied.map((c) => ({ host: c.host, kind: `${c.via}:${c.kind}`, outcome: c.outcome }))),
    playwrightNonLoopback: byHost(rec.seen.filter((s) => !s.loopback)),
    playwrightLoopback: byHost(rec.seen.filter((s) => s.loopback)),
    netLogRequested: [...(rec.netLog?.requested ?? [])].sort(), netLogResolved: [...(rec.netLog?.resolved ?? [])].sort(), netLogLookups: rec.netLog?.lookups ?? null,
  };
}
test.afterEach(async ({}, info) => {
  for (const { name, rec } of launched.splice(0)) {
    if (info.status !== info.expectedStatus) console.log(`${info.title}: ${name} contacts\n${[...rec.proxy.contacts, ...rec.routed].map((c) => `${c.at} ${c.via} ${c.kind} ${c.host} ${c.outcome}`).join('\n') || '(none)'}`);
    await rec.browser.close().catch(() => {}); await rec.proxy.close().catch(() => {});
    const file = process.env['FATHOM_CONTACTS_REPORT'];
    if (file) appendFileSync(file, `${JSON.stringify(contactReport(info.title, info.status, name, rec))}\n`);
  }
  await harness.finish(info);
});

// --- what the build says it may contact ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const signerHosts = (): string[] => markedSignerRelays(root).map(hostPortOf);
/** The family's choice, from the pre-filled list: the suggested relays that are not also signer relays (relay.primal.net is both and would be one socket to two roles), and one suggested media server. */
const chosenRelays = (): string[] => SUGGESTED_RELAYS.filter((relay) => !markedSignerRelays(root).includes(relay));
const chosenMedia = (): string[] => SUGGESTED_MEDIA.slice(0, 1);
const set = (...lists: string[][]): Set<string> => new Set(lists.flat());
const portOf = (url: string): number => Number(new URL(url).port);

interface Family { relays: RelayFixture[]; blossom: BlossomFixture }
/** Two fixture relays and a media server on this machine, standing in for the family's chosen names; the proxy carries those names to them. */
async function familyFixtures(rec: RecordedBrowser, relayOptions: Partial<RelayOptions> = authRelay): Promise<Family> {
  expect(chosenRelays().length, 'the suggested list has two relays that are not signer relays').toBeGreaterThanOrEqual(2);
  const [one, two] = chosenRelays();
  const relays = harness.track([await createRelay({ tls, ...relayOptions, knownAs: one! }), await createRelay({ tls, ...relayOptions, knownAs: two! })]);
  const blossom = await createBlossomServer({ tls });
  routeFamily(rec, { relays, blossom });
  return { relays, blossom };
}
/** Carries the family's chosen names, from this browser, to the fixtures. */
function routeFamily(rec: RecordedBrowser, family: Family): void {
  chosenRelays().slice(0, 2).forEach((name, index) => rec.proxy.route(new URL(name).hostname, portOf(family.relays[index]!.endpoint)));
  for (const media of chosenMedia()) rec.proxy.route(new URL(media).hostname, portOf(family.blossom.origin));
}
/** The timestamp calendars and block explorers the page's policy names (src/lib/app/proof-endpoints.json), as host:port. Declared, and contacted only on a person's own choice: a calendar when timestamping is turned on, an explorer when "Check online" is pressed. */
const proofEndpointsFile = (): { calendars: { submit: string; upgrade: string[] }[]; explorers: { host: string; api: string }[] } => JSON.parse(readFileSync('src/lib/app/proof-endpoints.json', 'utf8')) as never;
const explorerHosts = (): string[] => proofEndpointsFile().explorers.map((e) => hostPortOf(e.api));
const proofHosts = (): string[] => [...new Set([...proofEndpointsFile().calendars.flatMap((c) => [c.submit, ...c.upgrade]), ...proofEndpointsFile().explorers.map((e) => e.api)].map(hostPortOf))];
const familyHosts = (): string[] => [...chosenRelays().slice(0, 2), ...chosenMedia()].map(hostPortOf);

async function openDevice(rec: RecordedBrowser, name: string, state = { down: false }): Promise<{ context: BrowserContext; page: Page; signer: EmulatedSigner; state: { down: boolean } }> {
  const { context, page } = await harness.openDevice(rec.browser, name);
  instrument(context, rec, state);
  const signer = await emulateSigner(context, harness.problems, harness.notes);
  return { context, page, signer, state };
}

/** The welcome page, then the sign-in the emulated Signet approves. */
async function signIn(page: Page, signer: EmulatedSigner): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  signer.authorize(await pairingUriFromQr(page));
}

/** A restored adult in mode 2: signed in through the emulated Signet, then "I have used Fathom before" with a file whose record names the family's relays and media server by name. */
async function restoreMode2(page: Page, signer: EmulatedSigner, family: Family, label: string): Promise<void> {
  await signIn(page, signer);
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir(`contacts-${label}`); mkdirSync(dir, { recursive: true });
  const { path, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: chosenRelays().slice(0, 2), media: chosenMedia(), facts: 1 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(path);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => family.relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
}

/** An entry with a photo: the device uploads the encrypted photo to the family's media server. */
async function writePhotoEntry(page: Page, title: string): Promise<void> {
  await page.goto('/log/new');
  await page.locator('#entry-title').fill(title);
  await page.locator('#entry-text').fill('A picture for the family.');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: png(64, 48) });
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
}

/** Page problems other than a refused connection, which the failure paths cause on purpose. */
const problemsBesidesRefusals = (): string[] => harness.unexpectedProblems().filter((problem) => !/WebSocket connection to .* failed|Failed to fetch|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY/.test(problem));

/** Closes the browser and compares what it recorded: the net-log must show no contact the proxy and the routes did not record. */
async function finish(rec: RecordedBrowser): Promise<{ hosts: Set<string>; netLog: NetLogHosts; contacts: Contact[] }> {
  const hosts = rec.hosts(), contacts = [...rec.proxy.contacts, ...rec.routed];
  const netLog = await rec.closeAndReadNetLog();
  const witnessed = [...netLog.requested].filter((host) => !hosts.has(host));
  expect(witnessed, 'a contact in the browser\'s own log that neither the proxy nor a route recorded').toEqual([]);
  // The bare host names in the log are the browser's HSTS check of each URL request (a name for every request, whether or not it reached the proxy), so a request that went around the proxy and the routes shows here too.
  const names = new Set([...hosts].map((host) => host.replace(/:\d+$/, '')));
  expect([...netLog.resolved].filter((host) => !names.has(host.replace(/:\d+$/, ''))), 'a host the browser checked or looked up that nobody recorded').toEqual([]);
  // The resolver rule hides the name of a lookup (the log holds `https://~notfound`), so a lookup is counted, not named. Every non-local name goes to the proxy as a name; a lookup is a connection around it.
  expect(netLog.lookups, 'a host lookup in the browser\'s own log: a connection that went around the proxy').toBe(0);
  // The automation layer's own record (every request of the pages, Workers and service worker, every page WebSocket): no non-loopback destination there that the proxy and the routes did not record.
  const playwrightSaw = new Set(rec.seen.filter((s) => !s.loopback).map((s) => s.host));
  expect([...playwrightSaw].filter((host) => !hosts.has(host)), 'a non-loopback request or socket Playwright saw that neither the proxy nor a route recorded').toEqual([]);
  return { hosts, netLog, contacts };
}

/** Contacts at or after a mark on the recorder's clock, as host to outcomes. */
const since = (rec: RecordedBrowser, mark: number): Contact[] => [...rec.proxy.contacts, ...rec.routed].filter((c) => c.at >= mark);
const hostsOf = (contacts: readonly Contact[]): Set<string> => new Set(contacts.map((c) => c.host));
const outcomes = (contacts: readonly Contact[], host: string): Set<string> => new Set(contacts.filter((c) => c.host === host).map((c) => c.outcome));

test('mode 1, normal: the host and the signer relays, and nothing else', async () => {
  test.setTimeout(300_000);
  const rec = await launchRecorded('mode1');
  const { page, signer } = await openDevice(rec, 'A');
  await signIn(page, signer);
  await firstRunAnswers(page, { name: 'Rowan' });
  await expect.poll(() => signer.methods.filter((m) => m.startsWith('sign_event')).length, { timeout: 60_000 }).toBeGreaterThan(0);
  // Opening again, which reconnects to the signer relays.
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => signer.opened(), { timeout: 30_000 }).toBeGreaterThan(1);
  await page.waitForTimeout(6_000);
  expect(harness.unexpectedProblems()).toEqual([]);
  const { hosts, contacts } = await finish(rec);
  // Mode 1: the signer relays and nothing else. No connection went through the proxy at all: no family relay, no media server.
  expect(rec.proxy.contacts, 'mode 1 has no family relay and no media server').toEqual([]);
  expect(unexpectedContacts(hosts, set(signerHosts()))).toEqual([]);
  expect([...hosts].sort(), 'every signer relay of the build was attempted').toEqual([...signerHosts()].sort());
  expect(contacts.every((c) => c.outcome === 'answered')).toBe(true);
});

test('the timestamp calendars: no calendar host while the setting is off; on, only POST /digest at the first two pools; off again, nothing more', async () => {
  test.setTimeout(300_000);
  const calendars = proofEndpointsFile().calendars;
  const calendarHosts = [...new Set(calendars.flatMap((c) => [c.submit, ...c.upgrade]).map(hostPortOf))];
  const firstTwo = calendars.slice(0, 2).map((c) => hostPortOf(c.submit));
  const fixture = await createCalendarServer({ tls });
  const rec = await launchRecorded('timestamps');
  try {
    for (const host of calendarHosts) rec.proxy.route(host.replace(/:\d+$/, ''), fixture.port);
    const { page, signer } = await openDevice(rec, 'A');
    await signIn(page, signer);
    await firstRunAnswers(page, { name: 'Rowan' });
    await expect.poll(() => signer.methods.filter((m) => m.startsWith('sign_event')).length, { timeout: 60_000 }).toBeGreaterThan(0);
    const calendarContacts = (mark: number): Contact[] => since(rec, mark).filter((c) => calendarHosts.includes(c.host));

    // Off (the default; the first batch was signed with it off): opening the app again reaches no calendar host, by any record.
    await page.goto('/');
    await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(5_000);
    expect(calendarContacts(0), 'off: no calendar host by the proxy or a route').toEqual([]);
    expect(hostsOf(since(rec, 0)).size, 'the signer relays were reached, so the app was running').toBeGreaterThan(0);
    expect(fixture.requests, 'off: the calendar stand-in was asked nothing').toEqual([]);

    // On: the first two pools are asked, for their /digest by POST, and no other calendar host.
    const status = page.getByTestId('timestamps-state');
    await nav(page, '/settings');
    await page.locator('a[href="/settings/me"]').first().click();
    await expect(page.getByRole('heading', { level: 2, name: 'Timestamp my confirmed work' })).toBeVisible({ timeout: 60_000 });
    await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.');
    const turnedOn = rec.proxy.now();
    await page.getByRole('button', { name: 'Turn on timestamps', exact: true }).click();
    await expect(status).toHaveText(/^On\./, { timeout: 60_000 });
    await expect.poll(() => fixture.requests.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(3_000);
    expect(fixture.requests.map((r) => `${r.method} ${r.path}`).filter((r) => r !== 'POST /digest'), 'on: nothing but POST /digest').toEqual([]);
    const onContacts = calendarContacts(turnedOn);
    expect(hostsOf(onContacts), 'on: exactly the first two pools').toEqual(new Set(firstTwo));
    for (const host of firstTwo) expect(outcomes(onContacts, host), `${host} reached its stand-in`).toEqual(new Set(['routed']));
    expect(new Set(fixture.requests.map((r) => hostPortOf(`https://${r.host}`))), 'and the stand-in saw the same two hosts').toEqual(new Set(firstTwo));

    // Off again: reopening the app, even with a batch waiting, asks no calendar for anything more.
    await page.getByRole('button', { name: 'Turn off timestamps', exact: true }).click();
    await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.', { timeout: 60_000 });
    const asked = fixture.requests.length;
    const turnedOff = rec.proxy.now();
    await page.reload();
    await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.', { timeout: 60_000 });
    await page.goto('/');
    await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(5_000);
    expect(calendarContacts(turnedOff), 'off again: no calendar host since the switch').toEqual([]);
    expect(fixture.requests.length, 'off again: the stand-in was asked nothing more').toBe(asked);

    expect(harness.unexpectedProblems()).toEqual([]);
    const { hosts } = await finish(rec);
    expect(unexpectedContacts(hosts, set(signerHosts(), firstTwo))).toEqual([]);
  } finally { await fixture.close(); }
});

test('community calendars: the relay a link names is contacted only while that calendar\'s layer is on or it is shared with children, it is the one host beyond the declared set, and it is asked for nothing but the calendar', async () => {
  test.setTimeout(300_000);
  const COMMUNITY = 'wss://community-calendar.example';
  const community = hostPortOf(COMMUNITY);
  const rec = await launchRecorded('community');
  const secret = generateSecretKey(), publisher = getPublicKey(secret);
  const relay = harness.track([await createRelay({ tls, auth: { kinds: [] }, knownAs: COMMUNITY })])[0]!;
  rec.proxy.route(new URL(COMMUNITY).hostname, portOf(relay.endpoint));
  const day = new Date().toLocaleDateString('en-CA');
  relay.inject(finalizeEvent({ kind: 31924, created_at: 1_700_000_100, content: '', tags: [['d', 'club'], ['title', 'Chess club'], ['a', `31922:${publisher}:night`]] }, secret));
  relay.inject(finalizeEvent({ kind: 31922, created_at: 1_700_000_000, content: '', tags: [['d', 'night'], ['title', 'Chess night'], ['start', day]] }, secret));
  const link = nip19.naddrEncode({ kind: 31924, pubkey: publisher, identifier: 'club', relays: [COMMUNITY] });
  const { page, signer } = await openDevice(rec, 'A');
  await signIn(page, signer);
  await firstRunAnswers(page, { name: 'Rowan' });
  await expect.poll(() => signer.methods.filter((m) => m.startsWith('sign_event')).length, { timeout: 60_000 }).toBeGreaterThan(0);
  const toCalendar = async (): Promise<void> => { await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click(); await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible(); };
  const communityContacts = (mark: number): Contact[] => since(rec, mark).filter((c) => c.host === community);

  // Before it is followed, and with the link only pasted, the named host is not contacted.
  await nav(page, '/settings');
  await page.locator('a[href="/settings/communities"]').first().click();
  await page.getByLabel('Calendar link').fill(link);
  await expect(page.getByText('Organiser key:')).toBeVisible();
  await page.waitForTimeout(3_000);
  expect(communityContacts(0), 'a pasted link contacts nothing').toEqual([]);
  expect(relay.connections).toHaveLength(0);

  // Following switches the layer on and reads once: that host, and only that host beyond the signer relays.
  const followed = rec.proxy.now();
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
  await expect(page.getByText(/^Last updated \S/)).toBeVisible({ timeout: 60_000 });
  expect(outcomes(communityContacts(followed), community), 'the relay the link names was reached').toEqual(new Set(['routed']));
  expect(unexpectedContacts(hostsOf(since(rec, followed)), set(signerHosts(), [community]))).toEqual([]);

  // With the layer off, opening Calendar (even after a reload, and with a read overdue) contacts nothing.
  await page.getByLabel('Show Chess club in Calendar').uncheck();
  await expect(page.getByLabel('Show Chess club in Calendar')).not.toBeChecked();
  // The last read is made old on this device, so a read of this layer is due: only the switch being off can keep Calendar from asking.
  const stale = await page.evaluate(() => new Promise<{ on: boolean; readAt: number | null }[]>((resolve, reject) => {
    const open = indexedDB.open('fathom-device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('settings', 'readwrite');
      const store = tx.objectStore('settings');
      let follows: { on: boolean; readAt: number | null }[] = [];
      tx.oncomplete = () => { db.close(); resolve(follows); };
      tx.onerror = () => reject(tx.error);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        const key = (keys.result as string[]).find((k) => k.startsWith('communities:'));
        if (!key) return reject(new Error('no followed communities saved'));
        const get = store.get(key);
        get.onsuccess = () => {
          const saved = JSON.parse(get.result as string) as { follows: { on: boolean; readAt: number | null }[] };
          for (const f of saved.follows) f.readAt = 1;
          follows = saved.follows;
          store.put(JSON.stringify(saved), key);
        };
      };
    };
  }));
  expect(stale.map(({ on, readAt }) => ({ on, readAt })), 'the layer is off, and a read of it is overdue').toEqual([{ on: false, readAt: 1 }]);
  const off = rec.proxy.now(), connections = relay.connections.length;
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await toCalendar();
  await page.waitForTimeout(5_000);
  expect(communityContacts(off), 'a layer that is off is not contacted').toEqual([]);
  expect(relay.connections.length).toBe(connections);

  // Switched on again from the Calendar screen, it shows what the device kept; the relay is asked again only on Refresh, or when Calendar next opens with the last read over 15 minutes old.
  const on = rec.proxy.now();
  await page.getByLabel('Show Chess club in Calendar').check();
  await expect(page.getByRole('link', { name: /Chess night/ })).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(2_000);
  expect(communityContacts(on), 'switching a layer on reads nothing: it shows what was kept').toEqual([]);
  await page.getByRole('button', { name: 'Refresh community calendars' }).click();
  await expect.poll(() => outcomes(communityContacts(on), community), { timeout: 60_000 }).toEqual(new Set(['routed']));
  await page.waitForTimeout(2_000);

  // What the relay was asked: the calendar's own address and its listed events, from a connection that never answered AUTH.
  expect(relay.received.some((frame) => frame.startsWith('["AUTH"')), 'no AUTH answer').toBe(false);
  const reads = relay.connections.flatMap((c) => c.reads);
  expect(reads.length).toBeGreaterThan(0);
  for (const filter of reads.flatMap((read) => read.filters)) {
    expect(Object.keys(filter).every((key) => ['kinds', 'authors', '#d', 'limit'].includes(key)), JSON.stringify(filter)).toBe(true);
    expect(filter.authors).toEqual([publisher]);
    expect((filter.kinds ?? []).every((kind) => [31922, 31923, 31924].includes(kind)), JSON.stringify(filter)).toBe(true);
  }
  expect(relay.received.every((frame) => /^\["(REQ|CLOSE)"/.test(frame))).toBe(true);

  // Shared with children (spec 09 §13, C.3): with the layer off and the last read overdue, Calendar reads the calendar when it opens all the same, because the children's copies come from this
  // device; the same host, the same requests, and nothing else. (The rule is put in place directly: it is the contact that is under test here; sharing itself is calendar-share-children.spec.ts.)
  await page.getByLabel('Show Chess club in Calendar').uncheck();
  await expect(page.getByLabel('Show Chess club in Calendar')).not.toBeChecked();
  const shared = await page.evaluate((child) => new Promise<{ on: boolean; share: unknown }[]>((resolve, reject) => {
    const open = indexedDB.open('fathom-device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('settings', 'readwrite');
      const store = tx.objectStore('settings');
      let follows: { on: boolean; share: unknown }[] = [];
      tx.oncomplete = () => { db.close(); resolve(follows); };
      tx.onerror = () => reject(tx.error);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        const key = (keys.result as string[]).find((k) => k.startsWith('communities:'));
        if (!key) return reject(new Error('no followed communities saved'));
        const get = store.get(key);
        get.onsuccess = () => {
          const saved = JSON.parse(get.result as string) as { follows: { on: boolean; readAt: number | null; share?: unknown }[] };
          for (const f of saved.follows) { f.readAt = 1; f.share = { children: [child], mode: 'check', skips: [] }; }
          follows = saved.follows.map((f) => ({ on: f.on, share: f.share }));
          store.put(JSON.stringify(saved), key);
        };
      };
    };
  }), 'ab'.repeat(32));
  expect(shared.map(({ on, share }) => ({ on, shared: share !== undefined })), 'the layer is off, the calendar is shared, and a read is overdue').toEqual([{ on: false, shared: true }]);
  const sharedOff = rec.proxy.now();
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await toCalendar();
  await expect.poll(() => outcomes(communityContacts(sharedOff), community), { timeout: 60_000, message: 'layer off but shared: Calendar reads it when it opens' }).toEqual(new Set(['routed']));
  await page.waitForTimeout(2_000);
  for (const filter of relay.connections.flatMap((c) => c.reads).flatMap((read) => read.filters)) {
    expect(Object.keys(filter).every((key) => ['kinds', 'authors', '#d', 'limit'].includes(key)), JSON.stringify(filter)).toBe(true);
    expect(filter.authors).toEqual([publisher]);
  }
  expect(relay.received.some((frame) => frame.startsWith('["AUTH"')), 'no AUTH answer').toBe(false);
  expect(harness.unexpectedProblems()).toEqual([]);
  const { hosts } = await finish(rec);
  expect(unexpectedContacts(hosts, set(signerHosts(), [community])), 'beyond the declared hosts, only the named community relay').toEqual([]);
});

test('private shared calendars: only the relays a code names are contacted, only while that calendar is shown or shared with children, for kinds 30871/30872 with exactly kinds, authors, limit and #d, and AUTH is never answered', async () => {
  test.setTimeout(300_000);
  const SHARED = 'wss://shared-calendar.example';
  const shared = hostPortOf(SHARED);
  const rec = await launchRecorded('private-calendar');
  const sk = generateSecretKey(), readKey = crypto.getRandomValues(new Uint8Array(32));
  const pub = pcalPub(sk), dKey = pcalDKey(sk), d = pcalEntryD(dKey, 'ab'.repeat(16));
  const seal = (createdAt: number) => ({ sk, n: 1, readKey, createdAt, rng: { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) } });
  // The relay challenges every connection for AUTH; the reader must read without ever answering it.
  const relay = harness.track([await createRelay({ tls, auth: { kinds: [] }, knownAs: SHARED })])[0]!;
  rec.proxy.route(new URL(SHARED).hostname, portOf(relay.endpoint));
  const day = new Date().toLocaleDateString('en-CA');
  relay.inject(signPcalEntry({ v: 1, summary: 'Swim night', start: { date: day }, status: 'confirmed', rev: 1 }, { ...seal(1_700_000_000), d }));
  relay.inject(signPcalMeta({ v: 1, title: 'Swim club', rev: 1, live: [d] }, { ...seal(1_700_000_100), d: pcalMetaD(dKey) }));
  const code = encodePcalLink({ pub, key: Buffer.from(readKey).toString('hex'), n: 1, relays: [SHARED] });
  const { page, signer } = await openDevice(rec, 'A');
  await signIn(page, signer);
  await firstRunAnswers(page, { name: 'Rowan' });
  await expect.poll(() => signer.methods.filter((m) => m.startsWith('sign_event')).length, { timeout: 60_000 }).toBeGreaterThan(0);
  const toCalendar = async (): Promise<void> => { await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click(); await expect(page.getByRole('heading', { level: 1, name: 'Calendar' })).toBeVisible(); };
  const sharedContacts = (mark: number): Contact[] => since(rec, mark).filter((c) => c.host === shared);

  // A pasted code contacts nothing.
  await nav(page, '/settings');
  await page.locator('a[href="/settings/communities"]').first().click();
  await page.getByLabel('Calendar link').fill(code);
  await expect(page.getByText('This is the code of a shared calendar.', { exact: false })).toBeVisible();
  await page.waitForTimeout(3_000);
  expect(sharedContacts(0), 'a pasted code contacts nothing').toEqual([]);
  expect(relay.connections).toHaveLength(0);

  // Following reads once: the code's relay, and only it beyond the signer relays.
  const followed = rec.proxy.now();
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
  await expect(page.getByText(/^Last updated \S/)).toBeVisible({ timeout: 60_000 });
  expect(outcomes(sharedContacts(followed), shared), 'the relay the code names was reached').toEqual(new Set(['routed']));
  expect(unexpectedContacts(hostsOf(since(rec, followed)), set(signerHosts(), [shared]))).toEqual([]);

  // With the layer off and a read overdue, opening Calendar after a reload contacts nothing.
  await page.getByLabel('Show Swim club in Calendar').uncheck();
  await expect(page.getByLabel('Show Swim club in Calendar')).not.toBeChecked();
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('fathom-device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('settings', 'readwrite');
      const store = tx.objectStore('settings');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        const key = (keys.result as string[]).find((k) => k.startsWith('communities:'));
        if (!key) return reject(new Error('no follows saved'));
        const get = store.get(key);
        get.onsuccess = () => {
          const saved = JSON.parse(get.result as string) as { follows: { readAt: number | null }[] };
          for (const f of saved.follows) f.readAt = 1;
          store.put(JSON.stringify(saved), key);
        };
      };
    };
  }));
  const off = rec.proxy.now(), connections = relay.connections.length;
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await toCalendar();
  await page.waitForTimeout(5_000);
  expect(sharedContacts(off), 'a shared calendar that is not shown is not contacted').toEqual([]);
  expect(relay.connections.length).toBe(connections);

  // Shown again, it is read on Refresh.
  const on = rec.proxy.now();
  await page.getByLabel('Show Swim club in Calendar').check();
  await expect(page.getByRole('link', { name: /Swim night/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Refresh community calendars' }).click();
  await expect.poll(() => outcomes(sharedContacts(on), shared), { timeout: 60_000 }).toEqual(new Set(['routed']));
  await page.waitForTimeout(2_000);

  // What the relay was asked: exactly kinds, authors, limit (and #d for the entries), for 30871/30872 by the calendar key, and no AUTH answer.
  expect(relay.received.some((frame) => frame.startsWith('["AUTH"')), 'no AUTH answer').toBe(false);
  const filters = relay.connections.flatMap((c) => c.reads).flatMap((read) => read.filters);
  expect(filters.length).toBeGreaterThan(0);
  for (const filter of filters) {
    const keys = Object.keys(filter).sort();
    expect([['authors', 'kinds', 'limit'], ['#d', 'authors', 'kinds', 'limit']].map((k) => k.join()), JSON.stringify(filter)).toContain(keys.join());
    expect(filter.authors).toEqual([pub]);
    expect(filter.kinds, JSON.stringify(filter)).toEqual(keys.includes('#d') ? [30871] : [30872]);
    if (keys.includes('#d')) expect(filter['#d']).toEqual([d]);
    expect(filter.limit).toBe(keys.includes('#d') ? 512 : 4);
  }
  expect(relay.received.every((frame) => /^\["(REQ|CLOSE)"/.test(frame))).toBe(true);

  // Shared with children (spec 09 §13, C.3; X-10): with the layer off and the last read overdue, Calendar reads a private calendar when it opens all the same, from the same relay with the
  // same requests. Then marked stopped (B.6), it is never asked again, shared or not. (The rule is put in place directly: sharing itself is calendar-share-children.spec.ts.)
  await page.getByLabel('Show Swim club in Calendar').uncheck();
  await expect(page.getByLabel('Show Swim club in Calendar')).not.toBeChecked();
  const patchFollows = (patch: Record<string, unknown>) => page.evaluate((change) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('fathom-device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('settings', 'readwrite');
      const store = tx.objectStore('settings');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        const key = (keys.result as string[]).find((k) => k.startsWith('communities:'));
        if (!key) return reject(new Error('no follows saved'));
        const get = store.get(key);
        get.onsuccess = () => {
          const saved = JSON.parse(get.result as string) as { follows: Record<string, unknown>[] };
          for (const f of saved.follows) Object.assign(f, change);
          store.put(JSON.stringify(saved), key);
        };
      };
    };
  }), patch);
  await patchFollows({ readAt: 1, share: { children: ['ab'.repeat(32)], mode: 'check', skips: [] } });
  const sharedOff = rec.proxy.now();
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await toCalendar();
  await expect.poll(() => outcomes(sharedContacts(sharedOff), shared), { timeout: 60_000, message: 'layer off but shared with children: Calendar reads it when it opens' }).toEqual(new Set(['routed']));
  await page.waitForTimeout(2_000);
  for (const filter of relay.connections.flatMap((c) => c.reads).flatMap((read) => read.filters)) expect(filter.authors).toEqual([pub]);
  await patchFollows({ readAt: 1, stopped: true });
  const stopped = rec.proxy.now(), before = relay.connections.length;
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await toCalendar();
  await page.waitForTimeout(5_000);
  expect(sharedContacts(stopped), 'a stopped calendar is not contacted, even when shared with children').toEqual([]);
  expect(relay.connections.length).toBe(before);
  expect(relay.received.some((frame) => frame.startsWith('["AUTH"')), 'no AUTH answer').toBe(false);
  expect(harness.unexpectedProblems()).toEqual([]);
  const { hosts } = await finish(rec);
  expect(unexpectedContacts(hosts, set(signerHosts(), [shared])), 'beyond the declared hosts, only the relay the code names').toEqual([]);
});

test('the online block check: /verify contacts no explorer until the press, then only the one chosen, and nothing of the evidence file leaves', async () => {
  test.setTimeout(300_000);
  const [first, second] = explorerHosts() as [string, string];
  // An evidence file made in Node (two items in one batch), with a proof over that batch that names block 358391, and an explorer fixture whose block for that height carries the batch id as its merkle root.
  const { file, batch1 } = validBundle('contacts-verify');
  const dir = tempDir('contacts-verify'); mkdirSync(dir, { recursive: true });
  const path = join(dir, 'stamped.fathom-proof');
  writeFileSync(path, JSON.stringify({ ...file, timestamps: [{ batch: batch1.id, ots: proofForBatch(batch1.id).toString('base64') }] }));
  const fixture = await createExplorerServer({ tls, chain: new Map([[358391, fakeBlock(batch1.id)]]) });
  const rec = await launchRecorded('verify-online');
  try {
    for (const host of [first, second]) rec.proxy.route(host.replace(/:\d+$/, ''), fixture.port);
    const { page } = await openDevice(rec, 'V');
    await page.goto('/verify');
    await expect(page.getByRole('heading', { level: 1, name: 'Check evidence' })).toBeVisible({ timeout: 60_000 });
    await page.locator('#verify-file').setInputFiles(path);
    await expect(page.getByRole('heading', { level: 2, name: /items have a Bitcoin timestamp, not checked against Bitcoin$/ })).toBeVisible({ timeout: 60_000 });
    // A file read, and the button on screen: nothing has been contacted, by any of the records.
    await page.waitForTimeout(4_000);
    expect([...rec.proxy.contacts, ...rec.routed], 'nothing is contacted before the press').toEqual([]);
    expect(fixture.requests).toEqual([]);
    // The press, on the second explorer: that host, and only that host, is contacted.
    const mark = rec.proxy.now();
    await page.getByLabel('Block explorer').selectOption(second.replace(/:\d+$/, ''));
    await page.getByRole('button', { name: /^Check online with / }).click();
    await expect(page.getByRole('heading', { level: 2, name: new RegExp(`items have a Bitcoin timestamp matching ${second.replace(/:\d+$/, '').replace(/\./g, '\\.')}$`) })).toBeVisible({ timeout: 60_000 });
    // The item with two versions: its version list says the same as its own line (no version keeps "not checked against Bitcoin" beside a match).
    await page.getByText('Versions: 2').click();
    await expect(page.getByText(new RegExp(`^Anchored in Bitcoin block 358391, .+, according to ${second.replace(/:\d+$/, '').replace(/\./g, '\\.')}$`))).toHaveCount(4);
    await expect(page.getByText('Bitcoin block 358391, not checked against Bitcoin')).toHaveCount(0);
    const pressed = since(rec, mark);
    expect(hostsOf(pressed)).toEqual(new Set([second]));
    expect(outcomes(pressed, second)).toEqual(new Set(['routed']));
    expect(fixture.requests, 'the height, then that block\'s header, and nothing else').toEqual(['/api/block-height/358391', `/api/block/${fakeBlock(batch1.id).hash}/header`]);
    expect(harness.unexpectedProblems()).toEqual([]);
    const { hosts } = await finish(rec);
    expect(unexpectedContacts(hosts, set([second])), 'only the chosen explorer').toEqual([]);
    expect(hosts.has(first), 'the other explorer was never contacted').toBe(false);
    expect(rec.proxy.contacts.every((c) => c.host === second)).toBe(true);
  } finally { await fixture.close(); }
});

test('mode 1, failure, no network: every attempt is a refused signer socket, and the device keeps working', async () => {
  test.setTimeout(300_000);
  const rec = await launchRecorded('mode1-offline');
  const { page, signer, state } = await openDevice(rec, 'A');
  await signIn(page, signer);
  await firstRunAnswers(page, { name: 'Rowan' });
  await expect.poll(() => signer.methods.filter((m) => m.startsWith('sign_event')).length, { timeout: 60_000 }).toBeGreaterThan(0);
  // The network goes: the signer sockets close at once and the proxy would refuse any name.
  state.down = true; rec.proxy.setNetworkDown(true);
  const mark = rec.proxy.now();
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => since(rec, mark).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(8_000);
  const down = since(rec, mark);
  expect(down.every((c) => c.outcome === 'refused'), `with no network, every attempt is refused: ${JSON.stringify(down.map((c) => [c.host, c.outcome]))}`).toBe(true);
  expect(unexpectedContacts(hostsOf(down), set(signerHosts())), 'and each is at a signer relay').toEqual([]);
  expect(problemsBesidesRefusals()).toEqual([]);
  const { hosts } = await finish(rec);
  expect(rec.proxy.contacts, 'mode 1 has no family relay and no media server, offline as online').toEqual([]);
  expect(unexpectedContacts(hosts, set(signerHosts()))).toEqual([]);
});

test('positive control: a contact the allowed set does not name is recorded by the proxy and the net-log, from the page and from a Worker, and fails the assertion', async () => {
  test.setTimeout(180_000);
  const rec = await launchRecorded('control');
  const { page } = await openDevice(rec, 'A');
  // A blank page, not the app's: the app's own policy (connect-src, worker-src) would stop these before the network, and the point here is that the recorder sees what reaches it.
  await page.goto('about:blank');
  await page.evaluate(async () => {
    await fetch('https://extra-page.example/x').catch(() => {});
    const worker = new Worker(URL.createObjectURL(new Blob(["fetch('https://extra-worker.example/x').catch(() => {}); try { new WebSocket('wss://extra-socket.example/') } catch (e) {}"])));
    await new Promise((done) => setTimeout(done, 2_000));
    worker.terminate();
  });
  await page.waitForTimeout(1_000);
  const { hosts, netLog } = await finish(rec);
  const extras = ['extra-page.example:443', 'extra-socket.example:443', 'extra-worker.example:443'];
  expect(unexpectedContacts(hosts, set(signerHosts())), 'the assertion that mode 1 passes fails on these').toEqual(extras);
  expect([...rec.proxy.contacts.map((c) => c.host)].sort(), 'the proxy saw all three').toEqual(extras);
  expect(rec.proxy.contacts.every((c) => c.outcome === 'refused'), 'and refused them: nothing was contacted').toBe(true);
  expect([...netLog.requested].filter((host) => extras.includes(host)).sort(), 'the net-log saw them too').toEqual(extras);
});

test('positive control: a lookup around the proxy is seen by the net-log witness, which the proxy and the routes never record', async () => {
  test.setTimeout(180_000);
  const rec = await launchRecorded('control-lookup', { bypass: ['direct-control.example'] });
  const { page } = await openDevice(rec, 'A');
  await page.goto('about:blank');
  await page.evaluate(async () => {
    await fetch('https://direct-control.example/x').catch(() => {});
    await new Promise((done) => setTimeout(done, 2_000));
  });
  await page.waitForTimeout(1_000);
  const hosts = rec.hosts();
  const netLog = await rec.closeAndReadNetLog();
  expect([...hosts], 'neither the proxy nor a route saw it').toEqual([]);
  expect(netLog.lookups, 'but the browser looked a name up for itself, and the witness counts it').toBeGreaterThan(0);
  expect([...netLog.requested], 'and its URL request is in the log under the name').toContain('direct-control.example:443');
});

/** A peer connection that asks a STUN server for its address, and waits for the candidates. */
const startPeerConnection = async (page: Page, stun: string): Promise<void> => {
  await page.evaluate(async (server) => {
    const connection = new RTCPeerConnection({ iceServers: [{ urls: server }] });
    connection.createDataChannel('x');
    await connection.setLocalDescription(await connection.createOffer());
    await new Promise((done) => setTimeout(done, 4_000));
    connection.close();
  }, stun);
};

/** A STUN server on this machine that counts what it is asked. Nothing is answered. */
async function listenForStun(): Promise<{ port: number; received(): number; close(): void }> {
  const socket = createSocket('udp4');
  let count = 0;
  socket.on('message', () => { count += 1; });
  await new Promise<void>((done) => socket.bind(0, '127.0.0.1', done));
  return { port: socket.address().port, received: () => count, close: () => socket.close() };
}

test('WebRTC: a peer connection asks a STUN server where the browser allows it, and the policy the contact test runs under stops it', async () => {
  test.setTimeout(180_000);
  const server = await listenForStun();
  try {
    // The control: with the browser's default policy the page's peer connection does reach a STUN server (on this machine), so the shell does start WebRTC and a count of zero below means something.
    const open = await launchRecorded('webrtc-open', { openWebrtc: true });
    const free = await openDevice(open, 'A');
    await free.page.goto('about:blank');
    await startPeerConnection(free.page, `stun:127.0.0.1:${server.port}`);
    await open.closeAndReadNetLog();
    expect(server.received(), 'without the policy the peer connection reaches the STUN server').toBeGreaterThan(0);

    const before = server.received();
    const held = await launchRecorded('webrtc-policy');
    const bound = await openDevice(held, 'A');
    await bound.page.goto('about:blank');
    await startPeerConnection(bound.page, `stun:127.0.0.1:${server.port}`);
    await startPeerConnection(bound.page, 'stun:stun-control.example:3478');
    const log = await held.closeAndReadNetLog();
    expect(server.received() - before, 'with the policy of the contact test it reaches nothing').toBe(0);
    expect(held.hosts(), 'and neither the proxy nor a route saw a contact').toEqual(new Set());
    expect(log.lookups, 'nor did the browser look a name up').toBe(0);
  } finally { server.close(); }
});

test('mode 2, normal: the host, the signer relays, and the relays and media server the family chose', async () => {
  test.setTimeout(420_000);
  const rec = await launchRecorded('mode2');
  const family = await familyFixtures(rec);
  const { page, signer } = await openDevice(rec, 'A');
  await restoreMode2(page, signer, family, 'mode2');
  await writePhotoEntry(page, 'Photo from A');
  await expect.poll(() => family.blossom.blobs().length, { timeout: 90_000 }).toBe(1);
  await page.waitForTimeout(4_000);
  expect(harness.unexpectedProblems()).toEqual([]);
  const { hosts } = await finish(rec);
  expect(unexpectedContacts(hosts, set(signerHosts(), familyHosts()))).toEqual([]);
  expect([...hosts].sort(), 'each of them was used').toEqual([...set(signerHosts(), familyHosts())].sort());
  expect(rec.proxy.contacts.every((c) => c.outcome === 'routed'), 'every family contact reached its fixture').toBe(true);
});


test('fallback: a relay that drops and then refuses, and a media server that fails, still contact only what the family chose and the signer relays', async () => {
  test.setTimeout(420_000);
  const rec = await launchRecorded('fallback');
  const family = await familyFixtures(rec);
  const [badRelay, goodRelay] = chosenRelays().slice(0, 2).map(hostPortOf) as [string, string];
  const mediaHost = hostPortOf(chosenMedia()[0]!);
  rec.proxy.set(new URL(chosenRelays()[0]!).hostname, 'drop');
  rec.proxy.set(new URL(chosenMedia()[0]!).hostname, 'refuse');
  const { page, signer } = await openDevice(rec, 'A');
  // One relay of the two can't be read, so the restore waits and goes on only after a yes (02 §2). The device then syncs through the one that works.
  await signIn(page, signer);
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  const dir = tempDir('contacts-fallback'); mkdirSync(dir, { recursive: true });
  const { path } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: chosenRelays().slice(0, 2), media: chosenMedia(), facts: 1 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(path);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/hasn't finished reading what your old device sent to/)).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Go on without it', exact: true }).click();
  await page.getByRole('button', { name: 'Yes, go on without it', exact: true }).click();
  await expect(page.getByText(/until the restore is done|until it is done/)).toHaveCount(0, { timeout: 60_000 });
  await expect.poll(() => family.relays[1]!.events().length, { timeout: 60_000 }).toBeGreaterThan(0);
  await writePhotoEntry(page, 'Photo, media server down');
  await expect.poll(() => rec.proxy.contacts.filter((c) => c.host === mediaHost).length, { timeout: 90_000 }).toBeGreaterThan(0);
  // The relay now refuses instead of dropping: a reload makes the lanes try it again.
  rec.proxy.set(new URL(chosenRelays()[0]!).hostname, 'refuse');
  const mark = rec.proxy.now();
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => outcomes(since(rec, mark), badRelay).has('refused'), { timeout: 60_000 }).toBe(true);
  await page.waitForTimeout(4_000);
  expect(problemsBesidesRefusals()).toEqual([]);
  const { hosts, contacts } = await finish(rec);
  expect(unexpectedContacts(hosts, set(signerHosts(), familyHosts())), 'no fallback to a name the family did not choose').toEqual([]);
  expect(outcomes(contacts, badRelay), 'the bad relay was dropped, then refused').toEqual(new Set(['dropped', 'refused']));
  expect(outcomes(contacts, mediaHost), 'the media server was refused, never reached').toEqual(new Set(['refused']));
  expect(outcomes(contacts, goodRelay), 'and the good relay was used').toEqual(new Set(['routed']));
  expect(family.blossom.blobs(), 'nothing reached the failing media server').toEqual([]);
});

test('failure, no network: every attempt is refused, and each is at a name the build may contact', async () => {
  test.setTimeout(420_000);
  const rec = await launchRecorded('offline');
  const family = await familyFixtures(rec);
  const { page, signer, state } = await openDevice(rec, 'A');
  await restoreMode2(page, signer, family, 'offline');
  // The network goes: the proxy refuses every name, and the signer sockets close at once.
  state.down = true; rec.proxy.setNetworkDown(true);
  const mark = rec.proxy.now();
  await page.reload();
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await writeEntryOffline(page);
  await expect.poll(() => since(rec, mark).length, { timeout: 60_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(8_000);
  const down = since(rec, mark);
  expect(down.every((c) => c.outcome === 'refused'), `with no network, every attempt is refused: ${JSON.stringify(down.map((c) => [c.host, c.outcome]))}`).toBe(true);
  expect(problemsBesidesRefusals()).toEqual([]);
  const { hosts } = await finish(rec);
  expect(unexpectedContacts(hosts, set(signerHosts(), familyHosts()))).toEqual([]);
});

async function writeEntryOffline(page: Page): Promise<void> {
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Written with no network');
  await page.locator('#entry-text').fill('The device keeps working.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
}

test('leaving mode 2: the old relays are contacted for the 30 days, and not after them (the page clock moved on)', async () => {
  test.setTimeout(480_000);
  const rec = await launchRecorded('leaving');
  const family = await familyFixtures(rec);
  const { page, signer } = await openDevice(rec, 'A');
  await page.clock.install();
  await restoreMode2(page, signer, family, 'leaving');
  const [relayOne, relayTwo] = chosenRelays().slice(0, 2).map(hostPortOf) as [string, string];
  await nav(page, '/settings');
  await page.locator('a[href="/settings/storage"]').first().click();
  const mark = rec.proxy.now();
  await page.getByRole('button', { name: 'Switch to this device only' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Switch to this device only' }).click();
  await expect(page.getByText('This device only', { exact: true })).toBeVisible({ timeout: 60_000 });
  // The farewell goes to the old relays, which the build may still contact.
  await expect.poll(() => [relayOne, relayTwo].every((host) => since(rec, mark).some((c) => c.host === host)), { timeout: 90_000 }).toBe(true);
  await page.waitForTimeout(5_000);
  expect(unexpectedContacts(hostsOf(since(rec, mark)), set(signerHosts(), [relayOne, relayTwo])), 'within the 30 days: the signer relays and the old relays').toEqual([]);

  // Thirty-two days on: the old relays are no longer contacted; mode 1 is the signer relays alone.
  // In two steps: the page clock's tick is a 32-bit number of milliseconds, which 31 days (2.68e9) overflows.
  await page.clock.fastForward(16 * 86_400_000);
  await page.clock.fastForward(16 * 86_400_000);
  const later = rec.proxy.now();
  await page.goto('/');
  await expect(page.getByRole('heading', TODAY)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => since(rec, later).some((c) => signerHosts().includes(c.host)), { timeout: 60_000 }).toBe(true);
  await page.waitForTimeout(10_000);
  const after = since(rec, later);
  expect(unexpectedContacts(hostsOf(after), set(signerHosts())), 'after the 30 days, only the signer relays').toEqual([]);
  expect(problemsBesidesRefusals()).toEqual([]);
  const { hosts } = await finish(rec);
  expect(unexpectedContacts(hosts, set(signerHosts(), [relayOne, relayTwo]))).toEqual([]);
});

test('a child\'s profile on a device a guardian set up opens no signer connection, and contacts only the family\'s relays', async () => {
  test.setTimeout(540_000);
  const childRelays: Partial<RelayOptions> = { auth: { kinds: [4460, 1059], req: (filters) => filters.some((filter) => filter['#v'] !== undefined) } };
  const recA = await launchRecorded('child-guardian');
  const recB = await launchRecorded('child-device');
  const family = await familyFixtures(recA, childRelays);
  routeFamily(recB, family);
  const { page: a, signer } = await openDevice(recA, 'A');
  await signIn(a, signer);
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('contacts-child'); mkdirSync(dir, { recursive: true });
  const fixture = await makeChildFamilyFixture(dir, 'family.fathom', { relays: chosenRelays().slice(0, 2) });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(fixture.path);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(a); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', TODAY)).toBeVisible({ timeout: 120_000 });
  await restoreOver(a);

  // The guardian shows Sam's code; the child's own device scans it. B has no sign-in: it is a child's device.
  await nav(a, '/settings');
  await a.locator('a[href="/settings/family"]').first().click();
  await a.getByRole('link', { name: 'Set up Sam’s device', exact: true }).click();
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  const code = await a.locator('svg.qr').screenshot({ timeout: 60_000 });

  const stateB = { down: false };
  const { context: bContext, page: b } = await harness.openDevice(recB.browser, 'B');
  instrument(bContext, recB, stateB);
  // Any socket to a signer relay from the child's device is recorded and closed; the assertion is that there is none.
  await bContext.routeWebSocket(new RegExp('^(' + markedSignerRelays(root).map((url) => url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|') + ')/?$'), (ws) => { void ws.close(); });
  await cameraShowing(bContext, code);
  await b.goto('/setup');
  await b.getByRole('link', { name: 'Set this up as a child\'s device', exact: true }).click();
  await b.getByRole('button', { name: 'Scan the guardian’s code', exact: true }).click();
  const words = b.locator('#target-words');
  await expect(words).toBeVisible({ timeout: 60_000 });
  await expect(a.locator('#source-words')).toHaveText((await words.textContent())!.trim(), { timeout: 60_000 });
  await a.getByRole('button', { name: 'The words match — set up this device', exact: true }).click();
  await expect(a.locator('#child-device-setup-delivery')).toHaveText('The setup data is sent. Sam’s device can finish now.', { timeout: 120_000 });
  await b.getByRole('button', { name: 'Receive setup data', exact: true }).click();
  await expect(b.getByRole('heading', TODAY)).toBeVisible({ timeout: 180_000 });
  // Sam's profile is open: let it run, then open it again.
  await expect.poll(() => recB.proxy.contacts.length, { timeout: 60_000 }).toBeGreaterThan(0);
  const mark = recB.proxy.now();
  await b.reload();
  await expect(b.getByRole('heading', TODAY)).toBeVisible({ timeout: 120_000 });
  await b.waitForTimeout(10_000);
  expect(since(recB, mark).length, 'the opened profile is talking to the family relays').toBeGreaterThan(0);

  const guardian = await finish(recA);
  const child = await finish(recB);
  // The guardian: the signer relays and the family's. The child's device: the family's relays, and no signer relay by any record.
  expect(unexpectedContacts(guardian.hosts, set(signerHosts(), familyHosts()))).toEqual([]);
  expect(signerHosts().filter((host) => guardian.hosts.has(host)), 'the guardian\'s device uses the signer relays').not.toEqual([]);
  expect(unexpectedContacts(child.hosts, set(familyHosts())), 'the child\'s device: only the family\'s servers').toEqual([]);
  expect(signerHosts().filter((host) => child.hosts.has(host)), 'no signer connection on the child\'s device').toEqual([]);
  expect(recB.routed, 'not even an attempt at a signer socket').toEqual([]);
  expect([...child.netLog.requested].filter((host) => signerHosts().includes(host)), 'and none in the browser\'s own log').toEqual([]);
});
