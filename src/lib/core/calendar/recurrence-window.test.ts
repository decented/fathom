import { describe, expect, it, vi } from 'vitest';
import { addDays, addYearsClamped, assertDate, daysBetween, daysInMonth, EXPAND_REACH, expandEvent, expandWindow, exportCalendar, exportCalendarFile, instantToWall, lapsedOverrides, RecurrenceTooLong, isWallTime, parseRRule, validateCalendarEvent, wallToInstant, weekday } from './index';
import type { CalendarEvent, CalendarRange, CalendarTime, EventFields, EventOverride, ExpansionOptions, Occurrence, RecurrenceRule, Weekday } from './index';

// Drawing a window of a series costs work in proportion to the window (recurrence.ts, "drawing a window of a series"), and gives what the old walk gave on ordinary
// series. The old walk (recurrence.ts at 90522997, which scanned a counted series from DTSTART in every window) is kept below, unchanged, as the reference.

const WEEKDAYS: readonly Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

// ---- the old walk, as it was ----
/** Civil day span for all-day events; elapsed milliseconds for timed ones. */
function eventDuration(event: EventFields): number {
  if (!isWallTime(event.start)) {
    const span = event.end ? daysBetween(event.start.date, event.end.date) : 0;
    if (span < 0) throw new RangeError('All-day end precedes start');
    return span;
  }
  const start = wallToInstant(event.start);
  if (start === null) throw new RangeError('Event starts in a nonexistent local time');
  if (!event.end) return 3_600_000;
  if (!isWallTime(event.end)) throw new RangeError('Timed end required');
  const end = wallToInstant(event.end);
  if (end === null || end <= start) throw new RangeError('Timed end must exist and follow start');
  return end - start;
}
function eventOnDate(event: CalendarEvent, date: string): EventFields & { end: CalendarTime } {
  const duration = eventDuration(event);
  const start = { ...event.start, date };
  let end: CalendarTime;
  // Preserve the authored endpoint, including its independent zone, on DTSTART.
  // Later occurrences keep elapsed duration and project their end in the start zone.
  if (date === event.start.date && event.end) end = event.end;
  else if (isWallTime(start)) {
    const instant = wallToInstant(start);
    if (instant === null) throw new RangeError('Occurrence starts in a nonexistent local time');
    end = instantToWall(instant + duration, start.tz);
  } else end = { date: addDays(date, duration) };
  return { summary: event.summary, ...(event.description !== undefined ? { description: event.description } : {}), ...(event.location !== undefined ? { location: event.location } : {}), ...(event.participants ? { participants: event.participants } : {}), ...(event.reminders ? { reminders: event.reminders } : {}), start, end, status: event.status ?? 'confirmed' };
}

function applyOverride(event: CalendarEvent, date: string, override?: EventOverride): EventFields & { end: CalendarTime } {
  const base = eventOnDate(event, date);
  if (!override) return base;
  const { recurrenceId: _id, ...patch } = override;
  const start = patch.start ?? base.start;
  let end = patch.end ?? base.end;
  if (patch.start && !patch.end) {
    if (isWallTime(start)) {
      const instant = wallToInstant(start);
      if (instant === null) throw new RangeError('Override starts in a nonexistent local time');
      end = instantToWall(instant + eventDuration(event), start.tz);
    } else end = { date: addDays(start.date, eventDuration(event)) };
  }
  return { ...base, ...patch, start, end, ...(event.status === 'cancelled' ? { status: 'cancelled' as const } : {}) };
}

interface Budget { remaining: number }
function spend(budget: Budget): void {
  if (--budget.remaining < 0) throw new RangeError('Recurrence candidate limit exceeded');
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function monthIndex(date: string): number { return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1; }

/** Jumps straight to the requested period for uncounted series. Counted series are scanned under a hard budget,
 * since skipped nonexistent wall times do not count. Exhaustion fails explicitly and never returns partial data. */
function* candidateDates(start: string, rule: RecurrenceRule, from: string, to: string, budget: Budget): Generator<string> {
  const anchorWeek = addDays(start, -weekday(start));
  let bucket = 0;
  if (rule.count === undefined && from > start) {
    const distance = rule.freq === 'DAILY' ? daysBetween(start, from)
      : rule.freq === 'WEEKLY' ? Math.floor(daysBetween(anchorWeek, from) / 7)
      : rule.freq === 'MONTHLY' ? monthIndex(from) - monthIndex(start)
      : Number(from.slice(0, 4)) - Number(start.slice(0, 4));
    bucket = Math.max(0, Math.floor(distance / rule.interval));
  }
  while (true) {
    spend(budget);
    let dates: string[] = [];
    let periodStart: string;
    if (rule.freq === 'DAILY') {
      const day = daysBetween(start, '9999-12-31');
      if (bucket * rule.interval > day) return;
      periodStart = addDays(start, bucket * rule.interval);
      dates = [periodStart];
    } else if (rule.freq === 'WEEKLY') {
      if (bucket * rule.interval * 7 > daysBetween(anchorWeek, '9999-12-31')) return;
      periodStart = addDays(anchorWeek, bucket * rule.interval * 7);
      dates = (rule.byday ?? [WEEKDAYS[weekday(start)]!]).map((day) => {
        const delta = WEEKDAYS.indexOf(day);
        return delta <= daysBetween(periodStart, '9999-12-31') ? addDays(periodStart, delta) : '';
      }).filter(Boolean);
    } else {
      const target = rule.freq === 'MONTHLY' ? monthIndex(start) + bucket * rule.interval : monthIndex(start) + bucket * rule.interval * 12;
      const year = Math.floor(target / 12);
      const month = target % 12 + 1;
      if (year > 9999) return;
      periodStart = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
      const day = Number(start.slice(8));
      if (day <= daysInMonth(year, month)) dates = [`${periodStart.slice(0, 8)}${String(day).padStart(2, '0')}`];
    }
    if (periodStart >= to || (rule.until && periodStart > rule.until)) return;
    for (const date of dates) {
      spend(budget);
      if (date >= start && date < to && (!rule.until || date <= rule.until)) yield date;
    }
    bucket++;
  }
}

function validStart(event: CalendarEvent, date: string): boolean {
  return !isWallTime(event.start) || wallToInstant({ ...event.start, date }) !== null;
}

function isOccurrenceDate(event: CalendarEvent, rule: RecurrenceRule, date: string, budget: Budget): boolean {
  if (date < event.start.date || (rule.until && date > rule.until)) return false;
  let count = 0;
  // A target on the maximum supported date has no representable exclusive successor.
  const to = date === '9999-12-31' ? '9999-12-32' : addDays(date, 1);
  for (const candidate of candidateDates(event.start.date, rule, date, to, budget)) {
    if (!validStart(event, candidate)) continue;
    count++;
    if (rule.count !== undefined && count > rule.count) return false;
    if (candidate === date) return true;
  }
  return false;
}

/** Which of `dates` are occurrences of a counted series: `isOccurrenceDate` for all of them in one scan. */
function countedOccurrences(event: CalendarEvent, rule: RecurrenceRule, dates: readonly string[], budget: Budget): Set<string> {
  const wanted = new Set(dates), found = new Set<string>();
  const last = dates.reduce((a, b) => (a > b ? a : b));
  if (last < event.start.date) return found;
  const to = last === '9999-12-31' ? '9999-12-32' : addDays(last, 1);
  let count = 0;
  for (const candidate of candidateDates(event.start.date, rule, event.start.date, to, budget)) {
    if (!validStart(event, candidate)) continue;
    count++;
    if (count > rule.count!) break;
    if (wanted.has(candidate)) found.add(candidate);
  }
  return found;
}

/** Endpoints select effective start dates in the event's stored zone. Moved-in overrides are included. */
function oldExpandEvent(event: CalendarEvent, range: CalendarRange, options: ExpansionOptions = {}): readonly Occurrence[] {
  assertDate(range.from);
  assertDate(range.to);
  if (range.from >= range.to || (Number(range.from.slice(0, 4)) <= 9997 && range.to > addYearsClamped(range.from, 2))) throw new RangeError('Expansion requires a nonempty range of at most two years');
  const maxOccurrences = options.maxOccurrences ?? 1_000;
  const maxCandidates = options.maxCandidates ?? 10_000;
  if (!Number.isSafeInteger(maxOccurrences) || maxOccurrences < 1 || maxOccurrences > 100_000 || !Number.isSafeInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 1_000_000) throw new RangeError('Invalid expansion limits');
  if ((event.overrides?.length ?? 0) > maxCandidates) throw new RangeError('Override limit exceeded');
  validateCalendarEvent(event);
  const rule = event.rrule === undefined ? undefined : parseRRule(event.rrule);
  const budget = { remaining: maxCandidates };
  const overrides = new Map((event.overrides ?? []).map((value) => [value.recurrenceId, value]));
  const results = new Map<string, Occurrence>();
  const add = (date: string, override?: EventOverride) => {
    const fields = applyOverride(event, date, override);
    if (fields.start.date < range.from || fields.start.date >= range.to || (fields.status === 'cancelled' && !options.includeCancelled)) return;
    const startInstant = isWallTime(fields.start) ? wallToInstant(fields.start) : null;
    const instants = startInstant === null ? {} : { startInstant, endInstant: startInstant + (override?.end ? eventDuration(fields) : eventDuration(event)) };
    results.set(date, { ...fields, ...instants, eventId: event.eventId, recurrenceId: date, status: fields.status ?? 'confirmed' });
    if (results.size > maxOccurrences) throw new RangeError('Occurrence limit exceeded');
  };
  if (!rule) {
    if (event.start.date >= range.from && event.start.date < range.to) add(event.start.date);
  } else {
    let count = 0;
    for (const date of candidateDates(event.start.date, rule, range.from, range.to, budget)) {
      if (!validStart(event, date)) continue;
      count++;
      if (rule.count !== undefined && count > rule.count) break;
      if (date >= range.from && !overrides.has(date)) add(date);
    }
    // A counted series never jumps, so its overrides are judged in one scan from DTSTART to the latest of them, not one scan each (09 §11).
    const counted = rule.count !== undefined && overrides.size > 0 ? countedOccurrences(event, rule, [...overrides.keys()], budget) : null;
    for (const override of overrides.values()) {
      if (!(counted ? counted.has(override.recurrenceId) : isOccurrenceDate(event, rule, override.recurrenceId, budget))) throw new RangeError('Override does not identify an occurrence');
      add(override.recurrenceId, override);
    }
  }
  return [...results.values()].sort((a, b) => compare(a.start.date, b.start.date) || compare(isWallTime(a.start) ? a.start.time : '', isWallTime(b.start) ? b.start.time : '') || compare(a.recurrenceId, b.recurrenceId));
}

// ---- the comparison ----

const RAISED: ExpansionOptions = { maxOccurrences: 100_000, maxCandidates: 1_000_000 };
type Outcome = { occurrences: readonly Occurrence[] } | { error: string };
const outcome = (run: () => readonly Occurrence[]): Outcome => { try { return { occurrences: run() }; } catch (error) { return { error: (error as Error).message }; } };
const shift = (date: string, days: number): string => addDays(date, days);
const wd = (date: string): Weekday => WEEKDAYS[weekday(date)]!;

const SHAPES: Record<string, (date: string) => { start: CalendarTime; end?: CalendarTime }> = {
  'all day': (date) => ({ start: { date } }),
  'two days': (date) => ({ start: { date }, end: { date: shift(date, 1) } }),
  '10:00 London': (date) => ({ start: { date, time: '10:00', tz: 'Europe/London' }, end: { date, time: '11:30', tz: 'Europe/London' } }),
  '01:30 London (gap and fold)': (date) => ({ start: { date, time: '01:30', tz: 'Europe/London' } }),
  '02:30 New York (gap)': (date) => ({ start: { date, time: '02:30', tz: 'America/New_York' }, end: { date, time: '04:00', tz: 'America/New_York' } }),
};
const STARTS = ['2024-01-31', '2024-02-29', '2026-03-29', '2026-10-25', '2027-03-14'];
const RULES = (start: string): string[] => [
  'FREQ=DAILY', 'FREQ=DAILY;INTERVAL=3', 'FREQ=WEEKLY', 'FREQ=WEEKLY;INTERVAL=2', `FREQ=WEEKLY;BYDAY=${[...new Set([wd(start), 'SA', 'TU'])].join(',')}`,
  `FREQ=WEEKLY;INTERVAL=3;BYDAY=${[...new Set([wd(start), 'MO'])].join(',')}`, 'FREQ=MONTHLY', 'FREQ=MONTHLY;INTERVAL=5', 'FREQ=YEARLY', 'FREQ=YEARLY;INTERVAL=3',
];
const ENDS = (start: string): string[] => ['', ';COUNT=1', ';COUNT=13', ';COUNT=60', `;UNTIL=${shift(start, 400).replaceAll('-', '')}`];
/** Far enough to hold a series' first few occurrences, or its whole count, cheaply. */
const horizon = (event: CalendarEvent): string => { const freq = parseRRule(event.rrule!).freq; return freq === 'DAILY' ? shift(event.start.date, 70) : freq === 'WEEKLY' ? shift(event.start.date, 200) : addYearsClamped(event.start.date, 2); };

let made = 0;
/** Overrides on real occurrences (from the old walk): the second cancelled, the third moved a day later at noon (or a day on), the fifth retitled and lengthened. */
function withOverrides(event: CalendarEvent): CalendarEvent {
  let dates: string[];
  try { dates = oldExpandEvent(event, { from: event.start.date, to: horizon(event) }, RAISED).map((o) => o.recurrenceId); } catch { return event; }
  const overrides: EventOverride[] = [];
  if (dates[1]) overrides.push({ recurrenceId: dates[1], status: 'cancelled' });
  if (dates[2]) overrides.push({ recurrenceId: dates[2], start: isWallTime(event.start) ? { ...event.start, date: shift(dates[2], 1), time: '12:00' } : { date: shift(dates[2], 1) } });
  if (dates[4]) overrides.push({ recurrenceId: dates[4], summary: 'Moved hall', ...(isWallTime(event.start) ? {} : { end: { date: shift(dates[4], 2) } }) });
  return overrides.length ? { ...event, overrides } : event;
}
/** Windows: the first weeks, a later stretch, a year on, before DTSTART, and around the old walk's last occurrence (where COUNT ends). */
function windows(event: CalendarEvent): CalendarRange[] {
  const start = event.start.date;
  const list = [{ from: shift(start, -3), to: shift(start, 20) }, { from: shift(start, 25), to: shift(start, 120) }, { from: shift(start, 365), to: shift(start, 420) }, { from: shift(start, -40), to: shift(start, -1) }];
  if (!/COUNT|UNTIL/.test(event.rrule!)) return list;
  try {
    const all = oldExpandEvent(event, { from: start, to: /UNTIL/.test(event.rrule!) ? addYearsClamped(start, 2) : horizon(event) }, { ...RAISED, includeCancelled: true });
    const last = all.at(-1)?.recurrenceId;
    if (last) list.push({ from: shift(last, -6), to: shift(last, 30) }, { from: last, to: shift(last, 1) }, { from: shift(last, 1), to: shift(last, 90) });
  } catch { /* an invalid event: the windows above say so */ }
  return list;
}

describe('a window of a series is what the old walk gave', () => {
  it('a few thousand windows of series of every shape: frequency, INTERVAL, BYDAY, COUNT, UNTIL, month ends, leap days, all day and timed, DST gaps and folds, overrides', () => {
    let shapes = 0, windowsChecked = 0, errors = 0;
    for (const start of STARTS) for (const [shapeName, shape] of Object.entries(SHAPES)) for (const rule of RULES(start)) for (const end of ENDS(start)) for (const overridden of [false, true]) {
      const plain: CalendarEvent = { eventId: `w${++made}`, summary: 'Swim', ...shape(start), rrule: `${rule}${end}` };
      const event = overridden ? withOverrides(plain) : plain;
      if (overridden && event === plain) continue;
      shapes++;
      windows(event).forEach((range, i) => {
        const options: ExpansionOptions = { ...RAISED, includeCancelled: i % 2 === 1 };
        const old = outcome(() => oldExpandEvent(event, range, options));
        const now = outcome(() => expandEvent(event, range, options));
        expect([shapeName, event.rrule, start, range, overridden, now]).toEqual([shapeName, event.rrule, start, range, overridden, old]);
        if ('error' in old) errors++;
        else expect(expandWindow(event, range, options)).toEqual({ occurrences: old.occurrences, tooLong: false });
        windowsChecked++;
      });
    }
    console.info(`compared ${shapes} series shapes over ${windowsChecked} windows (${errors} refused alike)`);
    expect(shapes).toBeGreaterThan(500);
    expect(windowsChecked - errors).toBeGreaterThan(2000);
  }, 120_000);

  it('a long timed counted series across DST gaps: every window around its end, where the index and the gaps disagree', () => {
    // 400 days at 01:30 London from 2025: the spring 2025 gap skips a day, so the last occurrence lies one day past the 400th candidate.
    const event: CalendarEvent = { eventId: 'long-gaps', summary: 'Night shift', start: { date: '2025-01-01', time: '01:30', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=400' };
    const last = oldExpandEvent(event, { from: '2026-01-01', to: '2027-01-01' }, RAISED).at(-1)!.recurrenceId;
    expect(last).toBe(addDays('2025-01-01', 399 + 1));
    for (let d = -20; d <= 20; d += 3) {
      const range = { from: addDays(last, d), to: addDays(last, d + 7) };
      expect(expandEvent(event, range)).toEqual(oldExpandEvent(event, range, RAISED));
    }
    const moved: CalendarEvent = { ...event, overrides: [{ recurrenceId: last, start: { date: addDays(last, 3), time: '09:00', tz: 'Europe/London' } }, { recurrenceId: addDays(last, -2), status: 'cancelled' }] };
    const range = { from: addDays(last, -5), to: addDays(last, 10) };
    expect(expandEvent(moved, range)).toEqual(oldExpandEvent(moved, range, RAISED));
    expect(() => expandEvent({ ...event, overrides: [{ recurrenceId: addDays(last, 1), summary: 'x' }] }, range)).toThrow(/does not identify/);
  });
});

describe('a series too long to tell in full', () => {
  // 20,000 days at 10:00 London from 2000: past the walk's reach (`EXPAND_REACH`, and the old walk's), so the days just after its 20,000th candidate (the gap band)
  // cannot be told.
  const event: CalendarEvent = { eventId: 'too-long', summary: 'Swim', start: { date: '2000-01-01', time: '10:00', tz: 'Europe/London' }, rrule: 'FREQ=DAILY;COUNT=20000' };
  const end = addDays('2000-01-01', 19999);

  it('a window within the count, or well past it, costs nothing more and is exact', () => {
    expect(expandEvent(event, { from: addDays(end, -10), to: addDays(end, -3) }).map((o) => o.recurrenceId)).toEqual(Array.from({ length: 7 }, (_, i) => addDays(end, -10 + i)));
    expect(expandWindow(event, { from: addDays(end, 400), to: addDays(end, 407) })).toEqual({ occurrences: [], tooLong: false });
  });

  it('a window over the band: expandEvent refuses, expandWindow draws what it can tell and says so', () => {
    const range = { from: addDays(end, -3), to: addDays(end, 4) };
    expect(() => expandEvent(event, range)).toThrow(RecurrenceTooLong);
    expect(() => oldExpandEvent(event, range)).toThrow(/candidate limit/);
    const drawn = expandWindow(event, range);
    expect(drawn.tooLong).toBe(true);
    expect(drawn.occurrences.map((o) => o.recurrenceId)).toEqual([addDays(end, -3), addDays(end, -2), addDays(end, -1), end]);
  });

  it('an all-day series of any length is exact by index', () => {
    const allDay: CalendarEvent = { ...event, start: { date: '2000-01-01' }, rrule: 'FREQ=DAILY;COUNT=20000' };
    expect(expandWindow(allDay, { from: addDays(end, -3), to: addDays(end, 4) })).toEqual({ occurrences: expandEvent(allDay, { from: addDays(end, -3), to: addDays(end, 4) }), tooLong: false });
    expect(expandEvent(allDay, { from: addDays(end, -3), to: addDays(end, 4) }).map((o) => o.recurrenceId)).toEqual([addDays(end, -3), addDays(end, -2), addDays(end, -1), end]);
    const monthly: CalendarEvent = { ...allDay, start: { date: '0001-01-31' }, rrule: 'FREQ=MONTHLY;COUNT=60000' };
    expect(expandEvent(monthly, { from: '2026-01-01', to: '2027-01-01' }).map((o) => o.recurrenceId)).toEqual(['2026-01-31', '2026-03-31', '2026-05-31', '2026-07-31', '2026-08-31', '2026-10-31', '2026-12-31']);
    expect(expandEvent({ ...monthly, rrule: 'FREQ=MONTHLY;COUNT=14000' }, { from: '2026-01-01', to: '2027-01-01' })).toEqual([]);
  });

  it('the cost of a window does not grow with the series\' age: the zone conversions are bounded and the same from year 1 as from 2000', () => {
    validateCalendarEvent(event);
    // Conversions of the runtime's formatter (all that a window's time is spent on), counted, so no run, load or machine changes the result. Each series has its own
    // time of day, so nothing is shared between them.
    const week = { from: '2026-12-07', to: '2026-12-14' };
    const from = (date: string, i: number) => ({ ...event, eventId: `age-${date}-${i}`, start: { date, time: `${String(11 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`, tz: 'Europe/London' }, rrule: `FREQ=DAILY;COUNT=${1_000_000 + i}` });
    const converted = (date: string, offset: number) => {
      const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
      try {
        for (let i = 0; i < 20; i++) expect(expandEvent(from(date, offset + i), week)).toHaveLength(7);
        return spy.mock.calls.length;
      } finally { spy.mockRestore(); }
    };
    converted('2000-01-01', 100); // loads the zone
    const old = converted('0001-01-01', 0), young = converted('2000-01-01', 20);
    console.info(`expandEvent, 20 counted series, a week: ${old} conversions from year 1, ${young} from 2000`);
    // Seven occurrences of a series cost some tens of conversions; the old walk from year 1 was some hundreds of thousands.
    expect(old).toBeLessThanOrEqual(20 * 64);
    expect(young).toBeLessThanOrEqual(20 * 64);
    expect(Math.abs(old - young)).toBeLessThanOrEqual(20 * 8);
  });
});

describe('the index far from DTSTART: all-day series over centuries, the old walk from DTSTART as the reference', () => {
  // A date alone costs the old walk no zone conversion, so it can walk from DTSTART; these reach the months that lack a day, February 29 across 1800, 1900 and 2000,
  // and whole 400-year leap cycles, where the index is worked out by month class and leap cycle.
  const cases: [string, string][] = [];
  for (const start of ['1795-01-29', '1796-02-29', '1801-03-30', '1850-01-31', '1899-08-31']) {
    for (const rule of ['FREQ=MONTHLY', 'FREQ=MONTHLY;INTERVAL=5', 'FREQ=MONTHLY;INTERVAL=7', 'FREQ=MONTHLY;INTERVAL=12', 'FREQ=YEARLY', 'FREQ=YEARLY;INTERVAL=3', 'FREQ=YEARLY;INTERVAL=4']) cases.push([start, rule]);
    cases.push([start, `FREQ=WEEKLY;INTERVAL=3;BYDAY=${[...new Set([wd(start), 'FR'])].join(',')}`]);
  }
  it.each(cases)('from %s, %s: the same occurrences around 2026, and around the count\'s end', (start, rule) => {
    const open: CalendarEvent = { eventId: `c${++made}`, summary: 'Rent', start: { date: start }, rrule: rule };
    const around2026 = { from: '2025-06-01', to: '2027-05-01' };
    expect(expandEvent(open, around2026, RAISED)).toEqual(oldExpandEvent(open, around2026, RAISED));
    // A count that ends in 2026 by the old walk: the occurrences from DTSTART to the end of 2025, plus three.
    let before = 0;
    for (let from = start; from < '2026-01-01';) { const to = [addYearsClamped(from, 2), '2026-01-01'].sort()[0]!; before += oldExpandEvent(open, { from, to }, RAISED).length; from = to; }
    const counted: CalendarEvent = { ...open, eventId: `c${++made}`, rrule: `${rule};COUNT=${before + 3}` };
    for (const range of [around2026, { from: '2025-01-01', to: '2026-06-01' }, { from: '2026-03-01', to: '2027-01-01' }]) {
      expect(expandEvent(counted, range, RAISED)).toEqual(oldExpandEvent(counted, range, RAISED));
    }
  });
});

// ---- the review of the rows change (review-cal-rows.md): each of its inputs, with the old walk at its own default limits as the reference ----

const london = (date: string, time: string) => ({ date, time, tz: 'Europe/London' });
/** The old walk's answer at its default limits: the new one gives the same, `expandWindow` too, and neither refuses. */
function sameAsOld(event: CalendarEvent, range: CalendarRange, options: ExpansionOptions = {}): readonly Occurrence[] {
  const old = oldExpandEvent(event, range, options);
  expect(expandEvent(event, range, options)).toEqual(old);
  expect(expandWindow(event, range, options)).toEqual({ occurrences: old, tooLong: false });
  return old;
}
/** The zone conversions a body makes (calls of the runtime's formatToParts, which is all the time goes on), counted without keeping each call. */
function conversionsOf(body: () => void): number {
  const proto = Intl.DateTimeFormat.prototype, original = proto.formatToParts;
  let n = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) { n++; return original.call(this, date); };
  try { body(); return n; } finally { proto.formatToParts = original; }
}

describe('Blocker 1: the last occurrences of an ordinary long timed series', () => {
  it('weekly 10:00 London from 2026-01-04, COUNT=520, around its end', () => {
    const event: CalendarEvent = { eventId: 'b1-weekly', summary: 'Swimming', start: london('2026-01-04', '10:00'), rrule: 'FREQ=WEEKLY;COUNT=520' };
    expect(sameAsOld(event, { from: '2035-11-26', to: '2036-01-05' }).map((o) => o.recurrenceId)).toEqual(['2035-12-02', '2035-12-09', '2035-12-16']);
  });

  it.each([480, 500, 505, 510, 520, 600, 2000, 4000])('daily 10:00 London from 2026-01-01, COUNT=%i: the last four days', (count) => {
    const event: CalendarEvent = { eventId: `b1-daily-${count}`, summary: 'Swimming', start: london('2026-01-01', '10:00'), rrule: `FREQ=DAILY;COUNT=${count}` };
    const last = addDays('2026-01-01', count - 1);
    expect(sameAsOld(event, { from: addDays(last, -3), to: addDays(last, 5) }).map((o) => o.recurrenceId)).toEqual([-3, -2, -1, 0].map((d) => addDays(last, d)));
  });

  it('export: daily COUNT=600 with an override moved two days past its end exports whole', () => {
    const last = addDays('2026-01-01', 599);
    const event: CalendarEvent = { eventId: 'b1-export', summary: 'Swimming', start: london('2026-01-01', '10:00'), rrule: 'FREQ=DAILY;COUNT=600', overrides: [{ recurrenceId: '2026-01-05', start: london(addDays(last, 2), '10:00') }] };
    expect(sameAsOld(event, { from: addDays(last, 2), to: addDays(last, 3) }, { includeCancelled: true }).map((o) => o.recurrenceId)).toEqual(['2026-01-05']);
    const ics = exportCalendar({ events: [event], deadlines: [] }, { dtstamp: '20261210T120000Z' });
    expect(ics).toContain('RECURRENCE-ID');
    expect(exportCalendarFile({ events: [event], deadlines: [] }, { dtstamp: '20261210T120000Z' })).toEqual({ ics, skipped: [] });
  });
});

describe('Blocker 2: an override near the end of a series that met DST gaps', () => {
  it('daily 01:30 London from 2025, COUNT=1000, its last occurrence retitled: every window as before', () => {
    const plain: CalendarEvent = { eventId: 'b2-daily', summary: 'Night shift', start: london('2025-01-01', '01:30'), rrule: 'FREQ=DAILY;COUNT=1000' };
    const last = oldExpandEvent(plain, { from: '2027-06-01', to: '2028-01-01' }).at(-1)!.recurrenceId;
    expect(last).toBe(addDays('2025-01-01', 999 + 3)); // the spring gaps of 2025, 2026 and 2027 each skip a day
    const event: CalendarEvent = { ...plain, overrides: [{ recurrenceId: last, summary: 'Last night' }] };
    for (const range of [{ from: '2025-01-01', to: '2025-02-01' }, { from: '2026-05-01', to: '2026-06-01' }, { from: addDays(last, -10), to: addDays(last, 10) }]) sameAsOld(event, range);
    expect(sameAsOld(event, { from: last, to: addDays(last, 1) }).map((o) => o.summary)).toEqual(['Last night']);
  });

  it('weekly Sunday 01:30 London from 2026-01-04, COUNT=600, its last occurrence (2037-09-20) cancelled: December 2026 as before', () => {
    const plain: CalendarEvent = { eventId: 'b2-weekly', summary: 'Early swim', start: london('2026-01-04', '01:30'), rrule: 'FREQ=WEEKLY;COUNT=600' };
    expect(oldExpandEvent(plain, { from: '2037-01-01', to: '2038-01-01' }).at(-1)!.recurrenceId).toBe('2037-09-20');
    const event: CalendarEvent = { ...plain, overrides: [{ recurrenceId: '2037-09-20', status: 'cancelled' }] };
    expect(sameAsOld(event, { from: '2026-12-01', to: '2027-01-01' })).toHaveLength(4);
    sameAsOld(event, { from: '2037-08-01', to: '2037-11-01' });
    sameAsOld(event, { from: '2037-08-01', to: '2037-11-01' }, { includeCancelled: true });
  });
});

describe('the old walk\'s reach: every window it could draw at its default limits is drawn the same', () => {
  // The old walk spent a work unit on each period and each date, 10,000 in all: about 5,000 candidates of a daily series, 8,750 of one on all seven days, 3,684 of a
  // monthly one on the 31st (seven months a year have one). Counts either side of where it ran out: where it drew, the new code draws the same.
  const cases: [string, CalendarEvent, number[], (count: number) => string][] = [
    ['daily 10:00', { eventId: 'r-daily', summary: 'Swim', start: london('2000-01-01', '10:00'), rrule: 'FREQ=DAILY' }, [4996, 4997, 4998, 4999, 5000, 5001], (n) => addDays('2000-01-01', n)],
    ['daily 01:30 (a gap a year)', { eventId: 'r-gaps', summary: 'Swim', start: london('2000-01-01', '01:30'), rrule: 'FREQ=DAILY' }, [4982, 4983, 4984, 4985, 4986, 4999], (n) => addDays('2000-01-01', n)],
    ['weekly on all seven days', { eventId: 'r-seven', summary: 'Swim', start: london('2000-01-03', '10:00'), rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU' }, [8743, 8744, 8745, 8746, 8747, 8748, 8749, 8750], (n) => addDays('2000-01-03', n)],
    ['weekly', { eventId: 'r-weekly', summary: 'Swim', start: london('1950-01-01', '10:00'), rrule: 'FREQ=WEEKLY' }, [4997, 4998, 4999, 5000], (n) => addDays('1950-01-01', 7 * n)],
    ['monthly on the 31st', { eventId: 'r-31st', summary: 'Rent', start: london('1900-01-31', '10:00'), rrule: 'FREQ=MONTHLY' }, [3680, 3681, 3682, 3683, 3684, 3685, 3686], (n) => `${1900 + Math.floor((n - 1) / 7)}-${String([1, 3, 5, 7, 8, 10, 12][(n - 1) % 7]).padStart(2, '0')}-31`],
  ];
  it.each(cases)('%s', (_name, open, counts, near) => {
    let drawn = 0, refused = 0;
    for (const count of counts) {
      const event: CalendarEvent = { ...open, eventId: `${open.eventId}-${count}`, rrule: `${open.rrule};COUNT=${count}` };
      const range = { from: addDays(near(count), -40), to: addDays(near(count), 40) };
      const old = outcome(() => oldExpandEvent(event, range));
      if ('error' in old) { refused++; continue; }
      drawn++;
      expect(old.occurrences.length).toBeGreaterThan(0);
      sameAsOld(event, range);
    }
    // The counts straddle the old walk's reach: it drew some and ran out on others.
    expect([drawn > 0, refused > 0]).toEqual([true, true]);
  });
});

describe('a series past the reach', () => {
  const plain: CalendarEvent = { eventId: 'far', summary: 'Shift', start: london('2000-01-01', '10:00'), rrule: 'FREQ=DAILY;COUNT=20000' };
  // Index COUNT + 1, in the band (gaps could still make it an occurrence): its place cannot be told within the reach.
  const beyond = addDays('2000-01-01', 20001);
  const week = { from: '2026-12-07', to: '2026-12-14' };

  it('an override there makes only the windows it could show in too long (the old walk refused every window)', () => {
    const event: CalendarEvent = { ...plain, overrides: [{ recurrenceId: beyond, summary: 'Changed' }] };
    expect(() => oldExpandEvent(event, week)).toThrow(/candidate limit/);
    expect(expandEvent(event, week)).toEqual(expandEvent(plain, week));
    expect(expandEvent(event, week)).toHaveLength(7);
    expect(() => expandEvent(event, { from: beyond, to: addDays(beyond, 1) })).toThrow(RecurrenceTooLong);
    expect(expandWindow(event, { from: beyond, to: addDays(beyond, 1) })).toEqual({ occurrences: [], tooLong: true });
    // Moved into 2026, that week cannot say whether it shows: it draws the rest and says so.
    const moved: CalendarEvent = { ...plain, overrides: [{ recurrenceId: beyond, start: london('2026-12-09', '12:00') }] };
    expect(expandWindow(moved, week)).toEqual({ occurrences: expandEvent(plain, week), tooLong: true });
    // An override that names no occurrence still makes every window refuse.
    expect(() => expandEvent({ ...plain, overrides: [{ recurrenceId: '1999-12-31', summary: 'x' }] }, week)).toThrow(/does not identify/);
  });

  it('export leaves out only that series, master and overrides, and names it', () => {
    const event: CalendarEvent = { ...plain, overrides: [{ recurrenceId: beyond, summary: 'Changed' }] };
    const other: CalendarEvent = { eventId: 'other', summary: 'Football', start: london('2026-12-08', '17:00'), rrule: 'FREQ=WEEKLY;COUNT=10' };
    const stamp = { dtstamp: '20261210T120000Z' };
    expect(() => exportCalendar({ events: [event, other], deadlines: [] }, stamp)).toThrow(RecurrenceTooLong);
    const file = exportCalendarFile({ events: [event, other], deadlines: [] }, stamp);
    expect(file.skipped).toEqual([{ eventId: 'far', summary: 'Shift' }]);
    expect(file.ics).toBe(exportCalendar({ events: [other], deadlines: [] }, stamp));
  });
});

describe('Major: what is worked out is kept for a family\'s whole working set', () => {
  it('1,100 timed counted series, each shown in its band: the second draw costs a small part of the first (conversions counted)', () => {
    const week = { from: '2026-12-07', to: '2026-12-14' };
    const pad = (n: number) => String(n).padStart(2, '0');
    // Each its own time of day (05:00 onwards, a minute apart), so no series shares a zone conversion with another.
    const series = Array.from({ length: 1100 }, (_, i): CalendarEvent => {
      const minute = 5 * 60 + i, count = 480, start = addDays(week.from, -count + 1 + (i % 7));
      return { eventId: `band-${i}`, summary: `Club ${i}`, start: london(start, `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`), rrule: `FREQ=DAILY;COUNT=${count}`, overrides: [{ recurrenceId: addDays(start, 3), status: 'cancelled' }] };
    });
    expandEvent({ eventId: 'zone', summary: 'Load', start: london('2026-12-07', '04:59') }, week); // loads the zone
    const pass = () => conversionsOf(() => { for (const event of series) expect(expandWindow(event, week).tooLong).toBe(false); });
    const first = pass(), second = pass();
    console.info(`1,100 series in their band, a week: ${first} conversions on the first draw, ${second} on the second`);
    expect(second).toBeLessThan(first / 5);
    expect(second).toBeLessThanOrEqual(1100 * 64);
  }, 60_000);
});

// ---- the re-check of the rows fix (review-cal-rows.md, "Re-check of b0e2b49a/0c84271a") ----

/** A series on all seven days at 10:00 London from 2026-01-05, COUNT=5000, its first `n` days cancelled: the re-check's dense input. */
const dense = (id: string, n: number): CalendarEvent => ({
  eventId: id, summary: 'Swim', start: london('2026-01-05', '10:00'), rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;COUNT=5000',
  overrides: Array.from({ length: n }, (_, i): EventOverride => ({ recurrenceId: addDays('2026-01-05', i), status: 'cancelled' })),
});

describe('Re-check: checking the overrides never spends the caller\'s limits', () => {
  it('1,150 cancelled overrides: every window, cold, is the old walk\'s, and export succeeds', () => {
    const event = dense('dense-1150', 1150);
    // The first call on this content is the cold one-week window, which threw before.
    expect(sameAsOld(event, { from: '2026-02-02', to: '2026-02-09' })).toEqual([]);
    expect(sameAsOld(event, { from: '2029-06-01', to: '2029-07-01' })).toHaveLength(30);
    expect(sameAsOld(event, { from: '2026-01-05', to: '2028-01-01' })).toEqual([]);
    sameAsOld(event, { from: '2029-03-01', to: '2029-04-01' }, { includeCancelled: true });
    const other: CalendarEvent = { eventId: 'dense-other', summary: 'Football', start: london('2026-12-08', '17:00') };
    const stamp = { dtstamp: '20261210T120000Z' };
    const file = exportCalendarFile({ events: [event, other], deadlines: [] }, stamp);
    expect(file.skipped).toEqual([]);
    expect(file.ics.match(/RECURRENCE-ID/g)).toHaveLength(1150);
    expect(exportCalendar({ events: [event, other], deadlines: [] }, stamp)).toBe(file.ics);
  }, 60_000);
});

type RecurrenceModule = typeof import('./recurrence');
/** A fresh copy of the engine, as after a restart: nothing kept. `cut` cuts its caches down to a few entries. */
async function freshEngine(cut = false): Promise<RecurrenceModule> {
  vi.resetModules();
  const engine = await import('./recurrence');
  if (cut) Object.assign(engine.CACHE_LIMITS, { facts: 3, walks: 2 });
  return engine;
}
type Query = { range: CalendarRange; options: ExpansionOptions };
const answer = (engine: RecurrenceModule, event: CalendarEvent, { range, options }: Query): unknown => {
  try { return { drawn: engine.expandWindow(event, range, options) }; } catch (error) { return { error: (error as Error).message }; }
};

describe('Re-check: a window\'s answer depends on the event and the window only, never on what was asked before', () => {
  const event = dense('dense-order', 1050);
  const queries: Query[] = [
    { range: { from: '2026-01-05', to: '2028-01-01' }, options: {} },
    { range: { from: '2026-02-02', to: '2026-02-09' }, options: {} },
    { range: { from: '2029-06-01', to: '2029-07-01' }, options: {} },
    { range: { from: '2026-03-10', to: '2026-03-11' }, options: { includeCancelled: true } },
    // Past COUNT (where the walk is asked), and around the end.
    { range: { from: addDays('2026-01-05', 4990), to: addDays('2026-01-05', 5010) }, options: {} },
    // Small caller limits first: they may refuse, but must leave nothing behind.
    { range: { from: '2026-01-05', to: '2028-01-01' }, options: { maxCandidates: 5 } },
    { range: { from: '2026-02-02', to: '2026-02-09' }, options: { maxCandidates: 1 } },
    { range: { from: '2026-02-02', to: '2026-02-09' }, options: { maxCandidates: 1100 } },
  ];
  /** Other series, asked between the queries when the caches are cut, so the dense series' facts and walk are dropped and worked out again. */
  const others = [0, 1, 2].map((i): CalendarEvent => ({ eventId: `evict-${i}`, summary: 'Other', start: london('2030-01-01', `0${i + 6}:00`), rrule: 'FREQ=DAILY;COUNT=40', overrides: [{ recurrenceId: '2030-01-02', status: 'cancelled' }] }));
  const orders: [string, number[]][] = [
    ['in order', queries.map((_, i) => i)],
    ['reversed', queries.map((_, i) => queries.length - 1 - i)],
    ['small limits first', [6, 5, 7, 0, 1, 2, 3, 4]],
    ['shuffled', [3, 7, 4, 1, 6, 0, 2, 5]],
  ];

  it('every query asked cold (a fresh engine each) matches the old walk where the old walk finished', async () => {
    for (const query of queries) {
      const cold = answer(await freshEngine(), event, query);
      const old = outcome(() => oldExpandEvent(event, query.range, query.options));
      if ('occurrences' in old) expect(cold).toEqual({ drawn: { occurrences: old.occurrences, tooLong: false } });
    }
  }, 120_000);

  it.each(orders)('%s, warm and with caches cut to 2-3 entries: each answer is the cold one', async (_name, order) => {
    const cold: unknown[] = [];
    for (const query of queries) cold.push(answer(await freshEngine(), event, query));
    for (const cut of [false, true]) {
      const engine = await freshEngine(cut);
      // Twice over in the same engine: the second round is warm.
      for (let round = 0; round < 2; round++) for (const i of order) {
        if (cut) for (const other of others) engine.expandWindow(other, { from: '2030-01-01', to: '2030-03-01' });
        expect([cut, round, i, answer(engine, event, queries[i]!)]).toEqual([cut, round, i, cold[i]]);
      }
    }
  }, 120_000);
});

describe('Re-check Minor: the facts kept for an event tell a field set to undefined from one left out', () => {
  // `{ summary: undefined }` replaces the summary with nothing (invalid); leaving `summary` out keeps the series' own (valid).
  const base = (id: string): CalendarEvent => ({ eventId: id, summary: 'Swim', start: london('2026-01-05', '10:00'), rrule: 'FREQ=DAILY;COUNT=10' });
  const valid = (id: string): CalendarEvent => ({ ...base(id), overrides: [{ recurrenceId: '2026-01-07' }] });
  const invalid = (id: string): CalendarEvent => ({ ...base(id), overrides: [{ recurrenceId: '2026-01-07', summary: undefined }] });

  it('invalid first, then valid', () => {
    expect(() => validateCalendarEvent(invalid('undef-a'))).toThrow(/needs a summary/);
    expect(() => validateCalendarEvent(valid('undef-a'))).not.toThrow();
    expect(expandEvent(valid('undef-a'), { from: '2026-01-07', to: '2026-01-08' }).map((o) => o.summary)).toEqual(['Swim']);
  });

  it('valid first, then invalid', () => {
    expect(() => validateCalendarEvent(valid('undef-b'))).not.toThrow();
    expect(() => validateCalendarEvent(invalid('undef-b'))).toThrow(/needs a summary/);
    expect(() => expandEvent(invalid('undef-b'), { from: '2026-01-07', to: '2026-01-08' })).toThrow(/needs a summary/);
  });

  it('a top-level field set to undefined is the same event as one left out (the checks read both alike)', () => {
    const plain = base('undef-c');
    expect(expandEvent({ ...plain, description: undefined }, { from: '2026-01-05', to: '2026-01-07' })).toEqual(expandEvent(plain, { from: '2026-01-05', to: '2026-01-07' }));
  });
});

describe('which overrides no longer fit their series', () => {
  const series = (over: Partial<CalendarEvent>): CalendarEvent => ({ eventId: 'lapsed', summary: 'Swimming', start: { date: '2027-01-05', time: '01:30', tz: 'Europe/London' }, rrule: 'FREQ=WEEKLY', ...over });

  it('names each one, wherever it stands, without throwing; the event itself stays strict', () => {
    const event = series({ overrides: [{ recurrenceId: '2027-02-09', status: 'cancelled' }, { recurrenceId: '2027-02-10' }, { recurrenceId: '2027-01-04' }, { recurrenceId: '2027-02-16', start: { date: '2027-02-16' } }, { recurrenceId: '2027-02-23', summary: 'Gala' }] });
    expect([...lapsedOverrides(event)]).toEqual(['2027-02-10', '2027-01-04', '2027-02-16']);
    expect(() => expandEvent(event, { from: '2027-02-01', to: '2027-03-01' })).toThrow();
    expect(lapsedOverrides(series({})).size).toBe(0);
    // An event that is itself invalid is not made valid by leaving its overrides out: it is reported as it is.
    expect(lapsedOverrides(series({ start: { date: '2027-01-05', time: '01:30', tz: 'Mars/Base' }, overrides: [{ recurrenceId: '2027-01-06' }] })).size).toBe(0);
    // A date whose new time falls in the clock change is not an occurrence.
    expect([...lapsedOverrides(series({ start: { date: '2027-03-21', time: '01:30', tz: 'Europe/London' }, overrides: [{ recurrenceId: '2027-03-28' }] }))]).toEqual(['2027-03-28']);
  });

  it('spends the allowance it is given on a counted series, never calls an untold date lapsed, and tells it when it can', () => {
    // Daily at 01:30 from 2001: the dates just past COUNT need the walk.
    const start = { date: '2001-01-01', time: '01:30', tz: 'Europe/London' } as const, past = addDays('2001-01-01', 3_020);
    const event = series({ start, rrule: 'FREQ=DAILY;COUNT=3000', overrides: [{ recurrenceId: past, status: 'cancelled' }] });
    const spent = { remaining: 0 };
    expect(lapsedOverrides(event, { walkAllowance: spent }).size).toBe(0);
    expect(spent.remaining).toBe(0);
    const allowance = { remaining: 50_000 };
    expect([...lapsedOverrides(event, { walkAllowance: allowance })]).toEqual([past]);
    expect(allowance.remaining).toBeLessThan(50_000);
    const left = allowance.remaining;
    lapsedOverrides(event, { walkAllowance: allowance });
    expect(allowance.remaining).toBe(left);
  });

  it('looks each one up in its own period: 1,000 on a series that began in 1900 cost a few conversions each, and nothing the second time', () => {
    const start = { date: '1900-01-01', time: '10:00', tz: 'Europe/London' } as const;
    const overrides = Array.from({ length: 1_000 }, (_, i) => ({ recurrenceId: addDays('1900-01-02', 2 * (23_000 + i)), status: 'cancelled' as const }));
    const event = series({ start, rrule: 'FREQ=DAILY;INTERVAL=2', overrides });
    const convert = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    try {
      expect(lapsedOverrides(event).size).toBe(1_000);
      expect(convert.mock.calls.length).toBeLessThan(20_000);
      convert.mockClear();
      lapsedOverrides(event);
      expect(convert.mock.calls.length).toBe(0);
    } finally { convert.mockRestore(); }
  });
});
