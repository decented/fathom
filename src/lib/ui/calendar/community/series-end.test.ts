import { describe, expect, it, vi } from 'vitest';
import type { CommunityView, Follow, ShareRule } from '../../../app/communities';
import { privateCommunityEvent } from '../../../app/private-calendars';
import { addDays, addYearsClamped, expandEvent, parseRRule, wallToInstant, type CalendarEvent, type CalendarTime } from '../../../core/calendar';
import { pcalAgedOut, PCAL_AGE_OUT_DAYS } from '../../../core/calendar/pcal-publish';
import type { PcalEntry } from '../../../core/calendar/pcal-wire';
import { lastEndMs, planShare } from './share';
import { SERIES_ZONE_WORK } from '../../../core/calendar/recurrence';

// Planning a series converts at most its zone budget (`SERIES_ZONE_WORK`: where a timed count is checked for DST gaps) and a few ends: measured about 5 conversions a series
// (21 with 64 moved occurrences). Past the budget the end is over-estimated, which costs none. The old walk of 2,000 weeks was some thousands each.
const ZONE_WORK_PER_SERIES = SERIES_ZONE_WORK, OVERRIDES_PER_SERIES = 2 * SERIES_ZONE_WORK;

// The final calendar review's Major 1: a followed private series' end is worked out at a bounded cost, whatever rule the organiser (outside the family) publishes,
// and agrees with the old walk on ordinary series. The old walk is kept here, as the reference.

const DAY = 86_400_000;
function oldSingleEndMs(start: CalendarTime, end: CalendarTime | undefined): number | null {
  const last = end ?? start;
  const at = 'time' in last ? wallToInstant(last) : Date.parse(`${last.date}T00:00:00Z`);
  if (at === null || Number.isNaN(at)) return null;
  return 'time' in last ? at : at + DAY;
}
/** share.ts's lastEndMs before the fix: two-year windows of `expandEvent`, up to 50. */
function oldLastEndMs(event: CalendarEvent): number | null {
  if (event.rrule === undefined) return oldSingleEndMs(event.start, event.end);
  let rule;
  try { rule = parseRRule(event.rrule); } catch { return null; }
  if (rule.count === undefined && rule.until === undefined) return Infinity;
  let last = -Infinity, seen = 0, from = event.start.date;
  for (let window = 0; window < 50; window++) {
    const to = addYearsClamped(from, 2);
    let occurrences;
    try { occurrences = expandEvent(event, { from, to }, { includeCancelled: true, maxOccurrences: 100_000, maxCandidates: 1_000_000 }); } catch { return null; }
    for (const o of occurrences) {
      seen++;
      if (o.status === 'cancelled') continue;
      const end = o.endInstant ?? oldSingleEndMs(o.start, o.end);
      if (end === null) return null;
      if (end > last) last = end;
    }
    if ((rule.until !== undefined && to > rule.until) || (rule.count !== undefined && seen >= rule.count)) return last === -Infinity ? oldSingleEndMs(event.start, event.end) : last;
    from = to;
  }
  return Infinity;
}
/** pcal-publish.ts's pcalAgedOut before the fix. */
function oldAgedOut(event: CalendarEvent, today: string): boolean {
  const cutoff = addDays(today, -PCAL_AGE_OUT_DAYS);
  const endDate = (t: { start: CalendarTime; end?: CalendarTime }) => (t.end ?? t.start).date;
  if (event.rrule === undefined) return endDate(event) < cutoff;
  let rule;
  try { rule = parseRRule(event.rrule); } catch { return false; }
  if (rule.count === undefined && rule.until === undefined) return false;
  if (rule.until !== undefined && rule.until >= cutoff) return false;
  let from = event.start.date, seen = 0;
  for (let window = 0; window < 64 && from <= cutoff; window++) {
    const to = addDays(from, 700);
    let found;
    try { found = expandEvent(event, { from, to }, { includeCancelled: true, maxOccurrences: 100_000 }); } catch { return false; }
    seen += found.length;
    if (found.some((o) => endDate(o) >= cutoff)) return false;
    if (rule.count !== undefined && seen >= rule.count) return true;
    from = to;
  }
  return rule.count === undefined;
}

let ids = 0;
const at = (date: string, time: string) => ({ date, time, tz: 'Europe/London' });
/** A timed series (an hour long), each with its own id so no result is reused from the cache. */
const timed = (start: string, rrule: string, over: Partial<CalendarEvent> = {}, time = '10:00'): CalendarEvent =>
  ({ eventId: `e${++ids}`, summary: 'Swim', start: at(start, time), end: at(start, `${String(Number(time.slice(0, 2)) + 1).padStart(2, '0')}${time.slice(2)}`), rrule, ...over });
const allDay = (start: string, rrule: string, over: Partial<CalendarEvent> = {}): CalendarEvent => ({ eventId: `e${++ids}`, summary: 'Swim', start: { date: start }, rrule, ...over });
/** The work a body does, counted as zone conversions (calls to the runtime's formatter, all that its time is spent on): the same on every run and every machine,
 * whatever the load. */
function conversions<T>(body: () => T): { value: T; count: number } {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
  try { const value = body(); return { value, count: spy.mock.calls.length }; } finally { spy.mockRestore(); }
}

describe('the cost of a series end is bounded (Major 1)', () => {
  it("the review's FREQ=DAILY;UNTIL=20991231 series: worked out in a bounded number of conversions, the same from any start, to its last occurrence", () => {
    lastEndMs(timed('2026-01-01', 'FREQ=DAILY;UNTIL=20991231')); // loads the zone
    const near = conversions(() => lastEndMs(timed('2026-01-02', 'FREQ=DAILY;UNTIL=20991231', {}, '11:07')));
    const far = conversions(() => lastEndMs(timed('2000-01-02', 'FREQ=DAILY;UNTIL=20991231', {}, '12:09')));
    console.info(`lastEndMs, daily to 2099: ${near.count} conversions from 2026, ${far.count} from 2000`);
    // Only the last span before UNTIL is looked at: the walk of 26,000 days was 26,000 conversions.
    expect(near.count).toBeLessThanOrEqual(40);
    expect(far.count).toBeLessThanOrEqual(40);
    expect(Math.abs(near.count - far.count)).toBeLessThanOrEqual(4);
    expect(near.value).toBe(wallToInstant(at('2099-12-31', '12:07')));
    expect(far.value).toBe(wallToInstant(at('2099-12-31', '13:09')));
  });

  it('an ended daily series of ten years ages out in a bounded number of conversions, the same whatever its age', () => {
    pcalAgedOut(timed('2016-01-01', 'FREQ=DAILY;UNTIL=20251231'), '2026-12-10'); // loads the zone
    const ten = conversions(() => pcalAgedOut(timed('2016-01-02', 'FREQ=DAILY;UNTIL=20251231', {}, '11:07'), '2026-12-10'));
    const thirty = conversions(() => pcalAgedOut(timed('1996-01-02', 'FREQ=DAILY;UNTIL=20251231', {}, '12:09'), '2026-12-10'));
    console.info(`pcalAgedOut, daily to 2025: ${ten.count} conversions from 2016, ${thirty.count} from 1996`);
    expect(ten.value).toBe(true);
    expect(thirty.value).toBe(true);
    expect(ten.count).toBeLessThanOrEqual(40);
    expect(thirty.count).toBeLessThanOrEqual(40);
    expect(Math.abs(ten.count - thirty.count)).toBeLessThanOrEqual(4);
  });

  const PUB = 'ab'.repeat(32), NOW = Date.UTC(2026, 11, 10, 9, 0) / 1000;
  const follow: Follow & { share: ShareRule } = { type: 'public', id: 'f1', publisher: PUB, identifier: 'club', relays: ['wss://r.example'], title: 'Club', on: false, followedAt: 1, readAt: NOW, failed: false, share: { children: ['b1'.repeat(32)], mode: 'check', skips: [] } };
  // Each set has its own minute of the hour, so no run reuses the zone conversions another kept.
  const entries = (rrule: (i: number) => string, set = 0) => Array.from({ length: 256 }, (_, i) => {
    const mm = String(set % 60).padStart(2, '0');
    const entry: PcalEntry = { v: 1, summary: `Swim ${i}`, start: at(addDays('2026-01-01', i), `10:${mm}`), end: at(addDays('2026-01-01', i), `11:${mm}`), status: 'confirmed', rev: 1, rrule: rrule(i) };
    return privateCommunityEvent(PUB, (set * 1000 + i).toString(16).padStart(32, '0'), entry, 5)!;
  });
  const viewOf = (events: ReturnType<typeof entries>): CommunityView => ({ calendar: { id: '99'.repeat(32), title: 'Club', members: events.map((e) => e.address), leftOut: 0, truncated: false }, events });
  const plan = (events: ReturnType<typeof entries>) => conversions(() => planShare({ follow, view: viewOf(events), copies: [], family: [], deleted: new Set(), viewer: 'a1'.repeat(32), now: NOW }).waiting.length);

  it('256 such entries (each its own start) plan in a bounded number of conversions each', () => {
    plan(entries(() => 'FREQ=DAILY;UNTIL=20991231', 0)); // loads the zone
    const { value, count } = plan(entries(() => 'FREQ=DAILY;UNTIL=20991231', 1));
    console.info(`planShare, 256 daily series to 2099: ${count} conversions`);
    expect(value).toBe(256);
    expect(count).toBeLessThanOrEqual(256 * 8); // the days share their end: the old walk was 26,000 each
  });

  it('the worst counted case: 256 timed weekly series of 2,000 occurrences each plan within the zone budget (SERIES_ZONE_WORK conversions of its own, then an over-estimate)', () => {
    plan(entries(() => 'FREQ=WEEKLY;COUNT=2000', 10)); // loads the zone
    const { value, count } = plan(entries(() => 'FREQ=WEEKLY;COUNT=2000', 11));
    console.info(`planShare, 256 weekly COUNT=2000: ${count} conversions`);
    expect(value).toBe(256);
    expect(count).toBeLessThanOrEqual(256 * ZONE_WORK_PER_SERIES);
  });

  it('the worst case with overrides: 256 timed weekly series, each with 64 moved occurrences, plan within a bounded number of conversions', () => {
    const make = (set: number) => Array.from({ length: 256 }, (_, i) => {
      const start = addDays('2026-01-05', i * 7), mm = String(set % 60).padStart(2, '0');
      const overrides = Array.from({ length: 64 }, (_, k) => { const date = addDays(start, 7 * k); return { recurrenceId: date, start: at(date, `12:${mm}`), end: at(date, `13:${mm}`) }; });
      const entry: PcalEntry = { v: 1, summary: `Swim ${i}`, start: at(start, `10:${mm}`), end: at(start, `11:${mm}`), status: 'confirmed', rev: 1, rrule: 'FREQ=WEEKLY;UNTIL=20991231', overrides };
      return privateCommunityEvent(PUB, (set * 1000 + 500 + i).toString(16).padStart(32, '0'), entry, 5)!;
    });
    plan(make(20)); // loads the zone
    const events = make(21), t = performance.now();
    const { value, count } = plan(events);
    const ms = performance.now() - t;
    console.info(`planShare, 256 weekly series with 64 overrides each: ${count} conversions, ${ms.toFixed(0)} ms`);
    expect(value).toBe(256);
    expect(count).toBeLessThanOrEqual(256 * OVERRIDES_PER_SERIES);
    // The one wall-clock check, generous (several times the cost of the old walk): a regression the count missed still shows.
    expect(ms).toBeLessThan(20_000);
  });

  it('a counted series over the budget counts as future, and never ages out', () => {
    const event = timed('1990-01-01', 'FREQ=DAILY;COUNT=2001');
    expect(lastEndMs(event)).toBe(Infinity);
    expect(pcalAgedOut(event, '2026-12-10')).toBe(false);
  });

  it('a long timed counted series past the zone budget is over-estimated, never under-estimated', () => {
    // 1,500 Mondays from 1990-01-01: the old walk would take seconds, so the true last date is worked out by hand (no DST gap at 10:00 in London).
    const event = timed('1990-01-01', 'FREQ=WEEKLY;COUNT=1500');
    const last = addDays('1990-01-01', 7 * 1499);
    const end = lastEndMs(event)!;
    expect(end).toBeGreaterThanOrEqual(wallToInstant(at(last, '11:00'))!);
    expect(end).toBeLessThan(wallToInstant(at(addDays(last, 7 * 80), '11:00'))!);
    expect(pcalAgedOut(event, '2026-12-10')).toBe(true);
  });
});

describe('the end agrees with the old walk on ordinary series', () => {
  const NOWS = ['2026-06-01', '2026-11-20', '2026-12-10', '2027-01-20', '2027-03-01', '2027-06-01'].map((d) => Date.parse(`${d}T12:00:00Z`));
  const cases: [string, CalendarEvent][] = [
    ['weekly, COUNT=10, ended', timed('2026-09-01', 'FREQ=WEEKLY;COUNT=10')],
    ['weekly, COUNT=10, still running', timed('2026-12-01', 'FREQ=WEEKLY;COUNT=10')],
    ['weekly BYDAY=TU,TH, COUNT=10', timed('2026-09-01', 'FREQ=WEEKLY;BYDAY=TU,TH;COUNT=10')],
    ['daily, UNTIL next month', timed('2026-12-01', 'FREQ=DAILY;UNTIL=20270110')],
    ['daily, UNTIL last month (ended)', timed('2026-10-01', 'FREQ=DAILY;UNTIL=20261110')],
    ['monthly on the 31st, COUNT=6 (all day)', allDay('2026-01-31', 'FREQ=MONTHLY;COUNT=6')],
    ['monthly, UNTIL next year', timed('2026-01-15', 'FREQ=MONTHLY;UNTIL=20270415')],
    ['yearly, COUNT=3, ended', allDay('2023-05-01', 'FREQ=YEARLY;COUNT=3')],
    ['every other day, COUNT=30, with the last one cancelled', timed('2026-10-01', 'FREQ=DAILY;INTERVAL=2;COUNT=30', { overrides: [{ recurrenceId: addDays('2026-10-01', 58), status: 'cancelled' }] })],
    ['weekly, COUNT=5, an early one moved past the end', timed('2026-10-05', 'FREQ=WEEKLY;COUNT=5', { overrides: [{ recurrenceId: '2026-10-12', start: at('2026-11-20', '09:00'), end: at('2026-11-20', '12:00') }] })],
    ['daily at 01:30 across the spring gap, COUNT=40', timed('2027-03-01', 'FREQ=DAILY;COUNT=40', {}, '01:30')],
    ['daily at 01:30 across the spring gap, UNTIL', timed('2027-03-01', 'FREQ=DAILY;UNTIL=20270328', {}, '01:30')],
    ['a whole series cancelled', timed('2026-09-01', 'FREQ=WEEKLY;COUNT=10', { status: 'cancelled' })],
    ['monthly BYDAY (not supported: no end on either side)', timed('2026-09-01', 'FREQ=MONTHLY;BYDAY=MO;COUNT=10')],
  ];
  it.each(cases)('%s: the same end', (_, event) => {
    expect(lastEndMs(event)).toBe(oldLastEndMs(event));
  });
  it.each(cases)('%s: ended and aged out alike at every date', (_, event) => {
    const now = lastEndMs(event), old = oldLastEndMs(event);
    for (const t of NOWS) expect(now === null ? null : now <= t).toBe(old === null ? null : old <= t);
    for (const t of NOWS) { const today = new Date(t + 40 * DAY).toISOString().slice(0, 10); expect(pcalAgedOut(event, today)).toBe(oldAgedOut(event, today)); }
  });

  it('counted series of every shape (frequency, interval, BYDAY, month ends, leap days, DST-gap times, all day): the same end as the walk', () => {
    const rules = ['FREQ=DAILY', 'FREQ=DAILY;INTERVAL=3', 'FREQ=WEEKLY', 'FREQ=WEEKLY;INTERVAL=2', 'FREQ=MONTHLY', 'FREQ=MONTHLY;INTERVAL=5', 'FREQ=YEARLY', 'FREQ=YEARLY;INTERVAL=3'];
    const starts = ['2024-01-31', '2024-02-29', '2027-03-28', '2026-10-25', '2026-08-30'];
    let checked = 0;
    for (const base of rules) for (const start of starts) for (const count of [1, 5, 13]) for (const shape of ['day', '10:00', '01:30'] as const) {
      const byday = base.startsWith('FREQ=WEEKLY') ? [`;BYDAY=${['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][(new Date(`${start}T00:00:00Z`).getUTCDay() + 6) % 7]},SA`, ''] : [''];
      for (const extra of byday) {
        const rrule = `${base}${extra.endsWith('SA,SA') ? '' : extra};COUNT=${count}`;
        const event = shape === 'day' ? allDay(start, rrule) : timed(start, rrule, {}, shape);
        let old: number | null;
        try { old = oldLastEndMs(event); } catch { old = null; }
        // The walk gave up after 100 years (Infinity); the end is now worked out, and lies past that.
        const end = lastEndMs(event);
        if (old === Infinity && end !== null && end > Date.parse(`${addYearsClamped(start, 100)}T00:00:00Z`)) { checked++; continue; }
        expect([rrule, start, shape, end]).toEqual([rrule, start, shape, old]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(300);
  });

  it('an override that names no occurrence: the old walk could not say (null); it is now left out, since it cannot end the series', () => {
    const event = timed('2026-09-01', 'FREQ=WEEKLY;COUNT=3', { overrides: [{ recurrenceId: '2026-09-02', summary: 'x' }] });
    expect(oldLastEndMs(event)).toBeNull();
    expect(lastEndMs(event)).toBe(wallToInstant(at('2026-09-15', '11:00')));
  });

  it('many moved occurrences: the latest four are worked out exactly, the rest never under-estimated', () => {
    const overrides = Array.from({ length: 10 }, (_, k) => { const date = addDays('2026-09-07', 7 * k); return { recurrenceId: date, start: at(addDays(date, 1), '12:00'), end: at(addDays(date, 1), '13:00') }; });
    const event = timed('2026-09-07', 'FREQ=WEEKLY;COUNT=10', { overrides });
    expect(lastEndMs(event)).toBe(oldLastEndMs(event));
  });

  it('a weekly series ending mid-week on UNTIL: the end is the last occurrence, not UNTIL', () => {
    const event = timed('2026-09-07', 'FREQ=WEEKLY;UNTIL=20261111');
    expect(lastEndMs(event)).toBe(oldLastEndMs(event));
    expect(lastEndMs(event)).toBe(wallToInstant(at('2026-11-09', '11:00')));
  });
});
