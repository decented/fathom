import { generateSecretKey, finalizeEvent, getPublicKey, type EventTemplate } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import type { Page } from '@playwright/test';
import type { SignedEvent } from '../../src/lib/core/ports';
import { encodePcalLink } from '../../src/lib/core/calendar/pcal-link';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta, type PcalEntry } from '../../src/lib/core/calendar/pcal-wire';
import { expect, test } from './base';
import { addChildWithProfile, firstRun, handOver, nav, PIN } from './helpers';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// Spec 09 §13 (C.1 to C.4), docs/cal-share-with-children.md: a guardian shares a followed community calendar with a chosen child. The fixture relay on this machine serves signed NIP-52 events
// (as in calendar-community.spec.ts); nothing here touches a public network. The child's profile never contacts the relay.
const tls = selfSignedTls();
test.use({
  ...appOriginUse,
  timezoneId: 'Europe/London',
  baseURL: async ({}, use) => {
    const host = await createAppOrigin({ tls });
    try { await use(host.origin); } finally { await host.close(); }
  },
});

const organiser = generateSecretKey();
const publisher = getPublicKey(organiser);
const LONDON = 'Europe/London';

const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const todayInLondon = (): string => new Intl.DateTimeFormat('en-CA', { timeZone: LONDON }).format(new Date());

interface Community { relay: RelayFixture; hold(on: boolean): void; link: string; day: string; publish(template: Partial<EventTemplate> & { tags: string[][] }): SignedEvent; list(...names: string[]): SignedEvent }

async function community(): Promise<Community> {
  let held = false;
  const relay = await createRelay({ tls, auth: { kinds: [] }, reqDelayMs: 2_000, slowReq: () => held });
  const day = todayInLondon();
  const concertAt = Math.floor(Date.parse(`${addDays(day, 4)}T18:00:00Z`) / 1000);
  let version = 1_700_000_000;
  const publish = (template: Partial<EventTemplate> & { tags: string[][] }): SignedEvent => {
    const event = finalizeEvent({ kind: 31922, created_at: ++version, content: '', ...template }, organiser) as SignedEvent;
    relay.inject(event);
    return event;
  };
  const members: Record<string, string> = { swim: '31922', concert: '31923' };
  const list = (...names: string[]): SignedEvent => publish({ kind: 31924, tags: [['d', 'school'], ['title', 'Riverside School'], ...names.map((n) => ['a', `${members[n] ?? '31922'}:${publisher}:${n}`])] });
  list('swim', 'concert');
  publish({ tags: [['d', 'swim'], ['title', 'Swim gala'], ['start', addDays(day, 2)], ['end', addDays(day, 3)], ['location', 'Riverside Pool']] });
  publish({ kind: 31923, content: 'Doors at half past five.', tags: [['d', 'concert'], ['title', 'Winter concert'], ['start', String(concertAt)], ['end', String(concertAt + 5400)], ['start_tzid', LONDON], ['location', 'Main hall']] });
  const link = nip19.naddrEncode({ kind: 31924, pubkey: publisher, identifier: 'school', relays: [relay.endpoint] });
  return { relay, hold: (on) => { held = on; }, link, day, publish, list };
}

async function followInOpenProfile(page: Page, href: string): Promise<void> {
  await page.evaluate((path) => {
    const link = document.createElement('a');
    link.href = path;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, href);
}
async function openCommunities(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/communities"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Community calendars' })).toBeVisible();
}
const agenda = (day: string) => `/calendar?view=agenda&date=${day}`;
const toCalendar = async (page: Page, day: string): Promise<void> => {
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await followInOpenProfile(page, agenda(day));
};
/** The family calendar's own rows, never the community layer's (those carry the community's name). */
const familyRow = (page: Page, name: RegExp) => page.getByRole('link', { name }).filter({ hasNotText: 'Riverside School' });
const communityRow = (page: Page, name: RegExp) => page.getByRole('link', { name }).filter({ hasText: 'Riverside School' });

/** Refresh on the Calendar screen and wait until the read has ended and been kept (the relay answers two seconds late while this waits). */
async function refreshAndWait(page: Page, c: Community): Promise<void> {
  const before = c.relay.connections.length;
  c.hold(true);
  try {
    await page.getByRole('button', { name: 'Refresh community calendars' }).click();
    await expect.poll(() => c.relay.connections.length).toBeGreaterThan(before);
    await expect(page.getByText('Reading Riverside School')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Refresh community calendars' })).toBeEnabled();
  } finally { c.hold(false); }
}

async function switchProfile(page: Page, name: 'Sam' | 'Mum'): Promise<void> {
  await handOver(page);
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).click();
  if (name === 'Mum') {
    await page.locator('#lock-secret').fill(PIN);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  }
  await expect(page.getByRole('button', { name: new RegExp(`^${name}\\. Choose whose space to show`) })).toBeVisible();
}

test('a guardian shares a followed calendar with a child: events wait, are shared one by one, then added automatically and withdrawn; the layer off still reads; stopping removes the unedited copies', async ({ page }) => {
  test.setTimeout(600_000);
  const c = await community();
  try {
    await firstRun(page, { name: 'Mum', family: true });
    await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
    await openCommunities(page);
    await page.getByLabel('Calendar link').fill(c.link);
    await expect(page.getByText('Organiser key:')).toBeVisible();
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();

    // C.1: set it up. The default is "Let me check each event first"; nothing is added until the guardian says so.
    await page.getByRole('button', { name: 'Share with children…' }).click();
    await page.getByRole('group', { name: 'Children who see these events' }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
    await expect(page.getByRole('radio', { name: 'Let me check each event first' })).toBeChecked();
    await expect(page.getByText('Set up on this device. Copies reach the children from here.')).toBeVisible();
    await expect(page.getByText('Children see new events after you next open Calendar.')).toBeVisible();
    await page.getByRole('radio', { name: 'Add every event automatically' }).check();
    await expect(page.getByText("Anything the organiser writes will appear in Sam's calendars without you seeing it first.")).toBeVisible();
    await page.getByRole('radio', { name: 'Let me check each event first' }).check();
    await page.getByRole('button', { name: 'Share with these children' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Create audience', exact: true }).click();
    await expect(page.getByText('Shared with Sam. Let me check each event first.')).toBeVisible({ timeout: 60_000 });

    // C.4 check-first: both events wait, and a count shows on the Calendar screen. Nothing is on the family calendar yet.
    await expect(page.getByRole('heading', { name: 'Waiting for you' })).toBeVisible();
    await expect(page.getByText('New: Swim gala')).toBeVisible();
    await expect(page.getByText('New: Winter concert')).toBeVisible();
    await toCalendar(page, c.day);
    await expect(page.getByRole('link', { name: '2 events from Riverside School to check' })).toBeVisible();
    await expect(familyRow(page, /Swim gala/)).toHaveCount(0);

    // Share one, skip the other.
    await openCommunities(page);
    await page.locator('li', { hasText: 'New: Swim gala' }).last().getByRole('button', { name: 'Share with the children' }).click();
    await expect(page.getByText('New: Swim gala')).toHaveCount(0);
    await page.locator('li', { hasText: 'New: Winter concert' }).last().getByRole('button', { name: 'Skip' }).click();
    await expect(page.getByRole('heading', { name: 'Waiting for you' })).toHaveCount(0);
    await toCalendar(page, c.day);
    await expect(familyRow(page, /Swim gala/)).toBeVisible();
    await expect(familyRow(page, /Winter concert/)).toHaveCount(0);
    await expect(page.getByRole('link', { name: /events? from Riverside School to check/ })).toHaveCount(0);

    // The event is on Sam's profile, in the audience made for Sam (the child pass gives the key while the guardian stays in front); the skipped one is not.
    await page.waitForTimeout(10_000);
    await switchProfile(page, 'Sam');
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
    await followInOpenProfile(page, agenda(c.day));
    await expect(familyRow(page, /Swim gala/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('link', { name: /Winter concert/ })).toHaveCount(0);
    const seen = c.relay.connections.length;
    await page.waitForTimeout(2_000);
    expect(c.relay.connections.length, 'a child\'s device never contacts the community relay').toBe(seen);
    await switchProfile(page, 'Mum');

    // Switch to automatic: a skipped event stays skipped until it changes; new events are added at once after the next complete read, with the audience of Sam's.
    await openCommunities(page);
    await page.getByRole('button', { name: 'Change sharing' }).click();
    await page.getByRole('radio', { name: 'Add every event automatically' }).check();
    await expect(page.getByText("Anything the organiser writes will appear in Sam's calendars without you seeing it first.")).toBeVisible();
    await page.getByRole('button', { name: 'Share with these children' }).click();
    await expect(page.getByText('Shared with Sam. Add every event automatically.')).toBeVisible({ timeout: 60_000 });
    await toCalendar(page, c.day);
    await expect(familyRow(page, /Winter concert/)).toHaveCount(0);
    c.publish({ tags: [['d', 'lantern'], ['title', 'Lantern walk'], ['start', addDays(c.day, 5)], ['location', 'The park']] });
    c.list('swim', 'concert', 'lantern');
    await refreshAndWait(page, c);
    await expect(familyRow(page, /Lantern walk/)).toBeVisible({ timeout: 30_000 });
    await expect(communityRow(page, /Lantern walk/)).toBeVisible();
    // A change at the community is brought into the unedited copy.
    c.publish({ tags: [['d', 'lantern'], ['title', 'Lantern walk and tea'], ['start', addDays(c.day, 5)], ['location', 'The park']] });
    await refreshAndWait(page, c);
    await expect(familyRow(page, /Lantern walk and tea/)).toBeVisible({ timeout: 30_000 });

    // The layer off: a shared calendar is still read, and still copied from.
    await page.getByLabel('Show Riverside School in Calendar').uncheck();
    await expect(communityRow(page, /Lantern walk/)).toHaveCount(0);
    c.publish({ tags: [['d', 'quiz'], ['title', 'Quiz night'], ['start', addDays(c.day, 6)]] });
    c.list('swim', 'concert', 'lantern', 'quiz');
    await refreshAndWait(page, c);
    await expect(familyRow(page, /Quiz night/)).toBeVisible({ timeout: 30_000 });
    await expect(communityRow(page, /Quiz night/)).toHaveCount(0);

    // The organiser withdraws an event: the unedited upcoming copy goes.
    c.list('swim', 'concert', 'quiz');
    await refreshAndWait(page, c);
    await expect(familyRow(page, /Lantern walk/)).toHaveCount(0, { timeout: 30_000 });
    await expect(familyRow(page, /Quiz night/)).toBeVisible();

    // Stop following runs "stop sharing" first, with its two choices; "Remove the copies of upcoming events" is the default.
    await openCommunities(page);
    await page.getByRole('button', { name: 'Stop following', exact: true }).click();
    await expect(page.getByRole('radio', { name: 'Remove the copies of upcoming events' })).toBeChecked();
    await expect(page.getByRole('radio', { name: 'Keep them' })).toBeVisible();
    await page.getByRole('button', { name: 'Stop sharing and stop following' }).click();
    await expect(page.getByText("You don't follow any community calendars yet.")).toBeVisible({ timeout: 30_000 });
    await toCalendar(page, c.day);
    await expect(familyRow(page, /Quiz night/)).toHaveCount(0);
    await expect(familyRow(page, /Swim gala/)).toHaveCount(0);
  } finally { await c.relay.close(); }
});

// Part C for a private shared calendar (spec 09 §13 with B.8; the X-1 to X-9 merge hazards): the same sharing works for a calendar followed by its `fathom-calendar:` code. The fixture relay
// holds entries sealed under the read key and signed by the calendar key, built with the app's own wire helpers.
test('a guardian shares a private calendar with a child, check-first: Share puts the event on the child, and a withdrawal at the organiser removes the unedited upcoming copy', async ({ page }) => {
  test.setTimeout(600_000);
  const sk = crypto.getRandomValues(new Uint8Array(32)), readKey = crypto.getRandomValues(new Uint8Array(32));
  const pub = pcalPub(sk), dKey = pcalDKey(sk);
  const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const relay = await createRelay({ tls, auth: { kinds: [] } });
  let clock = 1_700_000_000;
  const d = (item: string) => pcalEntryD(dKey, item.repeat(32).slice(0, 32));
  const entry = (item: string, fields: Omit<PcalEntry, 'v' | 'status' | 'rev'>) => relay.inject(signPcalEntry({ v: 1, status: 'confirmed', rev: 1, ...fields }, { sk, d: d(item), n: 1, readKey, createdAt: ++clock, rng }));
  const meta = (live: string[]) => relay.inject(signPcalMeta({ v: 1, title: 'Park group', rev: clock, live }, { sk, d: pcalMetaD(dKey), n: 1, readKey, createdAt: ++clock, rng }));
  const code = encodePcalLink({ pub, key: Buffer.from(readKey).toString('hex'), n: 1, relays: [relay.endpoint] });
  const day = todayInLondon();
  const at = (days: number, time: string) => ({ date: addDays(day, days), time, tz: LONDON });
  const family = (name: RegExp) => page.getByRole('link', { name }).filter({ hasNotText: 'Park group' });
  const refresh = async (): Promise<void> => {
    const before = relay.connections.length;
    await page.getByRole('button', { name: 'Refresh community calendars' }).click();
    await expect.poll(() => relay.connections.length).toBeGreaterThan(before);
    await expect(page.getByText('Reading Park group')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Refresh community calendars' })).toBeEnabled();
  };
  try {
    entry('a', { summary: 'Pond dipping', start: at(2, '10:00'), end: at(2, '11:00'), location: 'The pond' });
    entry('b', { summary: 'Lantern walk', start: at(5, '17:00'), end: at(5, '18:00') });
    meta([d('a'), d('b')]);
    await firstRun(page, { name: 'Mum', family: true });
    await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
    await openCommunities(page);
    await page.getByLabel('Calendar link').fill(code);
    await expect(page.getByText('This is the code of a shared calendar.', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible({ timeout: 60_000 });

    // Set up check-first sharing for Sam. Automatic mode on a private calendar carries no warning about a stranger's words (spec C.1 warns on a public follow only).
    await page.getByRole('button', { name: 'Share with children…' }).click();
    await page.getByRole('group', { name: 'Children who see these events' }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
    await expect(page.getByRole('radio', { name: 'Let me check each event first' })).toBeChecked();
    await page.getByRole('radio', { name: 'Add every event automatically' }).check();
    await expect(page.getByText(/will appear in Sam's calendars without you seeing it first/)).toHaveCount(0);
    await page.getByRole('radio', { name: 'Let me check each event first' }).check();
    await page.getByRole('button', { name: 'Share with these children' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Create audience', exact: true }).click();
    await expect(page.getByText('Shared with Sam. Let me check each event first.')).toBeVisible({ timeout: 60_000 });

    // Both entries wait; sharing one puts it on the family calendar (the rule survived being saved on a private follow, X-1).
    await expect(page.getByText('New: Pond dipping')).toBeVisible();
    await expect(page.getByText('New: Lantern walk')).toBeVisible();
    await page.locator('li', { hasText: 'New: Lantern walk' }).last().getByRole('button', { name: 'Share with the children' }).click();
    await expect(page.getByText('New: Lantern walk')).toHaveCount(0);
    await toCalendar(page, day);
    await expect(family(/Lantern walk/)).toBeVisible({ timeout: 30_000 });
    await expect(family(/Pond dipping/)).toHaveCount(0);

    // On Sam's profile: the copy is there, and the child's device never contacts the calendar's relay.
    await page.waitForTimeout(10_000);
    await switchProfile(page, 'Sam');
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
    await followInOpenProfile(page, agenda(day));
    await expect(family(/Lantern walk/)).toBeVisible({ timeout: 15_000 });
    const seen = relay.connections.length;
    await page.waitForTimeout(2_000);
    expect(relay.connections.length, 'a child\'s device never contacts the shared calendar\'s relay').toBe(seen);
    await switchProfile(page, 'Mum');

    // The organiser withdraws the entry: after the next complete read, the unedited upcoming copy goes (withdrawals stay automatic in check-first mode).
    meta([d('a')]);
    await toCalendar(page, day);
    await refresh();
    await expect(family(/Lantern walk/)).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByRole('link', { name: '1 event from Park group to check' })).toBeVisible();
  } finally { await relay.close(); }
});

