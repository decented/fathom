import QRCode from 'qrcode';
import { generateSecretKey, finalizeEvent, getPublicKey, type EventTemplate } from 'nostr-tools/pure';
import * as nip19 from 'nostr-tools/nip19';
import type { BrowserContext, Page } from '@playwright/test';
import type { SignedEvent } from '../../src/lib/core/ports';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { addChildWithProfile, firstRun, handOver, nav } from './helpers';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// Spec 09 §13, 14 §10 (C2): following a community calendar. A fixture relay on this machine serves signed NIP-52 events; the app reads them through its community worker, shows them as a
// separate layer, lets a guardian copy one into the family calendar and tells them when the community changed it. The relay is the only place the community is read from, and it never
// sees an AUTH answer or a request for anything but the calendar and its events.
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
const stranger = generateSecretKey();
const publisher = getPublicKey(organiser);
const LONDON = 'Europe/London';

const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const todayInLondon = (): string => new Intl.DateTimeFormat('en-CA', { timeZone: LONDON }).format(new Date());
/** The clock reading of an instant in London as the app shows it (12-hour, "6:00 pm"), as a pattern that does not depend on which space the browser's locale data uses. */
function clock(seconds: number): RegExp {
  const [hour = '0', minute = '00'] = new Intl.DateTimeFormat('en-GB', { timeZone: LONDON, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(seconds * 1000).split(':');
  return new RegExp(`${Number(hour) % 12 || 12}:${minute}\\s*${Number(hour) < 12 ? 'am' : 'pm'}`, 'i');
}

interface Community { relay: RelayFixture; /** A slow relay that works: while held, every read waits two seconds for its answer. */ hold(on: boolean): void; link: string; day: string; concertAt: number; swimStart: string; publish(name: string, template: Partial<EventTemplate> & { tags: string[][] }): SignedEvent }

async function community(): Promise<Community> {
  let held = false;
  const relay = await createRelay({ tls, auth: { kinds: [] }, reqDelayMs: 2_000, slowReq: () => held });
  const day = todayInLondon();
  const swimStart = addDays(day, 2);
  const concertAt = Math.floor(Date.parse(`${addDays(day, 3)}T18:00:00Z`) / 1000);
  const publish = (_name: string, template: Partial<EventTemplate> & { tags: string[][] }): SignedEvent => {
    const event = finalizeEvent({ kind: 31922, created_at: 1_700_000_000, content: '', ...template }, organiser) as SignedEvent;
    relay.inject(event);
    return event;
  };
  publish('list', { kind: 31924, created_at: 1_700_000_100, tags: [['d', 'school'], ['title', 'Riverside School'], ['a', `31922:${publisher}:swim`], ['a', `31923:${publisher}:concert`], ['a', `31922:${getPublicKey(stranger)}:other`]] });
  publish('swim', { kind: 31922, content: 'Bring a coat. <b>Towels</b> are provided.', tags: [['d', 'swim'], ['title', 'Swim gala'], ['start', swimStart], ['end', addDays(swimStart, 1)], ['location', 'Riverside Pool']] });
  publish('concert', { kind: 31923, content: 'Doors at half past five.', tags: [['d', 'concert'], ['title', 'Winter concert'], ['start', String(concertAt)], ['end', String(concertAt + 5400)], ['start_tzid', LONDON], ['location', 'Main hall']] });
  const link = nip19.naddrEncode({ kind: 31924, pubkey: publisher, identifier: 'school', relays: [relay.endpoint] });
  return { relay, hold: (on) => { held = on; }, link, day, concertAt, swimStart, publish };
}

/** Opens a path the way a link in the open profile does, so the app never reloads. */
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
async function follow(page: Page, link: string): Promise<void> {
  await openCommunities(page);
  await page.getByLabel('Calendar link').fill(link);
  await expect(page.getByText('Organiser key:')).toBeVisible();
}
const agenda = (day: string) => `/calendar?view=agenda&date=${day}`;
/** What the relay was asked, flattened: every filter of every REQ on every connection. */
const asked = (relay: RelayFixture) => relay.connections.flatMap((c) => c.reads.flatMap((r) => r.filters));

test('a guardian follows a community by its link, sees it as its own layer, and switches it off', async ({ page }) => {
  const c = await community();
  try {
    await firstRun(page, { name: 'Rae' });
    await follow(page, c.link);
    // What the link says is shown with nothing contacted yet.
    await expect(page.getByText('Calendar: school')).toBeVisible();
    await expect(page.locator('code', { hasText: c.relay.endpoint })).toBeVisible();
    expect(c.relay.connections).toHaveLength(0);
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText('Riverside School').first()).toBeVisible();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();
    await expect(page.getByText('1 event from another person isn\'t shown.')).toBeVisible();
    await expect.poll(() => c.relay.connections.length).toBeGreaterThan(0);

    // The relay saw only the calendar and its events, and was never answered an AUTH challenge.
    const filters = asked(c.relay);
    expect(filters.length).toBeGreaterThan(0);
    for (const filter of filters) {
      expect(Object.keys(filter).every((key) => ['kinds', 'authors', '#d', 'limit'].includes(key))).toBe(true);
      expect(filter.authors).toEqual([publisher]);
      expect((filter.kinds ?? []).every((kind) => [31922, 31923, 31924].includes(kind))).toBe(true);
    }
    expect(c.relay.received.some((frame) => frame.startsWith('["AUTH"'))).toBe(false);
    expect(c.relay.received.every((frame) => /^\["(REQ|CLOSE)"/.test(frame))).toBe(true);

    // The Calendar screen shows the layer, each row labelled with the community's title in words.
    await nav(page, '/');
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
    await followInOpenProfile(page, agenda(c.day));
    const swim = page.getByRole('link', { name: /Swim gala/ });
    await expect(swim).toBeVisible();
    await expect(swim).toContainText('Riverside School');
    const concert = page.getByRole('link', { name: /Winter concert/ });
    await expect(concert).toContainText(clock(c.concertAt));
    await expect(page.getByText('1 event from another person isn\'t shown.')).toBeVisible();

    // Switching the layer off removes its rows, and nothing contacts the relay afterwards.
    const seen = c.relay.connections.length;
    await page.getByLabel('Show Riverside School in Calendar').uncheck();
    await expect(page.getByRole('link', { name: /Swim gala/ })).toHaveCount(0);
    await nav(page, '/');
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
    await followInOpenProfile(page, agenda(c.day));
    await page.waitForTimeout(2_000);
    await expect(page.getByRole('link', { name: /Swim gala/ })).toHaveCount(0);
    expect(c.relay.connections.length).toBe(seen);
    await page.getByLabel('Show Riverside School in Calendar').check();
    await expect(page.getByRole('link', { name: /Swim gala/ })).toBeVisible();
  } finally { await c.relay.close(); }
});

/** Refresh on the Calendar screen, then wait until the read has ended and been kept: the layer no longer says it is reading and Refresh is available again. Leaving Calendar while a read is
 * under way ends it (spec 09 §13), so a test must not follow a link before then. The relay answers two seconds late while this waits, so a fast machine cannot hide a missing wait. */
async function refreshAndWait(page: Page, c: Community, connectionsBefore: number): Promise<void> {
  c.hold(true);
  try {
    await page.getByRole('button', { name: 'Refresh community calendars' }).click();
    await expect.poll(() => c.relay.connections.length).toBeGreaterThan(connectionsBefore);
    await expect(page.getByText('Reading Riverside School')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Refresh community calendars' })).toBeEnabled();
  } finally { c.hold(false); }
}

test('a community event is read-only text, can be copied to the family calendar, and a later change is noticed', async ({ page }) => {
  const c = await community();
  try {
    await firstRun(page, { name: 'Rae' });
    await follow(page, c.link);
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();
    await followInOpenProfile(page, agenda(c.day));
    await page.getByRole('link', { name: /Swim gala/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Swim gala' })).toBeVisible();
    await expect(page).toHaveTitle('Community event');
    await expect(page.getByText('Public event from Riverside School')).toBeVisible();
    await expect(page.getByText('Riverside Pool')).toBeVisible();
    // The description is text, never markup.
    await expect(page.locator('.description')).toContainText('<b>Towels</b> are provided.');
    await expect(page.locator('main b')).toHaveCount(0);
    expect(page.url()).not.toContain('Swim');
    const back = page.getByRole('link', { name: 'Back to calendar', exact: true });
    await expect(back).toHaveAttribute('href', agenda(c.day));

    // Copy to the family calendar: the review starts from the event, and nothing is saved until it is.
    await page.getByRole('button', { name: 'Copy to my calendar' }).click();
    await expect(page.locator('#event-summary')).toHaveValue('Swim gala');
    await expect(back).toHaveAttribute('href', agenda(c.day));
    await expect(page.locator('#event-start-date')).toHaveValue(c.swimStart);
    await expect(page.locator('#event-location')).toHaveValue('Riverside Pool');
    await expect(page.getByLabel('Keep the original', { exact: false })).toHaveCount(0);
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Swim gala' })).toBeVisible();
    await expect(page.getByText('The community changed this event.')).toHaveCount(0);
    const family = new URL(page.url()).pathname;
    expect(family).toMatch(/^\/calendar\/event\//);

    // The community page says it is copied, and links to the copy.
    await followInOpenProfile(page, agenda(c.day));
    await page.getByRole('link', { name: /Swim gala.*Riverside School/ }).click();
    await expect(page.getByRole('button', { name: 'Copy to my calendar' })).toHaveCount(0);
    await page.getByRole('link', { name: 'Already copied' }).click();
    await expect(page).toHaveURL(new RegExp(family));
    await expect(back).toHaveAttribute('href', agenda(c.day));

    // The organiser changes the event; one refresh on the Calendar screen finds it, and the family event says so.
    c.publish('swim', { kind: 31922, created_at: 1_700_000_500, content: 'New pool.', tags: [['d', 'swim'], ['title', 'Swim gala'], ['start', c.swimStart], ['end', addDays(c.swimStart, 1)], ['location', 'The new pool']] });
    await followInOpenProfile(page, agenda(c.day));
    await refreshAndWait(page, c, 1);
    await followInOpenProfile(page, family);
    await expect(page.getByText('The community changed this event.')).toBeVisible();
    await page.getByRole('button', { name: 'Review the change' }).click();
    await expect(page.locator('#event-location')).toHaveValue('The new pool');
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await expect(page.getByText('The new pool')).toBeVisible();
    await expect(page.getByText('The community changed this event.')).toHaveCount(0);

    // Another change, and this time the guardian keeps their own.
    c.publish('swim', { kind: 31922, created_at: 1_700_000_900, content: 'Moved again.', tags: [['d', 'swim'], ['title', 'Swim gala'], ['start', c.swimStart], ['end', addDays(c.swimStart, 1)], ['location', 'The old pool']] });
    await followInOpenProfile(page, agenda(c.day));
    await refreshAndWait(page, c, 2);
    await followInOpenProfile(page, family);
    await expect(page.getByText('The community changed this event.')).toBeVisible();
    await page.getByRole('button', { name: 'Keep mine' }).click();
    await expect(page.getByText('The community changed this event.')).toHaveCount(0);
    await expect(page.getByText('The new pool')).toBeVisible();
    await followInOpenProfile(page, agenda(c.day));
    await followInOpenProfile(page, family);
    await expect(page.getByRole('heading', { level: 1, name: 'Swim gala' })).toBeVisible();
    await expect(page.getByText('The community changed this event.')).toHaveCount(0);

    // The organiser drops the event from the list; the family event says the community no longer lists it.
    c.publish('list', { kind: 31924, created_at: 1_700_001_000, tags: [['d', 'school'], ['title', 'Riverside School'], ['a', `31923:${publisher}:concert`]] });
    await followInOpenProfile(page, agenda(c.day));
    await refreshAndWait(page, c, 3);
    await followInOpenProfile(page, family);
    await expect(page.getByText('The community no longer lists this event.')).toBeVisible();
    await page.getByRole('button', { name: 'Keep mine' }).click();
    await expect(page.getByText('The community no longer lists this event.')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'Swim gala' })).toBeVisible();
  } finally { await c.relay.close(); }
});

test('a child\'s profile has no community layer, no Settings section for it, and reads nothing', async ({ page }) => {
  test.setTimeout(240_000);
  const c = await community();
  try {
    await firstRun(page, { name: 'Alex', family: true });
    await addChildWithProfile(page, { name: 'Sam', birth: '2017-05' });
    await follow(page, c.link);
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();
    await followInOpenProfile(page, agenda(c.day));
    await expect(page.getByRole('link', { name: /Swim gala/ })).toBeVisible();
    await handOver(page);
    await page.getByRole('button', { name: /^Sam/ }).click();
    const seen = c.relay.connections.length;
    await nav(page, '/settings');
    await expect(page.getByRole('link', { name: /Community calendars/ })).toHaveCount(0);
    await followInOpenProfile(page, '/settings/communities');
    await expect(page).toHaveURL(/\/settings$/);
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
    await followInOpenProfile(page, agenda(c.day));
    await expect(page.getByRole('heading', { name: 'Community calendars' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Swim gala/ })).toHaveCount(0);
    await page.waitForTimeout(2_000);
    expect(c.relay.connections.length).toBe(seen);
  } finally { await c.relay.close(); }
});

/** A camera that shows `first` and, after `ms`, `then`: a code that is not wanted comes into view before the one that is. Each picture is a PNG of a QR code. */
async function cameraShowingInTurn(context: BrowserContext, first: Buffer, then: Buffer, ms: number): Promise<void> {
  await context.addInitScript(([a, b, delay]) => {
    const bytes = (encoded: string) => Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const [one, two] = await Promise.all([a, b].map((encoded) => createImageBitmap(new Blob([bytes(encoded as string)], { type: 'image/png' }))));
      const canvas = document.createElement('canvas'); canvas.width = one!.width * 2; canvas.height = one!.height * 2;
      const drawing = canvas.getContext('2d')!;
      const show = (image: ImageBitmap) => { drawing.imageSmoothingEnabled = false; drawing.fillStyle = 'white'; drawing.fillRect(0, 0, canvas.width, canvas.height); drawing.drawImage(image, 0, 0, canvas.width, canvas.height); };
      show(one!);
      setTimeout(() => show(two!), delay as number);
      // A canvas stream only produces frames when it is drawn on.
      const stream = canvas.captureStream(30);
      setInterval(() => { drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 1, 1); }, 50);
      return stream;
    } });
  }, [first.toString('base64'), then.toString('base64'), ms] as const);
}

test('a link can be scanned with the camera, and a code that is not a calendar link is passed over first', async ({ page, context }) => {
  const c = await community();
  try {
    const wrong = await QRCode.toBuffer('https://example.com/not-a-calendar', { errorCorrectionLevel: 'M', scale: 8, margin: 4 });
    const right = await QRCode.toBuffer(c.link, { errorCorrectionLevel: 'M', scale: 8, margin: 4 });
    await cameraShowingInTurn(context, wrong, right, 4_000);
    await firstRun(page, { name: 'Rae' });
    await openCommunities(page);
    await page.getByRole('button', { name: 'Scan a QR code' }).click();
    await expect(page.getByText('That code isn\'t a community calendar link. Keep looking, or paste the link.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel('Calendar link')).toHaveValue('');
    await expect(page.getByLabel('Calendar link')).toHaveValue(c.link, { timeout: 30_000 });
    await expect(page.getByText('Organiser key:')).toBeVisible();
    expect(c.relay.connections).toHaveLength(0);
  } finally { await c.relay.close(); }
});

test('Refresh says so when a calendar could not be read', async ({ page }) => {
  test.setTimeout(120_000);
  const c = await community();
  try {
    await firstRun(page, { name: 'Rae' });
    await follow(page, c.link);
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();
    await c.relay.close();
    await followInOpenProfile(page, agenda(c.day));
    await page.getByRole('button', { name: 'Refresh community calendars' }).click();
    await expect(page.getByText('Riverside School could not be updated just now.')).toBeVisible({ timeout: 60_000 });
  } finally { await c.relay.close().catch(() => undefined); }
});

test('a link that is not a calendar, names no relay, or is damaged is refused in words, offline', async ({ page }) => {
  await firstRun(page, { name: 'Rae' });
  await openCommunities(page);
  const field = page.getByLabel('Calendar link');
  await field.fill('https://example.com/a-page');
  await expect(page.getByText('This isn\'t a link to a community calendar.')).toBeVisible();
  await field.fill(nip19.naddrEncode({ kind: 31924, pubkey: publisher, identifier: 'x', relays: [] }));
  await expect(page.getByText('This link names no relays, so Fathom can\'t read it.')).toBeVisible();
  await field.fill(nip19.naddrEncode({ kind: 31924, pubkey: publisher, identifier: 'x', relays: ['ws://plain.example'] }));
  await expect(page.getByText('This link names no relays, so Fathom can\'t read it.')).toBeVisible();
  await field.fill('naddr1qqqqqqqqqqqq');
  await expect(page.getByText('This link is damaged or too long to use.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Follow', exact: true })).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`community calendars accessibility, ${scheme}`, () => {
    test.use({ colorScheme: scheme });
    test('Settings, the layer on Calendar and the event page have no serious or critical axe violations', async ({ page }) => {
      const c = await community();
      try {
        await firstRun(page, { name: 'Rae' });
        const check = (state: string): Promise<void> => expectNoSeriousViolations(page, `${state} (${scheme})`);
        await follow(page, c.link);
        await check('Settings, a link shown');
        await page.getByRole('button', { name: 'Follow', exact: true }).click();
        await expect(page.getByText(/^Last updated \S/)).toBeVisible();
        await check('Settings, a calendar followed');
        // The question before stopping: its red confirm button once had red text on red.
        await page.getByRole('button', { name: 'Stop following', exact: true }).click();
        await expect(page.getByRole('dialog', { name: /Stop following Riverside School\?/ })).toBeVisible();
        await check('Settings, the stop-following question');
        await page.getByRole('button', { name: 'Cancel' }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await followInOpenProfile(page, agenda(c.day));
        await expect(page.getByRole('link', { name: /Swim gala/ })).toBeVisible();
        await check('Calendar with the layer');
        await page.getByRole('link', { name: /Swim gala/ }).click();
        await expect(page.getByRole('heading', { level: 1, name: 'Swim gala' })).toBeVisible();
        await check('community event');
      } finally { await c.relay.close(); }
    });
  });
}
