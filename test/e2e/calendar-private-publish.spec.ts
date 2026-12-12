import type { Page } from '@playwright/test';
import WebSocket from 'ws';
import { familyWorld, until } from '../fakes/family-world';
import { attachCalendarTransport, publishRound, publisherView, type RoundContext } from '../../src/lib/app/calendar-publisher';
import { createShare, newLink, shareStatus, type ShareContext } from '../../src/lib/app/calendar-shares';
import type { CalendarReadResult, CalendarTransport } from '../../src/lib/app/calendar-transport';
import { beginCalendarAudience, runCalendarAudience } from '../../src/lib/app/calendar-audience';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../src/lib/app/records';
import { itemKey, type Fathom } from '../../src/lib/core';
import { readCalShare } from '../../src/lib/core/facts/cal-share';
import { createNamedCalendar } from '../../src/lib/ui/calendar/named';
import { createCalendarRequest, editCalendarRequest, type CalendarValues } from '../../src/lib/ui/calendar/requests';
import { expect, test } from './base';
import { firstRun, nav } from './helpers';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// Spec 09 B.4–B.6: an organiser publishes a private shared calendar, and a reader follows it by its code (B.8's reader, already built). There is no Share screen yet and
// no page hook to drive one, so the organiser runs in this Node process: a real session (test/fakes/family-world) with its named calendar, events and `cal.share`, the
// real scheduler round (`publishRound`) and queue (`attachCalendarTransport`), sending over a plain WebSocket to the fixture relay in place of the pool's calendar
// socket. The pool's calendar socket itself (its own socket, no AUTH, the Worker's allowlist) is witnessed by relay-roles.spec.ts and the platform unit tests. The
// reader is a second profile in the browser, following the code through the app.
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
const CAL = 'ca'.repeat(16), GALA = 'e1'.repeat(16);

/** One WebSocket per operation, standing in for the pool's calendar socket: it never sends AUTH. */
function nodeTransport(sent: { relay: string; kind: number }[], frames: string[]): CalendarTransport {
  const open = (url: string): Promise<WebSocket> => new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { rejectUnauthorized: false });
    socket.once('open', () => resolve(socket)); socket.once('error', reject);
  });
  const send = (socket: WebSocket, frame: unknown[]): void => { const text = JSON.stringify(frame); frames.push(text); socket.send(text); };
  return {
    setCalendarGrants() {},
    protectCalendarKeys() {},
    beginCalendarPublication(input) {
      const wire = (input.payload as { wire: string }).wire, event = JSON.parse(wire) as { id: string; kind: number };
      const result = (async () => {
        const socket = await open(input.endpoint.url);
        try {
          return await new Promise<{ kind: 'accepted' } | { kind: 'refused'; note: string }>((resolve) => {
            socket.on('message', (data) => {
              const frame = JSON.parse(data.toString()) as unknown[];
              if (frame[0] === 'OK' && frame[1] === event.id) { sent.push({ relay: input.endpoint.url, kind: event.kind }); resolve(frame[2] === true ? { kind: 'accepted' } : { kind: 'refused', note: String(frame[3]) }); }
            });
            send(socket, ['EVENT', event]);
          });
        } finally { socket.close(); }
      })().catch(() => ({ kind: 'error' as const, code: 'connection' as const }));
      return { result, settled: result.then(() => {}) };
    },
    async readCalendar({ endpoint, filter }): Promise<CalendarReadResult> {
      const socket = await open(endpoint);
      try {
        return await new Promise<CalendarReadResult>((resolve) => {
          const events: string[] = [];
          socket.on('message', (data) => {
            const frame = JSON.parse(data.toString()) as unknown[];
            if (frame[0] === 'EVENT' && frame[1] === 'b') events.push(JSON.stringify(frame[2]));
            if (frame[0] === 'EOSE' && frame[1] === 'b') { send(socket, ['CLOSE', 'b']); resolve({ stop: 'eose', events }); }
          });
          send(socket, ['REQ', 'b', filter]);
        });
      } finally { socket.close(); }
    },
  };
}

interface Organiser { f: Fathom; share: string; code(): Promise<string>; publish(): Promise<void>; edit(v: Partial<CalendarValues>): Promise<void>; remove(): Promise<void>; newLink(): Promise<void>; close(): Promise<void> }
async function organiser(chosen: RelayFixture, other: RelayFixture, sent: { relay: string; kind: number }[], frames: string[], day: string): Promise<Organiser> {
  // The session's own scheduler round runs too, on the world's clock: start that clock now, so both rounds agree on today (age-out).
  const w = familyWorld({ startMs: Date.now() });
  const row = await w.setUpGuardian();
  const session = await w.open(w.main.runtime, row);
  let audience = '', device = '';
  await session.withHost(async (host) => {
    device = host.device.pubkey;
    const begun = await beginCalendarAudience(host, w.familyPorts, { children: [] });
    if (!begun.ok) throw new Error('organiser: no audience');
    audience = begun.tierId;
    if ((await runCalendarAudience(host, w.familyPorts, new AbortController().signal)).status !== 'done') throw new Error('organiser: audience not done');
    const previous = latestRecordEvent(host.fathom().snapshot()!)!;
    const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: [chosen.endpoint, other.endpoint], media: [] } }), w.clock.nowSeconds());
    if (!(await host.fathom().save(familyFact(record))).ok) throw new Error('organiser: mode 2 refused');
  });
  const f = session.fathom() as Fathom;
  const made = createNamedCalendar(f.snapshot()!, f.person, CAL, { name: 'Swimming', audience });
  if (!made.ok || !(await f.saveMany(made.write.requests, made.write.guards)).ok) throw new Error('organiser: no calendar');
  let gala: CalendarValues = { summary: 'Gala night', description: '', location: 'Riverside Pool', start: { date: addDays(day, 2) }, rrule: '', participants: [], reminders: [], status: 'confirmed', audience, calendar: CAL };
  const created = createCalendarRequest(f.snapshot()!, f.person, GALA, gala);
  if (!created || !(await f.saveMany([created])).ok) throw new Error('organiser: no event');
  const rng = { bytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
  const ctx: ShareContext = { f, device, rng };
  const shared = await createShare(ctx, CAL, [chosen.endpoint]);
  if (!shared.ok) throw new Error('organiser: share refused: ' + shared.reason);
  const round: RoundContext = { f, device, rng, nowSec: () => Math.floor(Date.now() / 1000), today: () => day };
  const publisher = attachCalendarTransport(f, { transport: nodeTransport(sent, frames), live: () => true, timers: { schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } } as never, nowSec: round.nowSec, onError: (e) => { throw e; } });
  const shareOf = () => readCalShare(f.snapshot()!.model.items.get(itemKey(f.person, shared.item, 'cal.share'))!.result.state!.fields)!;
  const publish = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) {
      const work = await publishRound(round);
      if (work.get(shared.item) !== 'waiting-read-back') break;
      await until(() => publisherView(f, shared.item, shareOf()).readBack !== 'running', 'read-back');
    }
    await publisher.settled();
    await until(() => publisherView(f, shared.item, shareOf()).queued === 0, 'queue drained');
    await publisher.settled();
  };
  return {
    f, share: shared.item, publish,
    code: async () => (await shareStatus(ctx, CAL))!.code,
    async edit(change) {
      gala = { ...gala, ...change };
      const r = editCalendarRequest(f.snapshot()!, f.person, f.person, GALA, gala);
      if (!r || !(await f.saveMany([r])).ok) throw new Error('organiser: edit refused');
    },
    async remove() {
      const r = await f.saveMany([{ vaultOwner: f.person, tierName: 'audience', tierId: audience, content: { type: 'cal.event', item: GALA, op: 'tombstone' } }]);
      if (!r.ok) throw new Error('organiser: delete refused');
    },
    async newLink() { const r = await newLink(ctx, shared.item); if (!r.ok) throw new Error('organiser: new link refused: ' + r.reason); },
    close: async () => { publisher.stop(); await session.close(); },
  };
}

async function go(page: Page, href: string): Promise<void> {
  await page.evaluate((path) => { const link = document.createElement('a'); link.href = path; document.body.appendChild(link); link.click(); link.remove(); }, href);
}
async function followCode(page: Page, text: string): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/communities"]').first().click();
  await page.getByLabel('Calendar link').fill(text);
  await expect(page.getByText('This is the code of a shared calendar.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
}
async function refresh(page: Page, relay: RelayFixture): Promise<void> {
  const before = relay.connections.length;
  await page.getByRole('button', { name: 'Refresh community calendars' }).click();
  await expect.poll(() => relay.connections.length).toBeGreaterThan(before);
  await expect(page.getByText('Reading Swimming')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh community calendars' })).toBeEnabled();
}

test('an organiser shares a calendar; a reader follows the code and sees an edit, a deletion and a new link; only the chosen relay gets it, with no AUTH', async ({ page }) => {
  const chosen = await createRelay({ tls }), other = await createRelay({ tls });
  const sent: { relay: string; kind: number }[] = [], frames: string[] = [];
  const day = todayInLondon();
  const o = await organiser(chosen, other, sent, frames, day);
  try {
    await o.publish();
    expect(sent.map((s) => s.kind)).toEqual([30871, 30872]);

    // The reader follows the code and sees the event.
    await firstRun(page, { name: 'Rae' });
    await followCode(page, `Our swimming calendar: ${await o.code()}`);
    await expect(page.getByText(/^Last updated (?!never)/)).toBeVisible();
    await go(page, `/calendar?view=agenda&date=${day}`);
    await expect(page.getByRole('link', { name: /Gala night/ })).toBeVisible();

    // The organiser edits it; the reader sees the edit.
    await o.edit({ summary: 'Gala evening', location: 'Town Pool' });
    await o.publish();
    expect(sent.map((s) => s.kind)).toEqual([30871, 30872, 30871]);
    await refresh(page, chosen);
    await expect(page.getByRole('link', { name: /Gala evening/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Gala night/ })).toHaveCount(0);

    // The organiser deletes it: the meta without it, then its kind 5; it disappears for the reader.
    await o.remove();
    await o.publish();
    expect(sent.slice(3).map((s) => s.kind)).toEqual([30872, 5]);
    await refresh(page, chosen);
    await expect(page.getByRole('link', { name: /Gala evening/ })).toHaveCount(0);

    // A new link: the old code says the code has changed.
    await o.newLink();
    await o.publish();
    await refresh(page, chosen);
    await expect(page.getByText("This calendar's code has changed. Ask the organiser for the new code.")).toBeVisible();

    // Contacts: the organiser's publishing reached only the chosen relay of the family's two, and never sent AUTH.
    expect(new Set(sent.map((s) => s.relay))).toEqual(new Set([chosen.endpoint]));
    expect(other.connections).toHaveLength(0);
    expect(frames.some((frame) => frame.startsWith('["AUTH"'))).toBe(false);
  } finally {
    await o.close();
    await chosen.close(); await other.close();
  }
});
