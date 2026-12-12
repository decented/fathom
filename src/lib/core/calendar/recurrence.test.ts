import { describe, expect, it } from 'vitest';
import { expandEvent, formatRRule, parseRRule, splitSeries, validateCalendarEvent, wallToInstant } from './index';
import type { CalendarEvent, WallTime } from './index';

const event: CalendarEvent = { eventId: 'a', summary: 'Family time', start: { date: '2026-01-01' } };
const addDaysIso = (date: string, days: number): string => new Date(Date.parse(date + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
const dates = (value: CalendarEvent, from = '2026-01-01', to = '2027-01-01') => expandEvent(value, { from, to }).map((occurrence) => occurrence.recurrenceId);

describe('strict v1 recurrence subset', () => {
  it('parses, validates, and canonically formats supported rules', () => {
    expect(parseRRule('COUNT=7;BYDAY=FR,MO;FREQ=WEEKLY;INTERVAL=2')).toEqual({ freq: 'WEEKLY', interval: 2, byday: ['MO', 'FR'], count: 7 });
    expect(formatRRule(parseRRule('FREQ=DAILY;UNTIL=2026-01-06'))).toBe('FREQ=DAILY;INTERVAL=1;UNTIL=20260106');
  });
  it.each(['', 'FREQ=HOURLY', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;COUNT=-1', 'FREQ=DAILY;COUNT=1.5', 'FREQ=DAILY;COUNT=2147483648', 'FREQ=DAILY;COUNT=2;UNTIL=20260103', 'FREQ=DAILY;FREQ=WEEKLY', 'FREQ=MONTHLY;BYDAY=MO', 'FREQ=WEEKLY;BYDAY=1MO', 'FREQ=WEEKLY;BYDAY=MO,MO', 'FREQ=DAILY;BYHOUR=9', 'FREQ=DAILY;UNTIL=20260230', 'FREQ=DAILY;UNTIL=20260101T120000Z', 'freq=DAILY'])('refuses unsupported/malformed rule %s', (rule) => {
    expect(() => parseRRule(rule)).toThrow(RangeError);
  });

  it('expands daily INTERVAL with inclusive UNTIL and COUNT', () => {
    expect(dates({ ...event, rrule: 'FREQ=DAILY;INTERVAL=2;UNTIL=20260107' })).toEqual(['2026-01-01', '2026-01-03', '2026-01-05', '2026-01-07']);
    expect(dates({ ...event, rrule: 'FREQ=DAILY;INTERVAL=2;COUNT=3' }, '2026-01-04')).toEqual(['2026-01-05']);
  });

  it('uses Monday week buckets and counts individual BYDAY occurrences', () => {
    const value = { ...event, start: { date: '2026-01-02' }, rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;COUNT=5' };
    expect(dates(value)).toEqual(['2026-01-02', '2026-01-12', '2026-01-16', '2026-01-26', '2026-01-30']);
    expect(() => validateCalendarEvent({ ...value, rrule: 'FREQ=WEEKLY;BYDAY=MO' })).toThrow(/DTSTART/);
  });

  it('skips invalid monthly dates without consuming COUNT', () => {
    expect(dates({ ...event, start: { date: '2026-01-31' }, rrule: 'FREQ=MONTHLY;COUNT=5' })).toEqual(['2026-01-31', '2026-03-31', '2026-05-31', '2026-07-31', '2026-08-31']);
    expect(dates({ ...event, start: { date: '2026-01-31' }, rrule: 'FREQ=MONTHLY;INTERVAL=2;UNTIL=20260831' })).toEqual(['2026-01-31', '2026-03-31', '2026-05-31', '2026-07-31']);
  });

  it('skips nonleap yearly dates, including century years', () => {
    const leap = { ...event, start: { date: '2096-02-29' }, rrule: 'FREQ=YEARLY;COUNT=2' };
    expect(dates(leap, '2103-01-01', '2105-01-01')).toEqual(['2104-02-29']);
    expect(dates({ ...event, start: { date: '2024-02-29' }, rrule: 'FREQ=YEARLY;INTERVAL=4;COUNT=2' }, '2028-01-01', '2029-01-01')).toEqual(['2028-02-29']);
  });

  it.each([
    ['Europe/London', '2026-03-28', '01:30', '2026-03-29', '2026-03-30'],
    ['America/New_York', '2026-03-07', '02:30', '2026-03-08', '2026-03-09'],
  ])('skips nonexistent recurring wall starts in %s without consuming COUNT', (tz, start, time, skipped, next) => {
    const result = expandEvent({ ...event, start: { date: start, time, tz }, rrule: 'FREQ=DAILY;COUNT=2' }, { from: start, to: '2026-04-01' });
    expect(result.map((item) => item.start.date)).toEqual([start, next]);
    expect(result.map((item) => (item.start as WallTime).time)).toEqual([time, time]);
    expect(result.some((item) => item.start.date === skipped)).toBe(false);
  });

  it.each(['Europe/London', 'America/New_York'])('preserves 09:00 series wall time across DST in %s', (tz) => {
    const result = expandEvent({ ...event, start: { date: '2026-03-01', time: '09:00', tz }, rrule: 'FREQ=DAILY' }, { from: '2026-03-01', to: '2026-04-01' });
    expect(result).toHaveLength(31);
    expect(result.every((item) => (item.start as WallTime).time === '09:00' && (item.end as WallTime).time === '10:00')).toBe(true);
    expect(wallToInstant(result.at(-1)!.start as WallTime)! - wallToInstant(result[0]!.start as WallTime)!).toBe(30 * 86_400_000 - 3_600_000);
  });

  it('merges overrides, preserves identity, includes moved-in events, and excludes moved-out/cancelled events', () => {
    const value: CalendarEvent = { ...event, rrule: 'FREQ=DAILY;COUNT=10', overrides: [
      { recurrenceId: '2026-01-01', start: { date: '2026-02-01' }, summary: 'Moved in' },
      { recurrenceId: '2026-01-03', status: 'cancelled' },
      { recurrenceId: '2026-01-04', start: { date: '2026-03-01' } },
    ] };
    expect(dates(value, '2026-01-01', '2026-01-05')).toEqual(['2026-01-02']);
    expect(expandEvent(value, { from: '2026-02-01', to: '2026-02-02' })).toEqual([expect.objectContaining({ eventId: 'a', recurrenceId: '2026-01-01', summary: 'Moved in', start: { date: '2026-02-01' }, end: { date: '2026-02-01' } })]);
    expect(expandEvent(value, { from: '2026-01-03', to: '2026-01-04' }, { includeCancelled: true })[0]?.status).toBe('cancelled');
    expect(dates({ ...value, status: 'cancelled' })).toEqual([]);
  });

  it('judges a counted series\' many overrides without using up the candidate budget (09 §11)', () => {
    // FREQ=DAILY;COUNT=365 with an override every 9th day.
    const overrides = Array.from({ length: 40 }, (_, i) => ({ recurrenceId: addDaysIso('2026-01-01', 4 + i * 9), summary: `Changed ${i}` }));
    const value: CalendarEvent = { ...event, rrule: 'FREQ=DAILY;COUNT=365', overrides };
    const result = expandEvent(value, { from: '2026-01-01', to: '2027-01-01' });
    expect(result).toHaveLength(365);
    expect(result.filter((occurrence) => occurrence.summary.startsWith('Changed'))).toHaveLength(40);
    // A recurrence id past COUNT still identifies no occurrence.
    expect(() => expandEvent({ ...value, overrides: [...overrides, { recurrenceId: '2027-01-01', summary: 'Past COUNT' }] }, { from: '2026-01-01', to: '2027-01-01' })).toThrow(/does not identify/);
  });

  it('preserves multi-day spans and elapsed durations when overrides move starts', () => {
    const allDay = expandEvent({ ...event, end: { date: '2026-01-03' }, rrule: 'FREQ=DAILY;COUNT=2' }, { from: '2026-01-02', to: '2026-01-03' });
    expect(allDay[0]?.end.date).toBe('2026-01-04');
    const timed: CalendarEvent = { ...event, start: { date: '2026-03-01', time: '09:00', tz: 'Europe/London' }, end: { date: '2026-03-01', time: '10:30', tz: 'Europe/London' }, rrule: 'FREQ=WEEKLY;COUNT=2', overrides: [{ recurrenceId: '2026-03-08', start: { date: '2026-04-08', time: '12:00', tz: 'Europe/London' } }] };
    expect(expandEvent(timed, { from: '2026-04-08', to: '2026-04-09' })[0]?.end).toEqual({ date: '2026-04-08', time: '13:30', tz: 'Europe/London' });
  });

  it('compares cross-zone endpoints as instants and retains the authored initial endpoint', () => {
    const flight: CalendarEvent = { ...event, start: { date: '2026-10-18', time: '10:00', tz: 'Europe/London' }, end: { date: '2026-10-18', time: '08:00', tz: 'America/New_York' } };
    const occurrence = expandEvent(flight, { from: '2026-10-18', to: '2026-10-19' })[0]!;
    expect(occurrence.end).toEqual(flight.end);
    expect(occurrence.endInstant! - occurrence.startInstant!).toBe(3 * 3_600_000);
    expect(() => validateCalendarEvent({ ...flight, end: { date: '2026-10-18', time: '04:00', tz: 'America/New_York' } })).toThrow(/follow start/);
    const returning: CalendarEvent = { ...flight, start: { date: '2026-10-18', time: '09:00', tz: 'America/New_York' }, end: { date: '2026-10-18', time: '15:00', tz: 'Europe/London' } };
    expect(expandEvent(returning, { from: '2026-10-18', to: '2026-10-19' })[0]?.endInstant).toBe(wallToInstant(returning.end as WallTime));
    expect(() => validateCalendarEvent({ ...returning, end: { date: '2026-10-18', time: '10:00', tz: 'Europe/London' } })).toThrow(/follow start/);
  });

  it('preserves elapsed cross-zone duration through recurrence, override movement, and splitting', () => {
    const flight: CalendarEvent = { ...event, start: { date: '2026-03-01', time: '09:00', tz: 'Europe/London' }, end: { date: '2026-03-01', time: '06:00', tz: 'America/New_York' }, rrule: 'FREQ=WEEKLY;COUNT=5' };
    const occurrences = expandEvent(flight, { from: '2026-03-01', to: '2026-03-30' });
    expect(occurrences).toHaveLength(5);
    expect(occurrences[0]?.end).toEqual(flight.end);
    expect(occurrences.slice(1).every((item) => (item.end as WallTime).tz === 'Europe/London' && (item.end as WallTime).time === '11:00')).toBe(true);
    expect(occurrences.every((item) => item.endInstant! - item.startInstant! === 2 * 3_600_000)).toBe(true);
    const { following } = splitSeries(flight, '2026-03-29', 'new-flight');
    expect(following.end).toEqual({ date: '2026-03-29', time: '11:00', tz: 'Europe/London' });
    expect(expandEvent(following, { from: '2026-03-29', to: '2026-03-30' })[0]?.endInstant).toBe(occurrences.at(-1)?.endInstant);
    expect(splitSeries(flight, '2026-03-01', 'initial-flight').following.end).toEqual(flight.end);
    const moved = expandEvent({ ...flight, overrides: [{ recurrenceId: '2026-03-08', start: { date: '2026-03-09', time: '09:00', tz: 'America/New_York' } }] }, { from: '2026-03-09', to: '2026-03-10' })[0]!;
    expect(moved.end).toEqual({ date: '2026-03-09', time: '11:00', tz: 'America/New_York' });
    const edited: CalendarEvent = { ...flight, overrides: [{ recurrenceId: '2026-03-08', end: { date: '2026-03-08', time: '08:00', tz: 'America/New_York' } }] };
    expect(expandEvent(edited, { from: '2026-03-08', to: '2026-03-09' })[0]?.end).toEqual(edited.overrides![0]!.end);
    expect(() => validateCalendarEvent({ ...flight, overrides: [{ recurrenceId: '2026-03-08', end: { date: '2026-03-08', time: '04:00', tz: 'America/New_York' } }] })).toThrow(/follow start/);
  });

  it('refuses a split when an explicit cross-zone duration ends in an unrepresentable second fold', () => {
    const flight: CalendarEvent = { ...event, start: { date: '2026-10-18', time: '00:30', tz: 'Europe/London' }, end: { date: '2026-10-17', time: '21:30', tz: 'America/New_York' }, rrule: 'FREQ=WEEKLY;COUNT=2' };
    const occurrence = expandEvent(flight, { from: '2026-10-25', to: '2026-10-26' })[0]!;
    expect(occurrence.end).toEqual({ date: '2026-10-25', time: '01:30', tz: 'Europe/London' });
    expect(occurrence.endInstant! - occurrence.startInstant!).toBe(2 * 3_600_000);
    expect(() => splitSeries(flight, '2026-10-25', 'fold-flight')).toThrow(/cannot represent.*duration/);
  });

  it('retains exact elapsed end instants when an hour ends in the second fold', () => {
    const value: CalendarEvent = { ...event, start: { date: '2026-10-18', time: '01:30', tz: 'Europe/London' }, rrule: 'FREQ=WEEKLY;COUNT=2', overrides: [{ recurrenceId: '2026-10-25', summary: 'Clock-change day' }] };
    const occurrence = expandEvent(value, { from: '2026-10-25', to: '2026-10-26' })[0]!;
    expect(occurrence.start).toEqual({ date: '2026-10-25', time: '01:30', tz: 'Europe/London' });
    expect(occurrence.end).toEqual(occurrence.start);
    expect(new Date(occurrence.startInstant!).toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(new Date(occurrence.endInstant!).toISOString()).toBe('2026-10-25T01:30:00.000Z');
    expect(occurrence.endInstant! - occurrence.startInstant!).toBe(3_600_000);
    const { following } = splitSeries({ ...value, overrides: [] }, '2026-10-25', 'fold-series');
    expect(following.end).toBeUndefined();
    expect(expandEvent(following, { from: '2026-10-25', to: '2026-10-26' })[0]?.endInstant).toBe(occurrence.endInstant);
  });

  it('rejects orphan/duplicate overrides and mismatched shapes', () => {
    expect(() => dates({ ...event, rrule: 'FREQ=WEEKLY', overrides: [{ recurrenceId: '2026-01-02', summary: 'Orphan' }] })).toThrow(/does not identify/);
    expect(() => dates({ ...event, rrule: 'FREQ=DAILY', overrides: [{ recurrenceId: '2026-01-01' }, { recurrenceId: '2026-01-01' }] })).toThrow(/Duplicate/);
    expect(() => dates({ ...event, rrule: 'FREQ=DAILY', overrides: [{ recurrenceId: '2026-01-01', start: { date: '2026-01-01', time: '09:00', tz: 'UTC' } }] })).toThrow(/shape/);
    expect(() => dates({ ...event, end: { date: '2026-01-01', time: '09:00', tz: 'UTC' } })).toThrow(/shape/);
  });

  it('jumps old never-ending and counted series and enforces work/result/horizon limits without partial output', () => {
    const old = { ...event, start: { date: '0001-01-01' }, rrule: 'FREQ=DAILY' };
    expect(dates(old, '2026-10-01', '2026-10-03')).toEqual(['2026-10-01', '2026-10-02']);
    expect(() => expandEvent(old, { from: '2026-01-01', to: '2029-01-01' })).toThrow(/two years/);
    expect(() => expandEvent(old, { from: '2026-01-01', to: '2026-01-01' })).toThrow();
    expect(() => expandEvent(old, { from: '2026-01-01', to: '2026-01-04' }, { maxOccurrences: 2 })).toThrow(/Occurrence limit/);
    // A counted series jumps too: its index is worked out, not scanned from DTSTART (recurrence.ts, "drawing a window of a series").
    expect(expandEvent({ ...old, rrule: 'FREQ=DAILY;COUNT=2147483647' }, { from: '2026-01-01', to: '2026-01-04' }, { maxCandidates: 50 }).map((o) => o.recurrenceId)).toEqual(['2026-01-01', '2026-01-02', '2026-01-03']);
    expect(dates({ ...old, rrule: 'FREQ=DAILY;COUNT=739617' }, '2026-01-01', '2026-01-04')).toEqual(['2026-01-01']);
    expect(() => expandEvent(old, { from: '2026-01-01', to: '2026-01-04' }, { maxCandidates: 1 })).toThrow(/candidate limit/);
  });

  it('splits this-and-following with new identity, inclusive old UNTIL, remaining COUNT, and retained old overrides', () => {
    const series = { ...event, rrule: 'FREQ=DAILY;COUNT=5', overrides: [{ recurrenceId: '2026-01-02', summary: 'Earlier edit' }] };
    const { previous, following } = splitSeries(series, '2026-01-03', 'new-id');
    expect(previous?.rrule).toBe('FREQ=DAILY;INTERVAL=1;UNTIL=20260102');
    expect(previous?.overrides).toEqual(series.overrides);
    expect(following).toMatchObject({ eventId: 'new-id', start: { date: '2026-01-03' }, rrule: 'FREQ=DAILY;INTERVAL=1;COUNT=3' });
    expect(dates(previous!)).toEqual(['2026-01-01', '2026-01-02']);
    expect(dates(following)).toEqual(['2026-01-03', '2026-01-04', '2026-01-05']);
    expect(splitSeries({ ...event, rrule: 'FREQ=DAILY;COUNT=5' }, event.start.date, 'other').previous).toBeNull();
    expect(() => splitSeries(series, '2026-01-02', 'other')).toThrow(/Resolve following overrides/);
    expect(() => splitSeries({ ...event, rrule: 'FREQ=WEEKLY' }, '2026-01-02', 'other')).toThrow(/not an occurrence/);
  });
});
