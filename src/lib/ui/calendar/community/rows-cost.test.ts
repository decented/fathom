import { describe, expect, it, vi } from 'vitest';
import { privateCommunityEvent } from '../../../app/private-calendars';
import { addDays, expandWindow, weekday, type CalendarEvent } from '../../../core/calendar';
import { EXPAND_REACH } from '../../../core/calendar/recurrence';
import type { PcalEntry } from '../../../core/calendar/pcal-wire';
import { LOOK_BACK_TOTAL } from '../../../views/calendar';
import { eventKey, FOLLOW_WALK_ALLOWANCE, followWalkAllowance, privateLayer, privateRows } from './rows';

// Drawing a followed private series costs work in proportion to the window, not to the series' age: the organiser (outside the family) controls the rule.

const PUB = 'ab'.repeat(32), WEEK = { from: '2026-12-07', to: '2026-12-14' }, follow = { id: 'f'.repeat(32), title: 'Club' };
const at = (date: string, time: string) => ({ date, time, tz: 'Europe/London' });
let ids = 0;
/** A timed daily series from 2000 (an hour in the day, London), each with its own content and its own time of day (720 of them), so nothing is reused from a cache,
 * nor one series' zone conversions by another. */
const since = (year: number, rrule: string) => {
  const n = ++ids, start = addDays(`${year}-01-01`, n % 5), minute = String(n % 60).padStart(2, '0'), hour = 6 + Math.floor(n / 60) % 12;
  const entry: PcalEntry = { v: 1, summary: `Swim ${n}`, start: at(start, `${String(hour).padStart(2, '0')}:${minute}`), end: at(start, `${String(hour + 1).padStart(2, '0')}:${minute}`), status: 'confirmed', rev: 1, rrule };
  return privateCommunityEvent(PUB, n.toString(16).padStart(32, '0'), entry, 5)!;
};
const since2000 = (rrule: string) => since(2000, rrule);
/** The work a body does, counted as the zone conversions it makes (each a call to the runtime's formatToParts, which is all that wall-clock time is spent on): the same
 * on every run and every machine, whatever the load: the assertions that count never look at a clock. */
function conversions<T>(body: () => T): { value: T; count: number } {
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
  try { const value = body(); return { value, count: spy.mock.calls.length }; } finally { spy.mockRestore(); }
}
const draw = (events: ReturnType<typeof since>[]) => conversions(() => privateRows(follow, events, WEEK, 'Europe/London').length);
// A week of one timed daily series is seven occurrences, each converting its start and end (a handful of samples apiece), and a fixed cost for the series' own checks:
// about 30 to 40 conversions in all, whatever the series' age. Walking it from 2000 would be some thousands.
const PER_SERIES = 64;
/** One step of a walk costs about one conversion (the days of a series share samples); twice that is allowed. */
const WALK_SAMPLES = 2;

describe('the cost of drawing a long series is bounded by the window', () => {
  for (const rrule of ['FREQ=DAILY;COUNT=20000', 'FREQ=DAILY']) {
    it(`a daily series (${rrule}) shown in a week of 2026: a bounded number of conversions, the same from 2000 as from 2025, every day drawn`, () => {
      draw([since2000(rrule)]); // loads the zone
      const old = draw([since(2000, rrule)]), young = draw([since(2025, rrule)]);
      console.info(`privateRows, one ${rrule} series, a week: ${old.count} conversions from 2000, ${young.count} from 2025`);
      expect(old.value).toBe(7);
      expect(young.value).toBe(7);
      expect(old.count).toBeLessThanOrEqual(PER_SERIES);
      expect(young.count).toBeLessThanOrEqual(PER_SERIES);
      expect(Math.abs(old.count - young.count)).toBeLessThanOrEqual(8);
    });

    it(`256 such series (${rrule}): conversions bounded by the days drawn, not by the series' age`, () => {
      const old = draw(Array.from({ length: 256 }, () => since(2000, rrule))), young = draw(Array.from({ length: 256 }, () => since(2025, rrule)));
      console.info(`privateRows, 256 ${rrule} series, a week: ${old.count} conversions from 2000, ${young.count} from 2025`);
      expect(old.value).toBe(256 * 7);
      expect(young.value).toBe(256 * 7);
      expect(old.count).toBeLessThanOrEqual(256 * PER_SERIES);
      expect(young.count).toBeLessThanOrEqual(256 * PER_SERIES);
    });
  }
});

describe('a series too long to show in full', () => {
  it('draws what can be told, and is listed once, by its name', () => {
    // 20,000 days at 10:00 from 2000: the days just past its 20,000th candidate are in the band where DST gaps could still count, and telling them would walk
    // 20,000 days, past `EXPAND_REACH`.
    const count = 2 * EXPAND_REACH;
    const entry: PcalEntry = { v: 1, summary: 'Long swim', start: at('2000-01-01', '10:00'), end: at('2000-01-01', '11:00'), status: 'confirmed', rev: 1, rrule: `FREQ=DAILY;COUNT=${count}` };
    const event = privateCommunityEvent(PUB, 'c'.repeat(32), entry, 5)!;
    const end = addDays('2000-01-01', count - 1);
    const drawn = privateLayer(follow, [event, since2000('FREQ=DAILY')], { from: addDays(end, -2), to: addDays(end, 5) }, 'Europe/London');
    expect(drawn.tooLong).toEqual([{ key: `community:${follow.id}:${drawn.rows.find((r) => r.summary === 'Long swim')!.event}`, summary: 'Long swim' }]);
    expect(drawn.rows.filter((r) => r.summary === 'Long swim').map((r) => r.date)).toEqual([addDays(end, -2), addDays(end, -1), end]);
    expect(drawn.rows.filter((r) => r.summary !== 'Long swim')).toHaveLength(7);
    // A week long after its end is plainly empty, and says nothing.
    expect(privateLayer(follow, [event], { from: addDays(end, 400), to: addDays(end, 407) }, 'Europe/London')).toEqual({ rows: [], tooLong: [] });
  });
});

describe('the worst case the organiser can choose', () => {
  it('256 timed counted series each ending in the week shown (the band where DST gaps could count): the first draw walks each once, about a conversion a candidate', () => {
    // Each series' last day falls in the week, so every one asks for its exact last occurrence; COUNT at the budget's edge makes the walk as long as it may be.
    const make = (set: number) => Array.from({ length: 256 }, (_, i) => {
      const n = set * 1000 + i, minute = String(i % 60).padStart(2, '0'), hour = String(6 + Math.floor(i / 60)).padStart(2, '0');
      const count = 480, start = addDays(WEEK.from, -count + 1 + (i % 7));
      const entry: PcalEntry = { v: 1, summary: `Late ${n}`, start: at(start, `${hour}:${minute}`), end: at(start, `${hour}:${minute}`.replace(/^(\d\d)/, (h) => String(Number(h) + 1).padStart(2, '0'))), status: 'confirmed', rev: 1, rrule: `FREQ=DAILY;COUNT=${count}` };
      return privateCommunityEvent(PUB, (900_000 + n).toString(16).padStart(32, '0'), entry, 5)!;
    });
    make(0); // loads the zone
    const events = make(1), t = performance.now();
    const { value: drawn, count } = conversions(() => privateLayer(follow, events, WEEK, 'Europe/London'));
    const ms = performance.now() - t;
    console.info(`privateLayer, 256 series in their band, first draw: ${count} conversions, ${ms.toFixed(0)} ms`);
    expect(drawn.tooLong).toEqual([]);
    expect(drawn.rows.length).toBeGreaterThan(256);
    // The walk of each series costs about one conversion a candidate (480 of them here; never more than EXPAND_REACH), and the draw of its week is as for any other series.
    expect(count).toBeLessThanOrEqual(256 * (480 * WALK_SAMPLES + PER_SERIES));
    // The one wall-clock check, generous (the old walk of such a set took 82 s): a regression that the count missed still shows.
    expect(ms).toBeLessThan(20_000);
  });
});

describe('a followed calendar\'s walks cost at most its allowance in a session (the re-check of the rows fix)', () => {
  // 256 daily series at 01:MM London (the spring gap skips 01:00-01:59 on the last Sunday of March), COUNT=9,900 from January 2000, each with an override on its last
  // occurrence. That occurrence's index is past COUNT (the gaps pushed it on), so telling whether the override names an occurrence walks the series from 2000: about
  // 9,930 conversions a series, 2.5 million in all, on the first draw of any window after each start. The allowance bounds that per calendar.
  const COUNT = 9_900;
  const springGap = (date: string) => date.slice(5, 7) === '03' && weekday(date) === 6 && Number(date.slice(8)) >= 25;
  /** The last occurrence, counted by date alone (no conversion): the COUNT-th day from `start` that is not a spring-gap day. */
  const lastOf = (start: string) => { for (let n = 0, d = start; ; d = addDays(d, 1)) if (!springGap(d) && ++n === COUNT) return d; };
  const entryOf = (i: number) => {
    const start = addDays('2000-01-03', Math.floor(i / 60)), time = `01:${String(i % 60).padStart(2, '0')}`;
    const entry: PcalEntry = { v: 1, summary: `Night ${i}`, start: at(start, time), status: 'confirmed', rev: 1, rrule: `FREQ=DAILY;COUNT=${COUNT}`, overrides: [{ recurrenceId: lastOf(start), summary: 'Last night' }] };
    return entry;
  };
  const organiser = Array.from({ length: 256 }, (_, i) => privateCommunityEvent(PUB, (800_000 + i).toString(16).padStart(32, '0'), entryOf(i), 5)!);
  const club = { id: 'e'.repeat(32), title: 'Night club' };

  it('256 series with one override each past COUNT: the first draw costs at most the allowance (and a draw\'s fixed cost a series), the next costs no walk', () => {
    const allowance = followWalkAllowance(club.id);
    expect(followWalkAllowance(club.id)).toBe(allowance);
    expect(allowance.remaining).toBe(FOLLOW_WALK_ALLOWANCE);
    const first = conversions(() => privateLayer(club, organiser, WEEK, 'Europe/London', allowance));
    const walked = FOLLOW_WALK_ALLOWANCE - allowance.remaining;
    console.info(`privateLayer, 256 series with an override past COUNT, first draw: ${first.count} conversions (walks: ${walked} of the allowance ${FOLLOW_WALK_ALLOWANCE})`);
    // The week is within every series' count: drawn in full, whatever the walks.
    expect(first.value.rows).toHaveLength(256 * 7);
    expect(first.value.tooLong).toEqual([]);
    expect(walked).toBeLessThanOrEqual(FOLLOW_WALK_ALLOWANCE + 8);
    expect(first.count).toBeLessThanOrEqual(FOLLOW_WALK_ALLOWANCE + 256 * PER_SERIES);
    const second = conversions(() => privateLayer(club, organiser, WEEK, 'Europe/London', allowance));
    console.info(`privateLayer, the same, second draw: ${second.count} conversions`);
    expect(second.value).toEqual(first.value);
    expect(second.count).toBeLessThanOrEqual(256 * PER_SERIES);
    // Another calendar has its own allowance.
    expect(followWalkAllowance('d'.repeat(32)).remaining).toBe(FOLLOW_WALK_ALLOWANCE);
  }, 60_000);

  it('past the allowance, a window at a series\' end draws what its walk can tell and says so; the family\'s own series with the same start and rule stay exact', async () => {
    const allowance = followWalkAllowance(club.id);
    privateLayer(club, organiser, WEEK, 'Europe/London', allowance); // spends it, if the test above did not
    expect(allowance.remaining).toBeLessThanOrEqual(0);
    const cut = [200, 201, 255];
    // From before the band (indices below COUNT, drawn whatever the walk) to past the end.
    const end = lastOf(entryOf(255).start.date), window = { from: addDays(end, -40), to: addDays(end, 4) };
    const drawn = privateLayer(club, cut.map((i) => organiser[i]!), window, 'Europe/London', allowance);
    expect(drawn.tooLong.map((t) => t.summary)).toEqual(cut.map((i) => `Night ${i}`));
    // The family's own series, which share these walks (the same start and rule), have no allowance: exact, as a fresh engine (after a restart) tells them.
    const family = cut.map((i): CalendarEvent => ({ ...organiser[i]!.entry!, eventId: `family-${i}` }));
    const exact = family.map((event) => expandWindow(event, window));
    expect(exact.map((e) => e.tooLong)).toEqual([false, false, false]);
    vi.resetModules();
    const fresh = await import('../../../core/calendar/recurrence');
    expect(family.map((event) => fresh.expandWindow(event, window))).toEqual(exact);
    // What the organiser's rows drew is a part of the exact answer; with the walks now done, the same window draws in full.
    for (const [n, i] of cut.entries()) {
      const rows = drawn.rows.filter((r) => r.event === eventKey(organiser[i]!)).map((r) => r.date);
      expect(rows.length).toBeGreaterThan(0);
      expect(exact[n]!.occurrences.map((o) => o.start.date)).toEqual(expect.arrayContaining(rows));
    }
    const again = privateLayer(club, cut.map((i) => organiser[i]!), window, 'Europe/London', allowance);
    expect(again.tooLong).toEqual([]);
    expect(again.rows.filter((r) => r.summary === 'Last night')).toHaveLength(3);
  }, 120_000);
});

describe('changed dates that have an end of their own', () => {
  // As many entries as fit a calendar, each with as many changed dates as an entry may hold, each with its own end: the look-back for long dates may not convert them all.
  const packed = (end: (date: string, i: number) => string, rrule = 'FREQ=WEEKLY') => Array.from({ length: 142 }, () => {
    const n = ++ids, start = addDays('2025-01-06', n % 7), time = `${String(6 + Math.floor(n / 60) % 12).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`, step = rrule === 'FREQ=DAILY' ? 1 : 7;
    const overrides = Array.from({ length: 64 }, (_, i) => { const date = addDays(start, step * (i + 1)); return { recurrenceId: date, end: at(end(date, i), '21:00') }; });
    return privateCommunityEvent(PUB, (700_000 + n).toString(16).padStart(32, '0'), { v: 1, summary: `Club ${n}`, start: at(start, time), end: at(start, '20:00'), status: 'confirmed', rev: 1, rrule, overrides }, 5)!;
  });
  const MONTH = { from: '2026-11-30', to: '2027-01-04' };
  const drawn = (events: ReturnType<typeof packed>) => {
    privateLayer(follow, events, MONTH, 'Europe/London'); // the checks of each entry are kept from here on
    return conversions(() => privateLayer(follow, events, MONTH, 'Europe/London'));
  };

  it('outside the month cost nothing on a later draw', () => {
    const { value, count } = drawn(packed((date) => date));
    console.info(`privateLayer, 142 series of 64 changed dates, a month: ${count} conversions`);
    expect(value.rows).toHaveLength(142 * 5);
    expect(value.tooLong).toEqual([]);
    expect(count).toBeLessThanOrEqual(142 * PER_SERIES);
  });

  it.each(['FREQ=WEEKLY', 'FREQ=DAILY'])('that end years later (%s) cost no more than one look-back for the whole calendar, and each such series says so', (rrule) => {
    const { value, count } = drawn(packed((date, i) => (i === 0 ? '2037-01-01' : date), rrule));
    console.info(`privateLayer, the same with one mistyped end a series (${rrule}): ${count} conversions`);
    expect(value.tooLong).toHaveLength(142);
    expect(value.tooLong.every((series) => series.long)).toBe(true);
    // The month's own dates, and those looked back at once for all 142 series: a few conversions each.
    expect(count).toBeLessThanOrEqual((142 * (rrule === 'FREQ=DAILY' ? 35 : 5) + LOOK_BACK_TOTAL) * 7 + 142 * 8);
  });
});
