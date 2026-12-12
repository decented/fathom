import { sha256 } from '@noble/hashes/sha2.js';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import * as nip19 from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { appOriginUse } from './fixtures/app-origin';
import { createBlossomServer, type BlossomFixture } from './fixtures/blossom-server';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { addDeviceByCamera, createHarness, deviceKeys } from './fixtures/two-device';
import { firstRun, nav, png, signerRequests, writeEntry } from './helpers';
import { retainJoinTraceCapture } from './fixtures/join-stage';

// Spec 01 §6, 06 §5 (b), 04 §5 (M4 task 11c, the two-step join approved by the owner on 31 October 2026): two adults, each with their own Signet ID, in one family
// that syncs through relays. Rowan (A, the managing guardian) adds Sam as a guardian in Settings, Family and gets an invitation; Sam (B) opens it on their own
// device, signs in, finds the family record addressed to them and joins; Rowan is asked to let Sam's space in, then to list Sam's device; Rowan's device delivers
// its `family` tier to Sam's attested device, Sam's device then delivers its own; and from then on a shared project written by either reaches the other, and a
// record change made by Rowan reaches Sam. Each adult's identity inbox is read after its catch-up; "Sync now" runs that pass at once instead of after five minutes.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const SLOW = { timeout: 120_000 };
const SAM_SEED = 'second adult';
const SAM_SECRET = sha256(new TextEncoder().encode(`fathom test signer: ${SAM_SEED}`)), SAM = getPublicKey(SAM_SECRET);
let relays: RelayFixture[] = [];
let media: BlossomFixture;
let a: Page, b: Page, c: Page | undefined, bContext: BrowserContext;
/** Rowan's `family` tier id: the `v` tag of the facts Rowan's shared project put on the relays (a shared project lives in the family tier, 08 §4). */
let rowanFamilyTier: string | null = null;
/** The `v` tag (tier id) of each kind-4460 fact `author` published, by event id. */
const tiersBy = (author: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const event of relays.flatMap((relay) => relay.events())) {
    const tier = event.kind === 4460 && event.pubkey === author ? event.tags.find((tag) => tag[0] === 'v')?.[1] : undefined;
    if (tier) out.set(event.id, tier);
  }
  return out;
};
const recordsSigned = async (page: Page): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;

async function openSettings(page: Page, section: 'storage' | 'family' | 'devices' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
/** Runs the device's catch-up and identity inbox now (the same pass the lane runs every five minutes). */
async function syncNow(page: Page): Promise<void> {
  await openSettings(page, 'sync');
  const button = page.getByRole('button', { name: 'Sync now', exact: true });
  await expect(button).toBeEnabled(SLOW);
  await button.click();
}
/** Presses Sync now until `dialog` shows (each press is one catch-up and inbox pass), then answers it. */
async function confirmWhenAsked(page: Page, title: RegExp, action: string): Promise<void> {
  const dialog = page.getByRole('dialog');
  // The modal can open in the middle of a Sync now press and then blocks its clicks; with no action timeout
  // such a click waits for ever. Bound the clicks while polling so a blocked press fails and the poll sees the dialog.
  page.setDefaultTimeout(8_000);
  try {
    await expect.poll(async () => {
      if (await dialog.isVisible()) return true;
      await syncNow(page).catch(() => undefined);
      return dialog.waitFor({ timeout: 3_000 }).then(() => true, () => false);
    }, { timeout: 180_000, intervals: [1_000] }).toBe(true);
  } finally {
    page.setDefaultTimeout(0); // back to the config's default: no action timeout
  }
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(title);
  await dialog.getByRole('button', { name: action }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
/** How many facts the device holds that it cannot read yet (the Sync panel's "waiting for keys"); 0 when the line is not shown. */
async function keysWaiting(page: Page): Promise<number> {
  await openSettings(page, 'sync');
  const text = await page.locator('main').innerText();
  return Number(/(\d+) waiting for keys/.exec(text)?.[1] ?? 0);
}
/** Runs catch-up passes until the device reads everything it holds (or, with `atLeast`, until at least that many facts wait for keys). */
async function untilKeys(page: Page, want: 'none' | { atLeast: number }): Promise<void> {
  await expect.poll(async () => {
    await syncNow(page).catch(() => undefined);
    await page.waitForTimeout(4_000);
    const waiting = await keysWaiting(page);
    return want === 'none' ? waiting === 0 : waiting >= want.atLeast;
  }, { timeout: 240_000, intervals: [1_000] }).toBe(true);
}
const facts = (): number => Math.max(...relays.map((relay) => relay.events().filter((event) => event.kind === 4460).length));
// Ruling 6 (09 §3): the calendar between two guardians. Rowan's event is made before Sam joins, so its audience's stored member list never names Sam.
const EVENT_DATE = '2026-10-20';
async function openCalendarOn(page: Page): Promise<void> {
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
  await page.locator('#calendar-date').fill(EVENT_DATE);
  await expect(page).toHaveURL(new RegExp(`date=${EVENT_DATE}`));
}
const eventRows = (page: Page) => page.locator('li.day').filter({ has: page.locator(`h3 time[datetime="${EVENT_DATE}"]`) }).locator('ul.rows');
/** Runs catch-up passes on `page` until its calendar shows an event named `summary` on the event date. */
async function untilEvent(page: Page, summary: string): Promise<void> {
  await expect.poll(async () => {
    await syncNow(page).catch(() => undefined);
    await page.waitForTimeout(4_000);
    await openCalendarOn(page);
    return eventRows(page).getByRole('link', { name: new RegExp(summary) }).count();
  }, { timeout: 240_000, intervals: [1_000] }).toBeGreaterThan(0);
}
async function sharedProject(page: Page, title: string): Promise<void> {
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill(title);
  await page.locator('#pf-share').check();
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  await harness.start();
  relays = harness.track([await createRelay({ tls: harness.tls }), await createRelay({ tls: harness.tls })]);
  media = await createBlossomServer({ tls: harness.tls });
  a = (await harness.openDevice(browser, 'A')).page;
  await firstRun(a, { name: 'Rowan', family: true });
  await openSettings(a, 'storage');
  await a.getByRole('button', { name: 'Turn on sync' }).click();
  await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((relay) => relay.endpoint).join('\n'));
  await a.getByRole('textbox', { name: 'Media servers', exact: true }).fill(media.origin);
  await a.getByRole('button', { name: 'Review change' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });
});
test.afterEach(async ({}, info) => {
  if (process.env['FATHOM_JOIN_TRACE_COLLECT'] === '1') await retainJoinTraceCapture(b, info);
  await harness.report(info);
  if (info.status === info.expectedStatus) return;
  for (const [name, page] of [['A', a], ['B', b], ['C', c]] as const) {
    if (!page) continue;
    try { console.log(`${name} at ${page.url()}:\n${await page.locator('main').innerText({ timeout: 5_000 })}`); } catch (error) { console.log(`${name} page unreadable: ${String(error)}`); }
    try { await page.goto('/settings/sync', { timeout: 20_000 }); console.log(`${name} Sync panel:\n${await page.locator('main').innerText({ timeout: 20_000 })}`); } catch (error) { console.log(`${name} Sync panel unreadable: ${String(error)}`); }
  }
  relays.forEach((relay, index) => console.log(`relay ${index}: ${JSON.stringify(Object.entries(relay.events().reduce<Record<number, number>>((count, event) => ({ ...count, [event.kind]: (count[event.kind] ?? 0) + 1 }), {})))}`));
});
test.afterAll(async () => { await harness.stop(); await media?.close(); });

test('Rowan creates a calendar event before Sam is a guardian', async () => {
  test.setTimeout(240_000);
  await openCalendarOn(a);
  await a.getByRole('link', { name: 'New event', exact: true }).click();
  await a.locator('#event-summary').fill('School play');
  await expect(a.locator('#event-start-date')).toHaveValue(EVENT_DATE);
  await a.locator('#event-start-time').fill('18:00');
  await a.locator('#event-zone').fill('Europe/London');
  await a.getByRole('button', { name: 'Save event', exact: true }).click();
  const dialog = a.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Create this calendar audience?' })).toBeVisible(SLOW);
  await dialog.getByRole('button', { name: 'Create audience', exact: true }).click();
  await expect(a).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/, SLOW);
  await expect(a.getByRole('heading', { level: 1, name: 'School play', exact: true })).toBeVisible();
});

test('Rowan adds Sam as a guardian and Sam joins from the invitation: the reply, the vault, the self-bound device and both families\' keys', async ({ browser }) => {
  test.setTimeout(600_000);
  // Rowan names Sam (their npub), confirms the record version, and gets an invitation.
  await openSettings(a, 'family');
  await a.getByRole('textbox', { name: 'Their Signet ID' }).fill(nip19.npubEncode(SAM));
  await a.locator('#guardian-name').fill('Sam');
  await a.getByRole('button', { name: 'Add guardian', exact: true }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Add guardian' }).click();
  const link = a.locator('input.invite-link');
  await expect(link).toBeVisible(SLOW);
  const invitation = await link.inputValue();
  expect(invitation).toMatch(/\/setup\/invited#fathom-guardian-invite:/);
  // The record naming Sam was wrapped to Sam's identity on the family's relays.
  const toSam = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === SAM);
  await expect.poll(() => relays.every((relay) => relay.events().some(toSam)), SLOW).toBe(true);

  // Sam opens the invitation on their own device and signs in with their own Signet.
  const opened = await harness.openDevice(browser, 'B');
  b = opened.page; bContext = opened.context;
  await bContext.addInitScript((seed: string) => { (globalThis as { __fathomTestPersonSeed?: string }).__fathomTestPersonSeed = seed; }, SAM_SEED);
  // From the welcome screen, as a person who has been sent the link does: its choice, then the link pasted.
  await b.goto('/setup');
  await b.getByRole('link', { name: "I've been invited", exact: true }).click();
  await b.getByRole('textbox', { name: 'Invitation link or code', exact: true }).fill(invitation);
  await b.getByRole('button', { name: 'Open the invitation', exact: true }).click();
  await b.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(b.getByText('Rowan added you to their family. Join?')).toBeVisible(SLOW);
  await b.locator('input[name=style][value=journal]').check();
  await b.getByRole('button', { name: 'Join', exact: true }).click();
  // Sam's device makes its space and replies to Rowan's identity: a gift wrap to Rowan's key on the relays.
  await expect(b.getByText(/Waiting for the managing guardian to let you in/)).toBeVisible(SLOW);

  // Rowan's identity inbox reads the reply; Rowan is asked to let Sam in.
  await confirmWhenAsked(a, /^Let Sam join\?$/, 'Let them join');
  // Sam's device finds the version that lists its space, binds itself and opens the family.
  await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 240_000 });
  const samDevice = (await deviceKeys(b))[0]!;

  // Sam's device tells Rowan about itself (the self-binding devices hello); Rowan lists it.
  await confirmWhenAsked(a, /^List Sam's new device\?$/, 'List the device');
  // Rowan's device delivers its family tier to Sam's attested device: an epoch delivery wrapped to Sam's device key.
  const toSamDevice = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === samDevice);
  await expect.poll(() => relays.some((relay) => relay.events().some(toSamDevice)), SLOW).toBe(true);
  // Both see both adults in the family.
  for (const page of [a, b]) {
    await openSettings(page, 'family');
    await expect(page.locator('section[aria-labelledby="members-h"] li')).toHaveCount(2);
  }
});

// Plan lists the other adult's shared projects under "Shared with you"; the Sync panel still shows whether keys are missing: a fact a device holds but cannot
// read counts as "waiting for keys". Before the keys cross, each device holds the other's facts unread.
test('keys cross both ways: each adult reads the other\'s shared family tier, including a shared project written after joining', async () => {
  test.setTimeout(600_000);
  await untilKeys(b, 'none');
  await untilKeys(a, 'none');
  const rowan = (await deviceKeys(a))[0]!;
  for (const [writer, reader, title] of [[a, b, 'Garden from Rowan'], [b, a, 'Kitchen from Sam']] as const) {
    const before = facts(), tiersBefore = tiersBy(rowan);
    await sharedProject(writer, title);
    await expect.poll(facts, SLOW).toBeGreaterThan(before);
    if (writer === a) {
      // Every fact Rowan's shared project put on the relays is under one tier: Rowan's family tier.
      const added = new Set([...tiersBy(rowan)].filter(([id]) => !tiersBefore.has(id)).map(([, tier]) => tier));
      expect(added.size).toBe(1);
      rowanFamilyTier = [...added][0]!;
    }
    await untilKeys(reader, 'none');
    // The reader's Plan lists the project under "Shared with you", with who shared it, and the link opens it.
    await nav(reader, '/plan');
    const sharedList = reader.locator('section[aria-labelledby="shared-projects-h"]');
    await expect(sharedList.getByRole('heading', { name: 'Shared with you' })).toBeVisible({ timeout: 180_000 });
    const link = sharedList.getByRole('link', { name: new RegExp(`^${title}`) });
    await expect(link).toContainText(`Shared by ${writer === a ? 'Rowan' : 'Sam'}`);
    await link.click();
    await expect(reader.getByRole('heading', { level: 1, name: title })).toBeVisible();
  }
});

test('Sam opens both shared photos in order and cannot open Rowan’s private note by its link', async () => {
  const privateTitle = 'Private planting notes';
  const privateBody = 'Save these ideas for later.';
  await writeEntry(a, { title: privateTitle, text: privateBody });
  const privateUrl = new URL(a.url());
  privateUrl.search = '';
  await expect(a.getByText(privateBody, { exact: true })).toBeVisible();

  const title = 'Two views of the garden';
  const text = 'First the garden bed, then the runner beans.';
  const pictures = [
    { name: 'garden-bed.png', width: 96, height: 48 },
    { name: 'runner-beans.png', width: 32, height: 80 },
  ];
  await a.goto('/log/new');
  await a.locator('#entry-title').fill(title);
  await a.locator('#entry-text').fill(text);
  for (const [index, picture] of pictures.entries()) {
    const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Add a photo' }).click()]);
    await chooser.setFiles({ name: picture.name, mimeType: 'image/png', buffer: png(picture.width, picture.height) });
    await expect(a.locator('ul.attached li')).toHaveCount(index + 1);
  }
  await a.getByRole('button', { name: 'Done', exact: true }).click();
  await a.getByRole('button', { name: /^Garden from Rowan/ }).click();
  const share = a.getByRole('dialog', { name: /Let the family read/ });
  await expect(share).toContainText('Sam can read it');
  await share.getByRole('button', { name: 'Link it', exact: true }).click();
  await a.locator('.actions button.primary').click();
  await expect(a).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);

  await nav(b, '/plan');
  await b.getByRole('link', { name: /^Garden from Rowan/ }).click();
  await b.getByRole('link', { name: new RegExp(title) }).click(SLOW);
  await expect(b.getByText(text, { exact: true })).toBeVisible();
  for (const [index, picture] of pictures.entries()) {
    await b.getByRole('button', { name: `View photo ${index + 1} of 2` }).click();
    const viewer = b.getByRole('dialog');
    const image = viewer.getByRole('img', { name: 'Attached photo' });
    await expect(image).toBeVisible(SLOW);
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([picture.width, picture.height]);
    await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  }
  // Sam can reopen the shared note by its link after a reload. The same route
  // for the earlier private note must resolve to the app's missing-item view.
  await b.reload();
  await expect(b.getByText(text, { exact: true })).toBeVisible();
  await b.goto(privateUrl.href);
  await expect(b.getByText('We could not find that.', { exact: true })).toBeVisible();
  await expect(b.getByText(privateTitle, { exact: true })).toHaveCount(0);
  await expect(b.getByText(privateBody, { exact: true })).toHaveCount(0);
});

// Ruling 6: Rowan's devices deliver every epoch of Rowan's audience tier to Sam's device, though the audience was registered before Sam joined. Sam reads the
// event, edits it in Rowan's audience tier, and the edit reaches Rowan. Creating a new event stays Rowan's (the managing guardian's), and Sam's editor says so.
test('Sam reads Rowan\'s event made before joining, edits it, and the edit reaches Rowan', async () => {
  test.setTimeout(600_000);
  await untilEvent(b, 'School play');
  await eventRows(b).getByRole('link', { name: /School play/ }).click();
  await expect(b.getByRole('heading', { level: 1, name: 'School play', exact: true })).toBeVisible();
  await expect(b.getByText('All guardians, and the children Rowan chose', { exact: true })).toBeVisible();
  await b.getByRole('link', { name: 'Edit event', exact: true }).click();
  await expect(b.locator('#event-summary')).toHaveValue('School play');
  await expect(b.getByText('All guardians, and the children Rowan chose, can see this event. Only Rowan can change who sees it.', { exact: true })).toBeVisible();
  await b.locator('#event-summary').fill('School play, front row');
  await expect(b.locator('.pre-save')).toContainText('All guardians, and the children Rowan chose');
  await b.context().setOffline(true);
  await expect.poll(() => b.evaluate(() => navigator.onLine)).toBe(false);
  await b.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(b.getByRole('heading', { level: 1, name: 'School play, front row', exact: true })).toBeVisible(SLOW);
  await expect(b.getByRole('alert')).toHaveCount(0);
  await expect(b.getByText('Saved on this device.', { exact: true })).toBeVisible();
  await expect(b.getByText('Not sent yet. This device is offline.', { exact: true })).toBeVisible();
  await expect(b.getByText(/^Sent\./)).toHaveCount(0);
  await b.context().setOffline(false);
  await expect(b.getByText("Sent. Rowan's device can get it the next time Fathom is open and online there.", { exact: true })).toBeVisible(SLOW);
  // The edit reaches Rowan, who sees who changed it.
  await untilEvent(a, 'School play, front row');
  await eventRows(a).getByRole('link', { name: /School play, front row/ }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'School play, front row', exact: true })).toBeVisible();
  await expect(a.getByText('Last changed by Sam', { exact: true })).toBeVisible();
  // Sam is not the managing guardian: the calendar offers no new event and says plainly that only Rowan can create one.
  await openCalendarOn(b);
  await expect(b.getByRole('link', { name: 'New event', exact: true })).toHaveCount(0);
  await expect(b.getByText('Only the managing guardian can create calendar events in this version. You can read and edit the events other guardians create.', { exact: true })).toBeVisible();
});

test('a family record change made by Rowan (Sam\'s colour) reaches Sam', async () => {
  test.setTimeout(240_000);
  await openSettings(a, 'family');
  const row = a.locator('section[aria-labelledby="members-h"] li').filter({ has: a.getByText('Sam', { exact: true }) });
  await row.getByRole('button', { name: /^Edit .*name and colour$/ }).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Sammy');
  await row.getByRole('button', { name: 'Review changes' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Save name and colour' }).click();
  await openSettings(b, 'family');
  await expect(b.locator('section[aria-labelledby="members-h"]').getByText('Sammy', { exact: true })).toBeVisible({ timeout: 180_000 });
});

test('Sam adds a second device of their own by camera: its devices hello reaches Rowan, who lists it, and it reads what Rowan shares', async ({ browser }) => {
  test.setTimeout(600_000);
  const added = await addDeviceByCamera(harness, browser, b, relays, 'sam-second', {
    identity: SAM_SECRET,
    // Sam does not manage the family: Sam's first device tells Rowan (a devices hello), and Rowan's device asks before listing it.
    list: () => confirmWhenAsked(a, /^List Sam(my)?'s new device\?$/, 'List the device'),
  });
  c = added.b;
  // Rowan's family tier reaches the new device from Rowan's own devices (an epoch delivery from another adult, accepted by binding): it reads all it holds.
  await untilKeys(added.b, 'none');
});

test('Sam removes that device: Sam re-roots, Rowan lists the new root from Sam\'s root hello, and Rowan\'s family tier rotates past the removed device', async () => {
  test.setTimeout(600_000);
  expect(rowanFamilyTier).not.toBeNull();
  const removed = (await deviceKeys(c!))[0]!;
  const toRemoved = (): Set<string> => new Set(relays.flatMap((relay) => relay.events())
    .filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === removed)).map((event) => event.id));
  const before = await recordsSigned(a);
  await openSettings(b, 'devices');
  const row = b.locator('li').filter({ has: b.getByRole('button', { name: 'Remove this device' }) });
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Remove this device' }).click();
  await b.getByRole('dialog').getByRole('button', { name: 'Remove the device' }).click();
  await expect(b.getByText(/is removed and Fathom changed your keys/)).toBeVisible({ timeout: 120_000 });
  // The baseline is taken before Rowan's device has acted on anything (it signs only when its inbox reads Sam's root hello, below), so the rotation's own epoch
  // deliveries are inside the window checked at the end.
  const wrapsToRemoved = toRemoved();
  // The epochs Rowan's facts used are noted here too, before its device has acted: the scheduler now wakes on the hello and rotates at once, so a baseline taken after
  // the signed version could already hold the rotated epoch and the rotation would then look like no change.
  const rowan = (await deviceKeys(a))[0]!;
  const epochsOf = (): Map<string, string> => {
    const out = new Map<string, string>();
    for (const event of relays.flatMap((relay) => relay.events())) {
      if (event.kind !== 4460 || event.pubkey !== rowan) continue;
      const tier = event.tags.find((tag) => tag[0] === 'v')?.[1], raw = Buffer.from(event.content, 'base64');
      if (tier) out.set(event.id, `${tier}:${raw.subarray(2, 2 + raw[1]!).toString('ascii')}`);
    }
    return out;
  };
  const epochsBefore = epochsOf();
  // Rowan's identity inbox reads Sam's root hello and Rowan's device signs the version listing Sam's new root (no confirmation: the sender's binding decides, 06 §5 (c)).
  await expect.poll(async () => {
    if (await recordsSigned(a) > before) return true;
    await syncNow(a).catch(() => undefined);
    await a.waitForTimeout(5_000);
    return (await recordsSigned(a)) > before;
  }, { timeout: 300_000, intervals: [1_000] }).toBe(true);
  // Rowan's device rotated its family tier for Sam's removed device (04 §6, M4 task 11c part 1): what Rowan shares next reaches Sam's first device, not the removed one.
  // The tier and epoch of each of Rowan's facts are on the relays in clear (the `v` tag, and the epoch id in the content header, 04 §2): the shared project
  // Rowan writes now is under an epoch of its family tier that no earlier fact of that tier used.
  const factsBefore = facts();
  // The removal is rotated by the scheduler's removal task (a round runs at most 30 s apart, and under load later than that), so a project written before that
  // round is still under the old epoch. Write one now and then another while the tier has not moved: the first one written after the rotation shows it.
  const seen = new Set(epochsBefore.values());
  const rotated = (): boolean => [...epochsOf()].some(([id, value]) => !epochsBefore.has(id) && value.startsWith(`${rowanFamilyTier}:`) && !seen.has(value));
  await sharedProject(a, 'After the removal');
  await expect.poll(facts, SLOW).toBeGreaterThan(factsBefore);
  // The project is under Rowan's family tier, at an epoch of that tier no earlier fact of Rowan's used: the tier rotated.
  let again = 0;
  await expect.poll(async () => {
    if (rotated()) return true;
    await a.waitForTimeout(20_000);
    if (!rotated()) await sharedProject(a, `After the removal, again ${++again}`);
    return rotated();
  }, { timeout: 300_000, intervals: [1_000] }).toBe(true);
  // Since the baseline, nothing was wrapped to the removed device: the new epoch's deliveries went to Sam's remaining device and Rowan's own, never to it.
  // Sam's remaining device reads it (it got the new epoch).
  await untilKeys(b, 'none');
  await syncNow(a);
  await a.waitForTimeout(5_000);
  expect([...toRemoved()].filter((id) => !wrapsToRemoved.has(id))).toEqual([]);
});
