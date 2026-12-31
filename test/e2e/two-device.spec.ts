import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { type BlossomFixture, createBlossomServer } from './fixtures/blossom-server';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { addDeviceByCamera, createHarness } from './fixtures/two-device';
import { firstRun, nav, png, runBatch, signerRequests, writeEntry } from './helpers';

// Spec 05 §1, §6, 02 §3-4 (M4 tasks 7 and 9): two devices of one family work together through relays and nobody presses a sync button. One adult starts a family on device A, turns on sync in
// Settings, Storage (two fixture relays), adds device B by camera (check words confirmed), and from then on: an entry written on either device shows on the other live; a device that was offline
// catches up when it is back; a change to the family record made on A shows on B; and removing B from A in Settings, Devices stops B receiving what A writes afterwards while A keeps what it
// wrote before; and a photo attached to an entry on A is uploaded to the family record's Blossom media server and shows on B (first as "on another device", then the picture) once B fetches it. The devices share one browser-side app origin, the fixture relays and one fake My Signet person (the "same person" on both).
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const SLOW = { timeout: 90_000 };
let relays: RelayFixture[] = [];
let blossom: BlossomFixture;
let aDevice = '';
/** How far A's page clock has been moved ahead (the erasure scenario); the media server's clock follows so it judges A's authorizations by the same time. */
let clockAhead = 0;
let a: Page, b: Page, aContext: BrowserContext, bContext: BrowserContext;

const entryLink = (page: Page, title: string) => page.getByRole('link', { name: new RegExp(title) });
const openLog = (page: Page) => nav(page, '/log');
/** Spec 05 §2, 16 §2: all a relay ever sees of the family is facts (4460), gift wraps (1059) deletions (5) and, once a device is removed, a guardian's notices of that (4470, 02 §4). Calendars shared by link would add two kinds; nobody shares one here. */
function expectOnlyFathomKinds(): void {
  for (const relay of relays) {
    const kinds = new Set(relay.events().map((event) => event.kind));
    expect(kinds.has(4460)).toBe(true); expect(kinds.has(1059)).toBe(true);
    expect([...kinds].filter((kind) => ![4460, 1059, 5, 4470].includes(kind))).toEqual([]);
  }
}
const recordsSigned = async (page: Page): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;

async function openSettings(page: Page, section: 'storage' | 'me' | 'devices' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(480_000);
  await harness.start();
  relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls })]);
  blossom = await createBlossomServer({ tls: harness.tls, now: () => Date.now() + clockAhead });
  const deviceA = await harness.openDevice(browser, 'A');
  a = deviceA.page; aContext = deviceA.context;
  await firstRun(a, { name: 'Rowan' });

  // Scenario 1: the adult turns on sync from Settings, Storage, naming the two fixture relays (the form's own text, then the confirmation).
  await openSettings(a, 'storage');
  const before = await recordsSigned(a);
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  // The family record also names a media server (naming one is the family's consent to uploads, spec 05 §1).
  await a.getByRole('textbox', { name: 'Media servers', exact: true }).fill(blossom.origin);
  await a.getByRole('button', { name: 'Review change' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => recordsSigned(a)).toBe(before + 1);
  // An entry written before B exists: B gets it from the setup data.
  await writeEntry(a, { title: 'Written before B', text: 'Only A exists.' });

  const added = await addDeviceByCamera(harness, browser, a, relays, 'two-device');
  b = added.b; bContext = added.bContext; aDevice = added.aDevice;
});
test.afterEach(async ({}, info) => {
  await harness.report(info);
  if (info.status === info.expectedStatus) return;
  // What each side and each relay held at the failure.
  for (const [name, page] of [['A', a], ['B', b]] as const) {
    try { console.log(`${name} locks: ` + JSON.stringify(await page.evaluate(async () => { const q = await navigator.locks.query(); return { held: q.held?.map((l) => l.name), pending: q.pending?.map((l) => l.name) }; }))); } catch { /* page gone */ }
    try { await openSettings(page, 'sync'); console.log(`${name} Sync panel:\n${await page.locator('main').innerText()}`); } catch (error) { console.log(`${name} Sync panel unreadable: ${String(error)}`); }
  }
  relays.forEach((relay, index) => console.log(`relay ${index}: ${JSON.stringify(Object.entries(relay.events().reduce<Record<number, number>>((count, event) => ({ ...count, [event.kind]: (count[event.kind] ?? 0) + 1 }), {})))} open connections ${relay.openConnections}`));
});
test.afterAll(async () => { await harness.stop(); await blossom?.close(); });

test('B was added by camera over the relays: it holds the family, mode 2 and the entry written before it existed, and both devices list each other', async () => {
  test.setTimeout(240_000);
  await openLog(b);
  await expect(entryLink(b, 'Written before B')).toBeVisible(SLOW);
  await openSettings(b, 'storage');
  await expect(b.getByText('Public relays and media servers', { exact: true })).toBeVisible();
  for (const relay of relays) await expect(b.locator('code.server-address').filter({ hasText: relay.endpoint })).toBeVisible();
  for (const page of [a, b]) {
    await openSettings(page, 'devices');
    await expect(page.locator('li').filter({ has: page.getByText('This device', { exact: true }) })).toHaveCount(1);
    // Two devices listed for the person, the one on this page and the other one (which this page may remove only from A's side below).
    await expect(page.locator('ul.rows > li')).toHaveCount(2, SLOW);
  }
});

test('live: an entry written on A shows on B, and one written on B shows on A, with no reload and no button', async () => {
  test.setTimeout(240_000);
  await writeEntry(a, { title: 'Live from A', text: 'Written on the first device.' });
  await openLog(b);
  await expect(entryLink(b, 'Live from A')).toBeVisible(SLOW);
  await writeEntry(b, { title: 'Live from B', text: 'Written on the second device.' });
  await openLog(a);
  await expect(entryLink(a, 'Live from B')).toBeVisible(SLOW);
  await expect(entryLink(a, 'Live from A')).toBeVisible();
});

test('a photo written on A shows on B: first "on another device", then the picture once B fetches it from the family\'s media server', async () => {
  test.setTimeout(360_000);
  const picture = png(64, 48);
  // B is away while A writes, and the media server is unreachable when B comes back: B has the entry but not yet the photo.
  await bContext.setOffline(true);
  await b.waitForTimeout(1_500);
  await a.goto('/log/new');
  await a.locator('#entry-title').fill('Photo from A');
  await a.locator('#entry-text').fill('A picture for the other device.');
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: picture });
  await expect(a.locator('ul.attached li')).toHaveCount(1);
  await a.getByRole('button', { name: 'Done', exact: true }).click();
  await a.locator('.actions button.primary').click();
  await expect(a).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(a.getByRole('img', { name: 'Attached photo' })).toBeVisible();

  // A uploaded the photo's ciphertext: exactly one upload, one blob, authorised by A's device key.
  await expect.poll(() => blossom.blobs().length, SLOW).toBe(1);
  const [blob] = blossom.blobs();
  expect(blob!.owner).toBe(aDevice);
  expect(blossom.requests.filter((request) => request.startsWith('PUT'))).toEqual(['PUT /upload']);
  expect(blossom.requests.filter((request) => request.startsWith('GET'))).toEqual([]);
  const uploaded = blob!.sha256;
  // The server holds ciphertext, not the picture.
  expect(Buffer.from(blossom.bytes(uploaded)!).includes(picture.subarray(0, 16))).toBe(false);

  blossom.goOffline();
  await bContext.setOffline(false);
  await openLog(b);
  await entryLink(b, 'Photo from A').click({ timeout: 90_000 });
  await expect(b.getByText(/on another device/i).first()).toBeVisible(SLOW);
  await expect.poll(() => blossom.requests.filter((request) => request === `GET /${uploaded}`).length, SLOW).toBeGreaterThan(0);
  await expect(b.getByAltText('Attached photo')).toHaveCount(0);

  // The media server is back and the network blips: B fetches the photo by itself and shows it, with no reload.
  blossom.goOnline();
  await bContext.setOffline(true);
  await bContext.setOffline(false);
  const photo = b.getByAltText('Attached photo');
  await expect(photo).toBeVisible(SLOW);
  await expect(b.getByText(/on another device/i)).toHaveCount(0);
  // The picture B shows is the one A attached (decoded in the page: same size, same grey), and the blob B fetched is the one A uploaded.
  const shown = await photo.evaluate(async (image: HTMLImageElement) => {
    const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0);
    return { width: image.naturalWidth, height: image.naturalHeight, pixel: [...context.getImageData(0, 0, 1, 1).data] };
  });
  const original = await a.evaluate(async (encoded: string) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], { type: 'image/png' }));
    const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const context = canvas.getContext('2d')!; context.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, pixel: [...context.getImageData(0, 0, 1, 1).data] };
  }, picture.toString('base64'));
  expect(shown).toEqual(original);
  expect(blossom.blobs().map((each) => each.sha256)).toEqual([uploaded]);
  expect(blossom.requests.filter((request) => request.startsWith('PUT'))).toEqual(['PUT /upload']);
});

test('catch-up: B offline while A writes, back online shows it; then A offline while B writes, back online shows it', async () => {
  test.setTimeout(360_000);
  const facts = () => relays.map((relay) => relay.events().filter((event) => event.kind === 4460).length);
  // Whether any connection opened after `marks` (one connection count per relay) asked for a Negentropy reconciliation of facts. Only the device that was offline opens connections then.
  const caughtUp = (marks: number[]) => relays.some((relay, index) => relay.connections.slice(marks[index]).some((connection) => connection.reads.some((read) => read.kind === 'NEG-OPEN' && read.filters.some((filter) => filter.kinds?.includes(4460)))));
  await bContext.setOffline(true);
  await b.waitForTimeout(1_500);
  let seen = facts();
  await writeEntry(a, { title: 'A wrote while B was away', text: 'B was not there.' });
  await expect.poll(() => facts().some((count, index) => count > seen[index]!), SLOW).toBe(true);
  await openLog(b);
  await b.waitForTimeout(3_000);
  await expect(entryLink(b, 'A wrote while B was away')).toHaveCount(0);
  const connectionsBefore = relays.map((relay) => relay.connections.length);
  await bContext.setOffline(false);
  await expect(entryLink(b, 'A wrote while B was away')).toBeVisible(SLOW);
  // B asked the relays to reconcile its facts (Negentropy) on a connection opened after it came back, as its catch-up lane does. (The live subscription's look-back of 600 s would also
  // cover an entry written this recently, and waiting out that window would take over ten minutes per direction, so the entry's arrival alone does not prove the catch-up; this does.)
  await expect.poll(() => caughtUp(connectionsBefore), SLOW).toBe(true);

  await aContext.setOffline(true);
  await a.waitForTimeout(1_500);
  seen = facts();
  await writeEntry(b, { title: 'B wrote while A was away', text: 'A was not there.' });
  await expect.poll(() => facts().some((count, index) => count > seen[index]!), SLOW).toBe(true);
  await openLog(a);
  await a.waitForTimeout(3_000);
  await expect(entryLink(a, 'B wrote while A was away')).toHaveCount(0);
  const connectionsBeforeA = relays.map((relay) => relay.connections.length);
  await aContext.setOffline(false);
  await expect(entryLink(a, 'B wrote while A was away')).toBeVisible(SLOW);
  await expect.poll(() => caughtUp(connectionsBeforeA), SLOW).toBe(true);
});

test('a family record change made on A (a member renamed, same relays) reaches B and shows there', async () => {
  test.setTimeout(240_000);
  // Both devices start with the name the family record gives (B took it from the record when it opened the family).
  await expect(b.getByRole('button', { name: /^Rowan\. Choose whose space to show/ })).toBeVisible();
  await openSettings(a, 'me');
  const row = a.locator('.me-person').filter({ has: a.getByText('Rowan', { exact: true }) });
  await row.getByRole('button', { name: 'Name and colour', exact: true }).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Ro');
  await row.getByRole('button', { name: 'Review changes' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Save name and colour' }).click();
  await expect(a.getByRole('button', { name: /^Ro\. Choose whose space to show/ })).toBeVisible({ timeout: 60_000 });
  // B shows the new name in Me and in its person chip (the registry copy that follows it).
  await openSettings(b, 'me');
  await expect(b.locator('.me-person').filter({ has: b.getByText('Ro', { exact: true }) })).toBeVisible(SLOW);
  await expect(b.getByRole('button', { name: /^Ro\. Choose whose space to show/ })).toBeVisible(SLOW);
});

test('removing B from A in Settings, Devices: B stops receiving what A writes afterwards, and A keeps what it wrote before', async () => {
  test.setTimeout(360_000);
  await openSettings(a, 'devices');
  const row = a.locator('li').filter({ has: a.getByRole('button', { name: 'Remove this device' }) });
  await expect(row).toHaveCount(1);
  // B names its own connection from its KeyStore; A reads the same short npub from B's device.session fact (02 §1, §4), which B has written and need not have batched. It is B's session key, not its device key.
  await openSettings(b, 'devices');
  const ownName = await b.locator('li').filter({ has: b.getByText('This device', { exact: true }) }).getByText(/^My Signet lists this device as /).innerText();
  const bSessionNpub = /as (npub1\S+?)\.$/.exec(ownName)?.[1] ?? '';
  expect(bSessionNpub).toMatch(/^npub1/);
  await expect(row.getByText(`My Signet lists this device as ${bSessionNpub}.`, { exact: true })).toBeVisible(SLOW);
  await row.getByRole('button', { name: 'Remove this device' }).click();
  await expect(a.getByRole('dialog').getByText(`Afterwards, also disconnect ${bSessionNpub} in My Signet.`, { exact: true })).toBeVisible();
  // The question is there at once, with both presses. While B's own facts are read it says so, and once they are read that line goes by itself: the presses keep their place and their words (02 §4).
  const dialog = a.getByRole('dialog'), now = dialog.getByRole('button', { name: 'Remove it now' }), line = dialog.getByRole('status');
  await expect(dialog.getByRole('button', { name: 'Wait', exact: true })).toBeFocused();
  const at = await now.boundingBox();
  await expect(line).toContainText(/Fathom has now read everything it has sent|items so far: \d+/, SLOW);
  await expect(line).not.toContainText('still reading', SLOW); // the count shows while it reads too
  expect(await now.boundingBox()).toEqual(at);
  await now.click();
  await expect(a.getByText(/is removed and Fathom changed your keys/)).toBeVisible({ timeout: 90_000 });
  await expect(a.locator('li').filter({ has: a.getByText('Removed', { exact: true }) })).toHaveCount(1);

  // New work on A is written under the new keys; the relays carry it, but B never gets the keys, so B shows nothing of it.
  const problemsFrom = harness.problems.length;
  const seen = relays.map((relay) => relay.events().length);
  await writeEntry(a, { title: 'After B was removed', text: 'Only the remaining devices can read this.' });
  await expect.poll(() => relays.some((relay, index) => relay.events().length > seen[index]!), SLOW).toBe(true);
  // B is still connected, so it fetches the new facts but cannot read them: its Sync panel counts them as waiting for keys (and still shows both relays connected). This proves B's sync is
  // alive, so the entry's absence below is the missing keys and not a dead sync.
  await openSettings(b, 'sync');
  await expect(b.getByText(/^[1-9]\d* waiting for keys$/)).toBeVisible(SLOW);
  await expect(b.getByText('Connected and receiving changes', { exact: true })).toHaveCount(relays.length);
  await openLog(b);
  await expect(entryLink(b, 'After B was removed')).toHaveCount(0);
  // What B shows meanwhile: the family it had, readable up to the removal, and nothing of the newer entry.
  for (const title of ['Written before B', 'Live from A', 'Live from B']) await expect(entryLink(b, title)).toBeVisible();
  console.log('B after removal, Journal:\n' + await b.locator('main').innerText());
  await openSettings(b, 'sync');
  console.log('B after removal, Sync panel:\n' + await b.locator('main').innerText());
  // What A wrote before the removal stays readable on A (and so does what B wrote).
  await openLog(a);
  await expect(entryLink(a, 'After B was removed')).toBeVisible();
  for (const title of ['Written before B', 'Live from A', 'A wrote while B was away']) await expect(entryLink(a, title)).toBeVisible();
  // B's own entries stay on A only up to B's last signed batch, which is where the removal cut falls (spec 02 §4: positions, never clocks); what B wrote after it was never batched, so A hides it
  // (B's Sync panel says "hidden: written after a device was removed"). Which of B's entries made the last batch depends on when B's batch ran, so it is reported, not asserted.
  console.log('B entries still on A after the removal: ' + JSON.stringify(await Promise.all(['Live from B', 'B wrote while A was away'].map(async (title) => [title, await entryLink(a, title).count()]))));
  // No page problem on either device since the removal began. Nothing is filtered out: a message belongs on this list only with the reason it is expected.
  const expectedProblems: RegExp[] = [];
  expect(harness.problems.slice(problemsFrom).filter((problem) => !expectedProblems.some((pattern) => pattern.test(problem)))).toEqual([]);
  // Set-up, entries, a photo, a record change and a removal have all gone over the relays by now, and nothing has been deleted yet.
  expectOnlyFathomKinds();
});

test('deleting the photo entry on A and running through to erasure asks the media server to delete the photo, signed by the device that uploaded it', async () => {
  test.setTimeout(360_000);
  const [uploaded] = blossom.blobs();
  expect(uploaded?.owner).toBe(aDevice);
  await a.clock.install();
  await openLog(a);
  await entryLink(a, 'Photo from A').click();
  await a.getByRole('button', { name: 'Delete entry' }).click();
  await a.locator('dialog[open]').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(a).toHaveURL(/\/log\?deleted=1$/);
  // Nothing is asked of the media server before the device erases: the tombstone must settle first (confirmed in a batch, held 7 days).
  await a.waitForTimeout(1_000);
  expect(blossom.requests.filter((request) => request.startsWith('DELETE'))).toEqual([]);
  // Wait for the batch fact that confirms the tombstone to reach a relay before the clock jump and reload (see relay-changes.spec.ts).
  const batched = relays.map((relay) => relay.events().filter((event) => event.kind === 4460).length);
  await runBatch(a);
  await expect.poll(() => relays.some((relay, index) => relay.events().filter((event) => event.kind === 4460).length > batched[index]!), { ...SLOW, message: 'the batch that confirms the tombstone is published' }).toBe(true);
  await a.clock.fastForward(170 * 3_600_000);
  clockAhead = (25 + 170) * 3_600_000;
  await a.reload();
  await expect(a.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => blossom.requests.filter((request) => request === `DELETE /${uploaded!.sha256}`).length, { timeout: 120_000 }).toBe(1);
  await expect.poll(() => blossom.blobs(), SLOW).toEqual([]);
  expectOnlyFathomKinds();
});
