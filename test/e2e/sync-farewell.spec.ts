import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { addDeviceByCamera, authRelay, createHarness } from './fixtures/two-device';
import { firstRun, nav, writeEntry } from './helpers';

// Spec 05 §1 (M4 task 11b, 2 -> 1): moving back to "this device only" stops sync for every device. The device that switched publishes the version that switched,
// once, to the relays it left (its `family` fact and its envelopes), so the family's other devices learn that sync stopped; then nothing else is sent. One adult on
// device A (sync on, two fixture relays) adds device B by camera; A switches to this device only; B, with no button pressed, follows the record to mode 1 and its
// Sync panel says the family uses one device only; an entry A writes afterwards reaches no relay.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const SLOW = { timeout: 90_000 };
let relays: RelayFixture[] = [];
let a: Page, b: Page, bContext: BrowserContext;

async function openSettings(page: Page, section: 'storage' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
/** EVENT frames a relay received, stored or not: the relay dedupes what it stores, so only the frames show a re-send. */
const eventFrames = (relay: RelayFixture): number => relay.received.filter((frame) => frame.startsWith('["EVENT"')).length;
const recordEnvelopes = (relay: RelayFixture): number => relay.events().filter((event) => event.kind === 1059).length;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(480_000);
  await harness.start();
  // The second relay demands AUTH for facts and gift wraps: the farewell must answer it with the device key (spec 02 §3, 05 §6).
  relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls, ...authRelay })]);
  a = (await harness.openDevice(browser, 'A')).page;
  await firstRun(a, { name: 'Rowan' });
  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await a.getByRole('button', { name: 'Review change' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
  await writeEntry(a, { title: 'Written before B', text: 'Only A exists.' });
  const added = await addDeviceByCamera(harness, browser, a, relays, 'sync-farewell');
  b = added.b; bContext = added.bContext;
});
test.afterEach(async ({}, info) => {
  await harness.report(info);
  if (info.status === info.expectedStatus) return;
  for (const [name, page] of [['A', a], ['B', b]] as const) {
    // The panel reads "Loading" (and so shows no relay as in use) until the status has come in; dump it only after, or the dump says nothing about the lanes.
    try {
      await openSettings(page, 'sync');
      await expect(page.locator('section[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
      console.log(`${name} Sync panel:\n${await page.locator('main').innerText()}`);
    } catch (error) { console.log(`${name} Sync panel unreadable: ${String(error)}`); }
  }
  // What each relay saw of the device sockets: which are open and what they asked to read (the live lanes' REQs), so a device that was not listening shows.
  relays.forEach((relay, index) => console.log(`relay ${index} connections: ${JSON.stringify(relay.connections.map((connection) => ({ id: connection.id, open: connection.open, reads: connection.reads.map((read) => ({ kinds: read.filters.map((filter) => filter.kinds), since: read.filters.map((filter) => filter.since) })) })))}`));
  relays.forEach((relay, index) => console.log(`relay ${index}: ${JSON.stringify(Object.entries(relay.events().reduce<Record<number, number>>((count, event) => ({ ...count, [event.kind]: (count[event.kind] ?? 0) + 1 }), {})))}`));
});
test.afterAll(async () => { await harness.stop(); });

test('A switches to this device only: the switching version reaches the old relays, B follows it and shows sync stopped, and nothing more is sent', async () => {
  test.setTimeout(300_000);
  // B is syncing in mode 2 first.
  await openSettings(b, 'storage');
  await expect(b.getByText('Public relays and media servers', { exact: true })).toBeVisible(SLOW);
  const factsBefore = relays.map((relay) => relay.events().filter((event) => event.kind === 4460).length);
  const wrapsBefore = relays.map(recordEnvelopes);

  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Switch to this device only' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Switch to this device only' }).click();
  await expect(a.getByText('This device only', { exact: true })).toBeVisible({ timeout: 60_000 });

  // The farewell: the switching version's `family` fact and its envelopes reach both old relays (the second demands AUTH and refuses an unauthenticated EVENT, so its copy proves the device key answered).
  for (const [index, relay] of relays.entries()) {
    await expect.poll(() => relay.events().filter((event) => event.kind === 4460).length, SLOW).toBeGreaterThan(factsBefore[index]!);
    await expect.poll(() => recordEnvelopes(relay), SLOW).toBeGreaterThan(wrapsBefore[index]!);
  }

  // Done: every old relay has answered the version, so after a quiet stretch no further EVENT frame goes to either (the receipts were saved, AUTH answered).
  await expect.poll(async () => { const before = relays.map(eventFrames); await a.waitForTimeout(10_000); return relays.map(eventFrames).join() === before.join(); }, { ...SLOW, intervals: [0] }).toBe(true);
  const done = relays.map(eventFrames);

  // B learns that sync stopped, with no button: its Storage says this device only and its Sync panel lists no servers.
  await nav(b, '/log'); // Storage follows the accepted record as it changes (it is fed by the session's snapshot), so this is only the way back to the page
  await openSettings(b, 'storage');
  await expect(b.getByText('This device only', { exact: true })).toBeVisible({ timeout: 120_000 });
  await openSettings(b, 'sync');
  await expect(b.getByText('None. You use this device only.')).toBeVisible(SLOW);

  // Then nothing else is sent: an entry A writes now reaches no relay.
  const settled = relays.map((relay) => relay.events().length);
  await writeEntry(a, { title: 'Written after the switch', text: 'This device only.' });
  await a.waitForTimeout(8_000);
  expect(relays.map((relay) => relay.events().length)).toEqual(settled);
  expect(relays.map(eventFrames)).toEqual(done);
  void bContext;
});
