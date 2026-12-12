import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from '../e2e/fixtures/app-origin';
import { addDeviceByCamera, createHarness, deviceKeys } from '../e2e/fixtures/two-device';
import { firstRun, nav, png, signerRequests, writeEntry } from '../e2e/helpers';
import { createObserver, firstDelivery, latencyStats, summarise } from './observer';

// Opt-in (M4 task 12b, docs/m4-public-relays.md): the two-device flow of test/e2e/two-device.spec.ts against REAL public relays and Blossom servers plus one relay of our own in Docker.
// It publishes throwaway test data (the test signer's fixed person, fresh device keys, encrypted facts) to public servers, so it only runs on request:
//   test/manual/own-relay/up.sh && npm run e2e:public-relays ; test/manual/own-relay/down.sh
// Environment: FATHOM_PUBLIC_RELAYS=1 (set by the npm script), FATHOM_OWN_RELAY (default wss://localhost:47443), FATHOM_OWN_RELAY_CONTAINER (the TLS container scenario 4c stops, default fathom-12b-caddy), FATHOM_PUBLIC_LOG (default test-results/public-relays; the wire log and the report
// of the run are written there, one file pair per run id).
test.skip(process.env['FATHOM_PUBLIC_RELAYS'] !== '1', 'opt-in: set FATHOM_PUBLIC_RELAYS=1 (npm run e2e:public-relays)');
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const OWN_RELAY = process.env['FATHOM_OWN_RELAY'] ?? 'wss://localhost:47443';
// FATHOM_PUBLIC_RELAY_LIST (comma separated) replaces the public relays, FATHOM_PUBLIC_MEDIA_LIST the media servers (to run the same flow against another set).
const PUBLIC_RELAYS = process.env['FATHOM_PUBLIC_RELAY_LIST']?.split(',') ?? ['wss://relay.primal.net', 'wss://relay.ditto.pub'];
const RELAYS = [OWN_RELAY, ...PUBLIC_RELAYS];
const MEDIA = process.env['FATHOM_PUBLIC_MEDIA_LIST']?.split(',') ?? ['https://blossom.ditto.pub', 'https://blossom.yakihonne.com'];
const LOG_DIR = process.env['FATHOM_PUBLIC_LOG'] ?? 'test-results/public-relays';
const RUN = Date.now().toString(36);
// Entry titles carry the run id so the cleanup finds exactly this run's entries.
const title = (name: string): string => `T12b ${RUN} ${name}`;
const SLOW = { timeout: 180_000 };

const harness = createHarness();
const observer = createObserver();
// Every device the harness opens is watched from its first frame (B is opened inside the add-a-device ceremony).
const openDevice = harness.openDevice.bind(harness);
harness.openDevice = async (browser, name) => {
  const device = await openDevice(browser, name);
  const label = name.startsWith('B') ? 'B' : name;
  observer.watch(device.page, label);
  observer.watchHttp(device.context, label, MEDIA.map(hostOf));
  return device;
};
const hostOf = (url: string): string => new URL(url.replace(/^wss:/, 'https:')).host;
const timings: { step: string; ms: number; note?: string }[] = [];
const reports: Record<string, unknown> = {};
let a: Page, b: Page, aContext: BrowserContext, bContext: BrowserContext;
let aDevice = '', bDevice = '', ceremonyFrom = 0;

const entryLink = (page: Page, text: string) => page.getByRole('link', { name: new RegExp(text) });
const openLog = (page: Page) => nav(page, '/log');
async function openSettings(page: Page, section: 'storage' | 'family' | 'devices' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
/** Runs a step and records how long it took, whether it passed or not. */
async function timed<T>(step: string, run: () => Promise<T>): Promise<T> {
  const began = Date.now();
  try { return await run(); } finally { timings.push({ step, ms: Date.now() - began }); console.log(`[12b] ${step}: ${Date.now() - began} ms`); }
}
async function syncPanel(page: Page): Promise<string> {
  await openSettings(page, 'sync');
  await page.waitForTimeout(2_000);
  return page.locator('main').innerText();
}
/** Time (ms) from `from` until the entry appears in the Log of a page. If it is not there after 20 s, the page's Sync panel is kept in the report and the Log is opened again (an in-app navigation, no reload)
 * to tell a late arrival from a list that did not refresh. */
async function appearsAfter(page: Page, text: string, from: number): Promise<number> {
  const link = entryLink(page, text);
  const quick = await link.waitFor({ timeout: 20_000 }).then(() => true, () => false);
  if (!quick) {
    const panel = await syncPanel(page);
    await openLog(page);
    const afterNavigation = await link.waitFor({ timeout: 5_000 }).then(() => true, () => false);
    reports[`late: ${text}`] = { afterMs: observer.now() - from, visibleAfterReopeningLog: afterNavigation, syncPanel: panel };
    console.log(`[12b] late arrival of "${text}": not there after 20 s; visible after reopening the Log: ${afterNavigation}`);
  }
  await expect(link).toBeVisible({ timeout: 300_000 });
  return observer.now() - from;
}
/** Writes and saves an entry; returns the time (ms) at the click that saves it. */
async function saveEntry(page: Page, entry: { title: string; text: string }): Promise<number> {
  await openLog(page);
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill(entry.title);
  await page.locator('#entry-text').fill(entry.text);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const mark = observer.now();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  return mark;
}
function saveReport(): void {
  mkdirSync(LOG_DIR, { recursive: true });
  const relays = summarise(observer.events);
  const leftovers = observer.events.filter((e) => e.dir === 'out' && e.type === 'EVENT').map((e) => `${e.host} kind ${e.kind} ${e.id}`);
  const uniqueIds = [...new Set(observer.events.filter((e) => e.dir === 'out' && e.type === 'EVENT').map((e) => `${e.kind}:${e.id}`))];
  const blossom = observer.events.filter((e) => e.dir === 'http');
  writeFileSync(`${LOG_DIR}/report-${RUN}.json`, JSON.stringify({ run: RUN, relays: RELAYS, media: MEDIA, timings, scenarios: reports, perRelay: relays, blossom, publishedEventIds: uniqueIds, publishedPerRelay: leftovers.length }, null, 1));
  observer.save(LOG_DIR, `wire-${RUN}`);
  for (const r of relays) console.log(`[12b] relay ${r.host}: connections ${r.connections}, closes ${r.closes}, errors ${r.errors}; EVENT out ${r.eventsSent} (OK ${r.oks.accepted}, refused ${r.oks.refused}); OK latency ${latencyStats(r.oks.latencyMs)}; EVENT in ${r.eventsReceived}; REQ ${r.reqs}, NEG-OPEN ${r.negOpen}; CLOSED ${JSON.stringify(r.closed)}; NOTICE ${JSON.stringify(r.notices)}; AUTH ${JSON.stringify(r.auth)}; NEG-ERR ${JSON.stringify(r.negErr)}; refusals ${JSON.stringify(r.oks.refusals)}`);
  for (const e of blossom) console.log(`[12b] media ${e.t} ms ${e.device} ${e.type} ${e.host} ${e.note}`);
  console.log('[12b] timings\n' + timings.map((t) => `  ${t.step}: ${t.ms} ms${t.note ? ' (' + t.note + ')' : ''}`).join('\n'));
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(1_200_000);
  await harness.start();
  const deviceA = await harness.openDevice(browser, 'A');
  a = deviceA.page; aContext = deviceA.context;
  await firstRun(a, { name: 'Rowan' });

  // Scenario 1: switch to mode 2 naming the own relay, two public relays, and two media servers (the family record's mode-2 servers).
  await openSettings(a, 'storage');
  const before = (await signerRequests(a)).filter((r) => r === 'sign_event:4464').length;
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(RELAYS.join('\n'));
  await a.getByRole('textbox', { name: 'Media servers', exact: true }).fill(MEDIA.join('\n'));
  await a.getByRole('button', { name: 'Review change' }).click();
  const switched = Date.now();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await timed('1 switch to mode 2 (record signed, mode-2 view shown)', async () => {
    await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 120_000 });
    await expect.poll(async () => (await signerRequests(a)).filter((r) => r === 'sign_event:4464').length, { timeout: 120_000 }).toBe(before + 1);
  });
  timings[timings.length - 1]!.ms = Date.now() - switched;
  aDevice = (await deviceKeys(a))[0]!;
  await writeEntry(a, { title: title('before B'), text: 'Only A exists.' });

  // Scenario 2: B joins by camera over the relays (the ceremony waits for each wrap to arrive through whatever relay delivers it first).
  const began = Date.now();
  ceremonyFrom = observer.now();
  // No fixture relays to inspect: an empty list makes the ceremony's "every relay holds it" polls pass at once, and its screens still wait for the real delivery.
  const added = await addDeviceByCamera(harness, browser, a, [], 'public');
  b = added.b; bContext = added.bContext; bDevice = added.bDevice;
  timings.push({ step: '2 add B by camera (whole ceremony)', ms: Date.now() - began });
  console.log(`[12b] 2 add B by camera: ${Date.now() - began} ms`);
});
test.afterEach(async ({}, info) => {
  harness.report(info);
  if (info.status !== info.expectedStatus) {
    for (const [name, page] of [['A', a], ['B', b]] as const) {
      try { console.log(`${name} Sync panel:\n${await syncPanel(page)}`); } catch (error) { console.log(`${name} Sync panel unreadable: ${String(error)}`); }
    }
  }
});
test.afterAll(async () => {
  try { saveReport(); } catch (error) { console.log('[12b] report failed: ' + String(error)); }
  await harness.stop();
});

test('2: B was added by camera and holds the family, mode 2, the three servers and the entry written before it existed', async () => {
  test.setTimeout(600_000);
  await timed('2 B shows the entry written before it', async () => {
    await openLog(b);
    await expect(entryLink(b, title('before B'))).toBeVisible({ timeout: 300_000 });
  });
  await openSettings(b, 'storage');
  for (const relay of RELAYS) await expect(b.locator('code.server-address').filter({ hasText: relay })).toBeVisible();
  for (const server of MEDIA) await expect(b.locator('code.server-address').filter({ hasText: server })).toBeVisible();
  reports['2 first delivery of setup data to B (ms after the ceremony)'] = firstDelivery(observer.events, 'B', ceremonyFrom, [4460, 1059]);
});

test('3: live: an entry written on A shows on B and one written on B shows on A, with no reload and no button', async () => {
  test.setTimeout(900_000);
  await openLog(b);
  const mark = await saveEntry(a, { title: title('live from A'), text: 'Written on the first device.' });
  const aToB = await timed('3 live A to B (save to visible)', () => appearsAfter(b, title('live from A'), mark));
  reports['3 live A to B'] = { visibleMs: aToB, firstFactDeliveredToB: firstDelivery(observer.events, 'B', mark), okLatencyForA: summarise(observer.since(mark).filter((e) => e.device === 'A')).map((r) => ({ host: r.host, ok: latencyStats(r.oks.latencyMs), refused: r.oks.refusals })) };
  await openLog(a);
  const mark2 = await saveEntry(b, { title: title('live from B'), text: 'Written on the second device.' });
  const bToA = await timed('3 live B to A (save to visible)', () => appearsAfter(a, title('live from B'), mark2));
  reports['3 live B to A'] = { visibleMs: bToA, firstFactDeliveredToA: firstDelivery(observer.events, 'A', mark2), okLatencyForB: summarise(observer.since(mark2).filter((e) => e.device === 'B')).map((r) => ({ host: r.host, ok: latencyStats(r.oks.latencyMs), refused: r.oks.refusals })) };
});

/** Where a device read from after `back`: per relay, its REQ and NEG-OPEN frames and the first fact it sent on (ms after `back`). */
function readsSince(device: string, back: number): Record<string, unknown> {
  const mine = observer.since(back).filter((e) => e.device === device);
  const hosts = [...new Set(mine.map((e) => e.host))];
  return Object.fromEntries(hosts.map((host) => [host, {
    opened: mine.filter((e) => e.host === host && e.dir === 'open').map((e) => e.t - back),
    reads: mine.filter((e) => e.host === host && e.dir === 'out' && (e.type === 'REQ' || e.type === 'NEG-OPEN')).map((e) => `${e.t - back} ms ${e.type} ${e.detail}`),
    negErr: mine.filter((e) => e.host === host && e.type === 'NEG-ERR').map((e) => e.note),
    notices: mine.filter((e) => e.host === host && e.type === 'NOTICE').map((e) => e.note),
    eventsIn: mine.filter((e) => e.host === host && e.dir === 'in' && e.type === 'EVENT').length,
  }]));
}
const dockerRelay = (action: 'stop' | 'start'): void => { execFileSync('docker', [action, process.env['FATHOM_OWN_RELAY_CONTAINER'] ?? 'fathom-12b-caddy'], { stdio: 'ignore' }); };

test('4: catch-up: B offline while A writes, back online shows it; then A offline while B writes, back online shows it', async () => {
  test.setTimeout(1_200_000);
  await bContext.setOffline(true);
  await b.waitForTimeout(2_000);
  await saveEntry(a, { title: title('A wrote while B was away'), text: 'B was not there.' });
  await openLog(b);
  await b.waitForTimeout(5_000);
  await expect(entryLink(b, title('A wrote while B was away'))).toHaveCount(0);
  const back = observer.now();
  await bContext.setOffline(false);
  const bCatchUp = await timed('4 B back online, catches up (online to visible)', () => appearsAfter(b, title('A wrote while B was away'), back));
  const bFirst = firstDelivery(observer.events, 'B', back);
  await b.waitForTimeout(20_000);
  reports['4 B catch-up'] = { visibleMs: bCatchUp, firstFactDelivered: bFirst, perRelay: readsSince('B', back) };

  await aContext.setOffline(true);
  await a.waitForTimeout(2_000);
  await saveEntry(b, { title: title('B wrote while A was away'), text: 'A was not there.' });
  await openLog(a);
  await a.waitForTimeout(5_000);
  await expect(entryLink(a, title('B wrote while A was away'))).toHaveCount(0);
  const backA = observer.now();
  await aContext.setOffline(false);
  const aCatchUp = await timed('4 A back online, catches up (online to visible)', () => appearsAfter(a, title('B wrote while A was away'), backA));
  const aFirst = firstDelivery(observer.events, 'A', backA);
  await a.waitForTimeout(20_000);
  reports['4 A catch-up'] = { visibleMs: aCatchUp, firstFactDelivered: aFirst, perRelay: readsSince('A', backA) };
});

test('4c: catch-up from the public relays alone: our own relay is stopped while B is away, then started again', async () => {
  test.setTimeout(1_200_000);
  let stopped = false;
  try {
    await bContext.setOffline(true);
    dockerRelay('stop'); stopped = true;
    await b.waitForTimeout(2_000);
    await saveEntry(a, { title: title('A wrote with our relay stopped'), text: 'Only the public relays have this.' });
    await openLog(b);
    await b.waitForTimeout(5_000);
    await expect(entryLink(b, title('A wrote with our relay stopped'))).toHaveCount(0);
    const back = observer.now();
    await bContext.setOffline(false);
    const visible = await timed('4c B back online, our relay down (online to visible)', () => appearsAfter(b, title('A wrote with our relay stopped'), back));
    const first = firstDelivery(observer.events, 'B', back);
    await b.waitForTimeout(20_000);
    const down = { visibleMs: visible, firstFactDelivered: first, perRelay: readsSince('B', back), bSyncPanel: await syncPanel(b) };
    dockerRelay('start'); stopped = false;
    // Our relay is back: both devices reconnect to it without a reload and the next entry still crosses.
    const mark = await saveEntry(b, { title: title('B wrote with our relay back'), text: 'All three relays again.' });
    await openLog(a);
    const crossed = await timed('4c B to A after our relay came back (save to visible)', () => appearsAfter(a, title('B wrote with our relay back'), mark));
    await a.waitForTimeout(10_000);
    reports['4c relay down'] = { ...down, relayBack: { crossedMs: crossed, firstFactDeliveredToA: firstDelivery(observer.events, 'A', mark), ownRelayFrames: observer.since(mark).filter((e) => e.host === OWN_RELAY.replace(/^wss:\/\//, '') && e.device === 'A').length } };
  } finally { if (stopped) dockerRelay('start'); }
});

test('5: a family record change made on A (a member renamed) reaches B and shows there', async () => {
  test.setTimeout(900_000);
  await expect(b.getByRole('button', { name: /^Rowan\. Choose whose space to show/ })).toBeVisible();
  await openSettings(a, 'family');
  const row = a.locator('section[aria-labelledby="members-h"] li').filter({ has: a.getByText('Rowan', { exact: true }) });
  await row.getByRole('button', { name: /^Edit .*name and colour$/ }).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Ro');
  await row.getByRole('button', { name: 'Review changes' }).click();
  const mark = observer.now();
  await a.getByRole('dialog').getByRole('button', { name: 'Save name and colour' }).click();
  await timed('5 rename saved on A', () => expect(a.getByRole('button', { name: /^Ro\. Choose whose space to show/ })).toBeVisible({ timeout: 180_000 }));
  await openSettings(b, 'family');
  await timed('5 rename shown on B (save to visible)', async () => {
    await expect(b.locator('section[aria-labelledby="members-h"] li').filter({ has: b.getByText('Ro', { exact: true }) })).toBeVisible({ timeout: 300_000 });
    await expect(b.getByRole('button', { name: /^Ro\. Choose whose space to show/ })).toBeVisible({ timeout: 300_000 });
  });
  reports['5 record change'] = { visibleOnBMs: observer.now() - mark, firstRecordOrFactDeliveredToB: firstDelivery(observer.events, 'B', mark, [4460, 4464, 1059]) };
});

test('6: a photo written on A shows on B (first "on another device" if B is early, then the picture from the family\'s media servers)', async () => {
  test.setTimeout(900_000);
  const picture = png(64, 48);
  await openLog(b);
  const mark = observer.now();
  await a.goto('/log/new');
  await a.locator('#entry-title').fill(title('photo from A'));
  await a.locator('#entry-text').fill('A picture for the other device.');
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: picture });
  await expect(a.locator('ul.attached li')).toHaveCount(1);
  await a.getByRole('button', { name: 'Done', exact: true }).click();
  await a.locator('.actions button.primary').click();
  await expect(a).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(a.getByRole('img', { name: 'Attached photo' })).toBeVisible();
  const saved = observer.now();
  timings.push({ step: '6 photo entry saved on A (save to picture shown on A)', ms: saved - mark });
  // The upload to the media servers (observed over HTTP), then the entry on B.
  await expect.poll(() => observer.events.some((e) => e.dir === 'http' && e.device === 'A' && e.type === 'PUT'), { timeout: 300_000 }).toBe(true);
  const uploaded = observer.now() - saved;
  await openLog(b);
  await entryLink(b, title('photo from A')).click({ timeout: 300_000 });
  const entryOnB = observer.now() - mark;
  const early = await b.getByText(/on another device/i).first().isVisible().catch(() => false);
  await timed('6 photo shown on B (open entry to picture)', () => expect(b.getByAltText('Attached photo')).toBeVisible({ timeout: 300_000 }));
  const media = observer.since(mark).filter((e) => e.dir === 'http');
  reports['6 photo'] = { firstUploadSeenAfterSaveMs: uploaded, entryOnBMs: entryOnB, sawOnAnotherDeviceFirst: early, pictureOnBMs: observer.now() - mark, http: media.map((e) => `${e.t - mark} ms ${e.device} ${e.type} ${e.host} ${e.note}`) };
  const sizes = await b.getByAltText('Attached photo').evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]);
  expect(sizes).toEqual([64, 48]);
});

test('7: removing B from A in Settings, Devices: B stops receiving what A writes afterwards, and A keeps what it wrote before', async () => {
  test.setTimeout(1_200_000);
  await openSettings(a, 'devices');
  const row = a.locator('li').filter({ has: a.getByRole('button', { name: 'Remove this device' }) });
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Remove this device' }).click();
  const mark = observer.now();
  await a.getByRole('dialog').getByRole('button', { name: 'Remove the device' }).click();
  await timed('7 B removed (confirm to "is removed and Fathom changed your keys")', () => expect(a.getByText(/is removed and Fathom changed your keys/)).toBeVisible({ timeout: 600_000 }));
  await expect(a.locator('li').filter({ has: a.getByText('Removed', { exact: true }) })).toHaveCount(1);
  const problemsFrom = harness.problems.length;
  await writeEntry(a, { title: title('after B was removed'), text: 'Only the remaining devices can read this.' });
  await openSettings(b, 'sync');
  await timed('7 B counts the new facts as waiting for keys', () => expect(b.getByText(/^[1-9]\d* waiting for keys$/)).toBeVisible({ timeout: 300_000 }));
  await openLog(b);
  await expect(entryLink(b, title('after B was removed'))).toHaveCount(0);
  await openLog(a);
  await expect(entryLink(a, title('after B was removed'))).toBeVisible();
  for (const text of ['before B', 'live from A', 'A wrote while B was away']) await expect(entryLink(a, title(text))).toBeVisible();
  reports['7 removal'] = { removedAndKeysChangedMs: observer.now() - mark, bSyncPanel: await syncPanel(b), aSyncPanel: await syncPanel(a) };
  expect(harness.problems.slice(problemsFrom)).toEqual([]);
});

test('8: A deletes this run\'s test entries (deletion requests go out only after settling, so NIP-09 is not observed in this run)', async () => {
  test.setTimeout(900_000);
  const wire = observer.events.length;
  let deleted = 0;
  for (;;) {
    await openLog(a);
    const links = entryLink(a, `T12b ${RUN} `);
    if ((await links.count()) === 0) break;
    await links.first().click();
    await a.getByRole('button', { name: 'Delete entry' }).click();
    await a.locator('dialog[open]').getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(a).toHaveURL(/\/log\?deleted=1$/);
    deleted++;
  }
  await a.waitForTimeout(10_000);
  const fresh = observer.events.slice(wire);
  reports['8 deletion'] = { entriesDeleted: deleted, kind5Frames: fresh.filter((e) => e.dir === 'out' && e.kind === 5).length, factsPublishedDuringDeletion: fresh.filter((e) => e.dir === 'out' && e.type === 'EVENT').length, aSyncPanel: await syncPanel(a) };
  expect(deleted).toBeGreaterThanOrEqual(6);
});
