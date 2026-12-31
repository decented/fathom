import type { Page } from '@playwright/test';
import { encodePcalLink } from '../../src/lib/core/calendar/pcal-link';
import { pcalDKey, pcalEntryD, pcalMetaD, pcalPub, signPcalEntry, signPcalMeta, type PcalEntry, type PcalMeta } from '../../src/lib/core/calendar/pcal-wire';
import type { SignedEvent } from '../../src/lib/core/ports';
import { expect, test } from './base';
import { firstRun, nav } from './helpers';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// Spec 09 B.8: following a private shared calendar by its `fathom-calendar:` code. A fixture relay on this machine holds entries and metas built with the app's own wire helpers
// (sealed under the read key, signed by the calendar key). The app reads them through its worker, opens them in the page, and shows them as a layer; a withdrawn entry goes by the
// manifest, a new code and a stopped calendar are said in words, and an entry can be copied into the family calendar.
const tls = selfSignedTls();
test.use({
  ...appOriginUse,
  timezoneId: 'Europe/London',
  baseURL: async ({}, use) => {
    const host = await createAppOrigin({ tls });
    try { await use(host.origin); } finally { await host.close(); }
  },
});

const LONDON = 'Europe/London';
const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const todayInLondon = (): string => new Intl.DateTimeFormat('en-CA', { timeZone: LONDON }).format(new Date());
const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

interface Organiser {
  relay: RelayFixture;
  day: string;
  swimDay: string;
  code(n: number): string;
  /** Publish an entry for a family item (`a`, `b`, `c`…) under epoch n. */
  entry(item: string, entry: Omit<PcalEntry, 'v' | 'status'> & { status?: PcalEntry['status'] }, n?: number): SignedEvent;
  meta(live: string[], extra?: Partial<PcalMeta>, n?: number): SignedEvent;
  d(item: string): string;
}

async function organiser(): Promise<Organiser> {
  const sk = crypto.getRandomValues(new Uint8Array(32));
  const keys = new Map([[1, crypto.getRandomValues(new Uint8Array(32))], [2, crypto.getRandomValues(new Uint8Array(32))]]);
  const pub = pcalPub(sk), dKey = pcalDKey(sk);
  const relay = await createRelay({ tls, auth: { kinds: [] } });
  let clock = 1_700_000_000;
  const d = (item: string) => pcalEntryD(dKey, item.repeat(32).slice(0, 32));
  const day = todayInLondon();
  return {
    relay, day, swimDay: addDays(day, 2), d,
    code: (n) => encodePcalLink({ pub, key: hex(keys.get(n)!), n, relays: [relay.endpoint] }),
    entry(item, fields, n = 1) {
      const event = signPcalEntry({ v: 1, status: 'confirmed', ...fields }, { sk, d: d(item), n, readKey: keys.get(n)!, createdAt: ++clock, rng });
      relay.inject(event);
      return event;
    },
    meta(live, extra = {}, n = 1) {
      const event = signPcalMeta({ v: 1, title: 'Swimming', rev: clock, live, ...extra } as PcalMeta, { sk, d: pcalMetaD(dKey), n, readKey: keys.get(n)!, createdAt: ++clock, rng });
      relay.inject(event);
      return event;
    },
  };
}

/** Opens a path the way a link in the open profile does, so the app never reloads. */
async function go(page: Page, href: string): Promise<void> {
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
async function followCode(page: Page, text: string): Promise<void> {
  await openCommunities(page);
  await page.getByLabel('Calendar link').fill(text);
  await expect(page.getByText('This is the code of a shared calendar.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
}
const agenda = (day: string) => `/calendar?view=agenda&date=${day}`;
/** Refresh on the Calendar screen and wait until the read has ended and been kept. */
async function refresh(page: Page, o: Organiser): Promise<void> {
  const before = o.relay.connections.length;
  await page.getByRole('button', { name: 'Refresh community calendars' }).click();
  await expect.poll(() => o.relay.connections.length).toBeGreaterThan(before);
  await expect(page.getByText('Reading Swimming')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh community calendars' })).toBeEnabled();
}

test('a guardian follows a shared calendar by a pasted code, sees its entries, loses a withdrawn one by the manifest, and copies one to the family calendar', async ({ page }) => {
  const o = await organiser();
  try {
    o.entry('a', { summary: 'Swim lessons', start: { date: o.swimDay }, location: 'Riverside Pool', rev: 1 });
    o.entry('b', { summary: 'Gala night', start: { date: addDays(o.day, 3), time: '18:00', tz: LONDON }, end: { date: addDays(o.day, 3), time: '19:30', tz: LONDON }, rev: 1 });
    o.entry('c', { summary: 'Old fair', start: { date: addDays(o.day, 1) }, rev: 1 }); // withdrawn before this reader came: on the relay, not in the meta
    o.meta([o.d('a'), o.d('b')]);

    await firstRun(page, { name: 'Rae' });
    await openCommunities(page);
    await page.getByLabel('Calendar link').fill(`Here's our swimming calendar: ${o.code(1)} — see you there`);
    await expect(page.getByText('This is the code of a shared calendar.', { exact: false })).toBeVisible();
    await expect(page.locator('code', { hasText: o.relay.endpoint })).toBeVisible();
    expect(o.relay.connections).toHaveLength(0);
    await page.getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.getByText('Swimming').first()).toBeVisible();
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();

    // The relay was asked for the meta and the listed entries only, and never answered an AUTH challenge.
    const filters = o.relay.connections.flatMap((c) => c.reads.flatMap((r) => r.filters));
    expect(filters.length).toBe(2);
    for (const filter of filters) expect(Object.keys(filter).every((key) => ['kinds', 'authors', '#d', 'limit'].includes(key))).toBe(true);
    expect(o.relay.received.some((frame) => frame.startsWith('["AUTH"'))).toBe(false);

    // The layer shows the live entries, labelled with the calendar's title; the withdrawn one is not there.
    await go(page, agenda(o.day));
    const swim = page.getByRole('link', { name: /Swim lessons/ });
    await expect(swim).toBeVisible();
    await expect(swim).toContainText('Swimming');
    await expect(page.getByRole('link', { name: /Gala night/ })).toContainText(/6:00\s*pm/i);
    await expect(page.getByRole('link', { name: /Old fair/ })).toHaveCount(0);

    // The organiser withdraws the gala: the newest meta no longer lists it. This reader never sees a kind 5, and it goes all the same.
    o.meta([o.d('a')]);
    await refresh(page, o);
    await expect(page.getByRole('link', { name: /Gala night/ })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Swim lessons/ })).toBeVisible();

    // Copy to the family calendar from the event's page.
    await page.getByRole('link', { name: /Swim lessons/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Swim lessons' })).toBeVisible();
    await expect(page.getByText('Shared event from Swimming')).toBeVisible();
    await expect(page.getByText('Riverside Pool')).toBeVisible();
    await page.getByRole('button', { name: 'Copy to my calendar' }).click();
    await expect(page.locator('#event-summary')).toHaveValue('Swim lessons');
    await expect(page.locator('#event-start-date')).toHaveValue(o.swimDay);
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Swim lessons' })).toBeVisible();
    const family = new URL(page.url()).pathname;
    expect(family).toMatch(/^\/calendar\/event\//);
    await expect(page.getByText('Swimming changed this event.')).toHaveCount(0);

    // The organiser edits it; one refresh finds it, and the family event says who changed it.
    o.entry('a', { summary: 'Swim lessons', start: { date: o.swimDay }, location: 'The new pool', rev: 2 });
    await go(page, agenda(o.day));
    await refresh(page, o);
    await go(page, family);
    await expect(page.getByText('Swimming changed this event.')).toBeVisible();
  } finally { await o.relay.close(); }
});

test('a new code is said in words and taken by pasting it; a stopped calendar stays stopped', async ({ page }) => {
  const o = await organiser();
  try {
    o.entry('a', { summary: 'Swim lessons', start: { date: o.swimDay }, rev: 1 });
    o.meta([o.d('a')]);
    await firstRun(page, { name: 'Rae' });
    await followCode(page, o.code(1));
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();

    // A new link: everything is published again under n=2. The old code's holder is told, and keeps what it has seen.
    o.entry('a', { summary: 'Swim lessons', start: { date: o.swimDay }, rev: 2 }, 2);
    o.meta([o.d('a')], {}, 2);
    await go(page, agenda(o.day));
    await refresh(page, o);
    await expect(page.getByText("This calendar's code has changed. Ask the organiser for the new code.")).toBeVisible();
    await expect(page.getByRole('link', { name: /Swim lessons/ })).toBeVisible();

    // The new code, pasted, updates the follow.
    await followCode(page, o.code(2));
    await expect(page.getByText("You now have this calendar's new code.")).toBeVisible();
    await go(page, agenda(o.day));
    await expect(page.getByRole('link', { name: /Swim lessons/ })).toBeVisible();
    await expect(page.getByText("This calendar's code has changed.", { exact: false })).toHaveCount(0);

    // The organiser stops sharing. A later meta that is not stopped (signed by whoever holds the old calendar key) does not bring it back.
    o.meta([], { stopped: true }, 2);
    await refresh(page, o);
    await expect(page.getByText('The organiser stopped sharing this calendar')).toBeVisible();
    await expect(page.getByRole('link', { name: /Swim lessons/ })).toHaveCount(0);
    o.meta([o.d('a')], {}, 2);
    const before = o.relay.connections.length;
    await page.getByRole('button', { name: 'Refresh community calendars' }).click();
    await page.waitForTimeout(2_000);
    expect(o.relay.connections.length, 'a stopped calendar is not asked again').toBe(before);
    await expect(page.getByText('The organiser stopped sharing this calendar')).toBeVisible();
    await expect(page.getByRole('link', { name: /Swim lessons/ })).toHaveCount(0);
  } finally { await o.relay.close(); }
});
