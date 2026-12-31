import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { escapeIcsText, exportCalendar, exportCalendarFile, foldIcsLine, instantToWall, UntilNotConvertible, wallToInstant } from './index';
import type { CalendarEvent, CalendarTimeZoneDefinition } from './index';
import { GOLDEN_VIEW, LONDON_ZONE } from './fixtures/calendar-view';

const OPTIONS = { dtstamp: '20261018T120000Z' };
const simple: CalendarEvent = { eventId: 'simple', summary: 'An event', start: { date: '2026-10-18' } };
const exportEvents = (...events: CalendarEvent[]) => exportCalendar({ events, deadlines: [] }, OPTIONS);
const unfold = (value: string) => value.replace(/\r\n /g, '');

describe('deterministic filtered ICS export', () => {
  const LAST = '9999-12-31';
  it('writes a one-day item on the last supported date without an end: a DATE start alone lasts that day', () => {
    const output = exportCalendar({ events: [{ ...simple, start: { date: LAST } }, { ...simple, eventId: 'same', start: { date: LAST }, end: { date: LAST } }], deadlines: [{ kind: 'todo', itemId: 'i', date: LAST, summary: 'Someday' }] }, OPTIONS);
    expect(output.match(/DTSTART;VALUE=DATE:99991231/g)).toHaveLength(3);
    expect(output).not.toContain('DTEND'); expect(output).not.toContain('DURATION');
  });

  it('keeps every day of an all-day event that ends on the last supported date', () => {
    const output = exportEvents({ ...simple, start: { date: '9999-12-29' }, end: { date: LAST } });
    expect(output).toContain('DTSTART;VALUE=DATE:99991229\r\nDURATION:P3D\r\n'); expect(output).not.toContain('DTEND');
  });

  it.each([
    // The last second of that day there; west of Greenwich part of the day is past the last instant a calendar can name, and Fathom draws nothing there either.
    ['Europe/London', '99991231T235959Z'], ['Asia/Tokyo', '99991231T145959Z'], ['America/New_York', '99991231T235959Z'],
  ])('repeats a timed event up to and on the last supported date (%s)', (tz, until) => {
    const output = unfold(exportEvents({ ...simple, start: { date: '9999-12-29', time: '09:00', tz }, end: { date: '9999-12-29', time: '10:00', tz }, rrule: 'FREQ=DAILY;UNTIL=99991231' }));
    expect(output).toContain(`RRULE:FREQ=DAILY;INTERVAL=1;UNTIL=${until}\r\n`);
  });

  it('writes the hour of a timed event that has no end, also past the last supported date', () => {
    const output = exportEvents({ ...simple, start: { date: LAST, time: '23:30', tz: 'UTC' } });
    expect(output).toContain('DURATION:PT3600S'); expect(output).not.toContain('DTEND');
  });

  it('matches a checked-in golden byte vector with wall times, overrides, alarms, Unicode, and deadlines', () => {
    const actual = exportCalendar(GOLDEN_VIEW, OPTIONS);
    const expected = readFileSync(new URL('./fixtures/calendar.ics', import.meta.url));
    expect(new TextEncoder().encode(actual)).toEqual(new Uint8Array(expected));
    expect(actual.endsWith('\r\n')).toBe(true);
    expect(actual.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
    for (const line of actual.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  });

  it('is byte-stable under input ordering and retains stable UID across edits', () => {
    const reordered = { events: [...GOLDEN_VIEW.events].reverse().map((event) => ({ ...event, participants: event.participants && [...event.participants].reverse(), reminders: event.reminders && [...event.reminders].reverse(), overrides: event.overrides && [...event.overrides].reverse() })), deadlines: [...GOLDEN_VIEW.deadlines].reverse() };
    expect(exportCalendar(reordered, OPTIONS)).toBe(exportCalendar(GOLDEN_VIEW, OPTIONS));
    expect(exportEvents(simple).match(/^UID:.*$/m)?.[0]).toBe(exportEvents({ ...simple, summary: 'Edited', start: { date: '2027-01-01' } }).match(/^UID:.*$/m)?.[0]);
  });

  it('escapes text and folds UTF-8 octets without breaking Unicode', () => {
    expect(escapeIcsText('a,b;c\\d\r\ne\rf\ng')).toBe('a\\,b\\;c\\\\d\\ne\\nf\\ng');
    const original = `SUMMARY:${'🎉東京é'.repeat(30)}`;
    const folded = foldIcsLine(original);
    expect(unfold(folded)).toBe(original);
    expect(folded).not.toContain('\uFFFD');
    for (const line of folded.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    expect(foldIcsLine('x'.repeat(75))).toBe('x'.repeat(75));
    expect(foldIcsLine('x'.repeat(76))).toBe(`${'x'.repeat(75)}\r\n x`);
    expect(escapeIcsText('a\u0000b\u000bc\u000cd\u001fe\u007ff\tg')).toBe('a b c d e f\tg');
    expect(() => foldIcsLine('SUMMARY:bad\nBEGIN:VEVENT')).toThrow();
  });

  it('exports text holding a control character with a space in its place, not failing the whole view (review R9-08)', () => {
    const output = exportCalendar({ events: [{ ...simple, description: 'From a PDF\fpage two' }], deadlines: [{ kind: 'todo', itemId: 'i', date: '2026-10-20', summary: 'Pay\vfees' }] }, OPTIONS);
    expect(output).toContain('DESCRIPTION:From a PDF page two\r\n');
    expect(output).toContain('SUMMARY:Pay fees\r\n');
  });

  it('uses exclusive DATE ends and exports all-day repeats with DATE recurrence ids', () => {
    const output = exportEvents({ ...simple, end: { date: '2026-10-20' }, rrule: 'FREQ=DAILY;UNTIL=20261021', overrides: [{ recurrenceId: '2026-10-19', status: 'cancelled' }] });
    expect(output).toContain('DTSTART;VALUE=DATE:20261018\r\nDTEND;VALUE=DATE:20261021');
    expect(output).toContain('RRULE:FREQ=DAILY;INTERVAL=1;UNTIL=20261021');
    expect(output).toContain('RECURRENCE-ID;VALUE=DATE:20261019');
    expect(output).toContain('STATUS:CANCELLED');
    expect(exportEvents(simple)).toContain('DTEND;VALUE=DATE:20261019');
  });

  it('keeps timed recurrence ids at original wall times and converts inclusive UNTIL to UTC across DST', () => {
    const output = unfold(exportCalendar(GOLDEN_VIEW, OPTIONS));
    expect(output).toContain('RECURRENCE-ID;TZID=Europe/London:20260330T090000');
    expect(output).toContain('DTSTART;TZID=Europe/London:20260331T100000\r\nDTEND;TZID=Europe/London:20260331T113000');
    expect(output).toContain('RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO;UNTIL=20260406T225959Z');
    expect(output).toContain('DTSTART;TZID=America/New_York:20260308T090000');
    expect(output).toContain('DTEND;TZID=America/New_York:20260308T100000');
  });

  it('uses DURATION when a second-fold end cannot be represented by a wall-only DTEND', () => {
    const folded: CalendarEvent = { ...simple, start: { date: '2026-10-25', time: '01:30', tz: 'Europe/London' } };
    expect(exportEvents(folded)).toContain('DTSTART;TZID=Europe/London:20261025T013000\r\nDURATION:PT3600S');
    const repeating: CalendarEvent = { ...folded, start: { ...folded.start, date: '2026-10-18' }, rrule: 'FREQ=WEEKLY;COUNT=2', overrides: [{ recurrenceId: '2026-10-25', summary: 'Edited fold' }] };
    const output = exportEvents(repeating);
    expect(output).toContain('DTSTART;TZID=Europe/London:20261025T013000\r\nDURATION:PT3600S');
  });

  it('exports only supplied filtered items with no audience, model metadata, markers, or unused zones', () => {
    const selected = { ...simple, audience: 'secret-tier', creator: 'private-creator' };
    const output = exportCalendar({ events: [selected], deadlines: [], markers: [{ title: 'private-log-marker' }] } as typeof GOLDEN_VIEW, { ...OPTIONS, timeZones: [LONDON_ZONE] });
    expect(output).toContain('SUMMARY:An event');
    expect(output).not.toContain('secret-tier');
    expect(output).not.toContain('private-creator');
    expect(output).not.toContain('private-log-marker');
    expect(output).not.toContain('VTIMEZONE');
    expect(output).not.toContain('CATEGORIES:deadline');
    expect(output).not.toContain('Family trip');
  });

  it('exports nominal midnight-relative all-day alarms while timed offsets stay relative to their authored start', () => {
    const day = exportEvents({ ...simple, start: { date: '2026-10-19' }, reminders: [0, 60, 1440] });
    expect(day).toContain('TRIGGER:PT540M');
    expect(day).toContain('TRIGGER:PT480M');
    expect(day).toContain('TRIGGER:-PT900M');
    const timed = exportEvents({ ...simple, start: { date: '2026-10-19', time: '11:00', tz: 'Europe/London' }, reminders: [0, 60, 1440] });
    expect(timed).toContain('TRIGGER:-PT0M');
    expect(timed).toContain('TRIGGER:-PT60M');
    expect(timed).toContain('TRIGGER:-PT1440M');
  });

  it('keeps DATE alarm offsets nominal and exposes their DST interoperability limit', () => {
    for (const [date, actualWallTime] of [['2026-03-29', '10:00'], ['2026-10-25', '08:00']] as const) {
      expect(exportEvents({ ...simple, start: { date }, reminders: [0] })).toContain('TRIGGER:PT540M');
      // RFC hours/minutes are accurate durations, unlike nominal calendar days.
      const midnight = wallToInstant({ date, time: '00:00', tz: 'Europe/London' })!;
      expect(instantToWall(midnight + 540 * 60_000, 'Europe/London').time).toBe(actualWallTime);
    }
  });

  it('renders supplied timezone definitions deterministically and validates their structure', () => {
    const timed: CalendarEvent = { ...simple, start: { date: '2026-10-18', time: '09:00', tz: 'Europe/London' } };
    const output = exportCalendar({ events: [timed], deadlines: [] }, { ...OPTIONS, timeZones: [LONDON_ZONE] });
    expect(output).toContain('BEGIN:VTIMEZONE\r\nTZID:Europe/London');
    expect(output).toContain('RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU');
    expect(output.indexOf('END:VTIMEZONE')).toBeLessThan(output.indexOf('BEGIN:VEVENT'));
    expect(exportCalendar({ events: [timed], deadlines: [] }, { ...OPTIONS, timeZones: [{ ...LONDON_ZONE, observances: [...LONDON_ZONE.observances].reverse() }] })).toBe(output);
    expect(() => exportCalendar({ events: [timed], deadlines: [] }, { ...OPTIONS, timeZones: [{ tzid: 'Europe/London', observances: [] }] })).toThrow(/observances/);
    const invalidZone: CalendarTimeZoneDefinition = { tzid: 'Europe/London', observances: [{ kind: 'STANDARD', start: { date: '2026-01-01', time: '00:00' }, offsetFrom: '+2500', offsetTo: '+0000' }] };
    expect(() => exportCalendar({ events: [timed], deadlines: [] }, { ...OPTIONS, timeZones: [invalidZone] })).toThrow(/offset/);
  });

  it.each(['master', 'override'] as const)('preserves independent %s end TZID and includes its supplied timezone definition', (kind) => {
    const newYork: CalendarTimeZoneDefinition = { tzid: 'America/New_York', observances: [
      { kind: 'DAYLIGHT', start: { date: '2007-03-11', time: '02:00' }, offsetFrom: '-0500', offsetTo: '-0400', yearly: { month: 3, weekday: 'SU', ordinal: 2 } },
      { kind: 'STANDARD', start: { date: '2007-11-04', time: '02:00' }, offsetFrom: '-0400', offsetTo: '-0500', yearly: { month: 11, weekday: 'SU', ordinal: 1 } },
    ] };
    const flight: CalendarEvent = { ...simple, start: { date: '2026-03-01', time: '09:00', tz: 'Europe/London' },
      end: kind === 'master' ? { date: '2026-03-01', time: '06:00', tz: 'America/New_York' } : { date: '2026-03-01', time: '11:00', tz: 'Europe/London' },
      rrule: 'FREQ=WEEKLY;COUNT=2', overrides: [{ recurrenceId: '2026-03-08', end: { date: '2026-03-08', time: '08:00', tz: 'America/New_York' } }],
    };
    const output = exportCalendar({ events: [flight], deadlines: [] }, { ...OPTIONS, timeZones: [LONDON_ZONE, newYork] });
    expect(output).toContain('BEGIN:VTIMEZONE\r\nTZID:Europe/London');
    expect(output).toContain('BEGIN:VTIMEZONE\r\nTZID:America/New_York');
    expect(output).toContain(`DTSTART;TZID=Europe/London:20260301T090000\r\nDTEND;TZID=${kind === 'master' ? 'America/New_York:20260301T060000' : 'Europe/London:20260301T110000'}`);
    expect(output).toContain('RECURRENCE-ID;TZID=Europe/London:20260308T090000\r\nDTSTART;TZID=Europe/London:20260308T090000\r\nDTEND;TZID=America/New_York:20260308T080000');
    expect(exportCalendar({ events: [flight], deadlines: [] }, { ...OPTIONS, timeZones: [newYork, LONDON_ZONE] })).toBe(output);
  });

  it('namespaces deadline/event IDs and rejects duplicate identities, malformed timestamps, orphan overrides and TZID injection', () => {
    const output = exportCalendar({ events: [simple], deadlines: [{ itemId: 'simple', kind: 'todo', summary: 'A deadline', date: '2026-10-18' }] }, OPTIONS);
    expect(output).toContain('UID:event-simple@fathom');
    expect(output).toContain('UID:todo-simple@fathom');
    expect(output).toContain('CATEGORIES:deadline');
    expect(() => exportEvents(simple, simple)).toThrow(/Duplicate event/);
    expect(() => exportCalendar({ events: [], deadlines: [] }, { dtstamp: '20261318T120000Z' })).toThrow();
    expect(() => exportCalendar({ events: [], deadlines: [] }, { dtstamp: '20261018T250000Z' })).toThrow();
    expect(() => exportEvents({ ...simple, start: { date: '2026-10-18', time: '09:00', tz: 'Europe/London\r\nSUMMARY:injected' } })).toThrow();
    expect(() => exportEvents({ ...simple, rrule: 'FREQ=WEEKLY', overrides: [{ recurrenceId: '2026-10-19', summary: 'Not in series' }] })).toThrow(/does not identify/);
  });

  it('leaves out a series whose last day ends at a missing midnight, names it and exports the rest', () => {
    // Cairo's clocks went from 00:00 to 01:00 on 26 April 2024, so the end of 25 April has no local midnight.
    expect(wallToInstant({ date: '2024-04-26', time: '00:00', tz: 'Africa/Cairo' })).toBeNull();
    const series: CalendarEvent = { eventId: 'cairo', summary: 'Swimming', start: { date: '2024-04-11', time: '17:00', tz: 'Africa/Cairo' }, rrule: 'FREQ=WEEKLY;UNTIL=20240425' };
    const view = { events: [series, simple], deadlines: [] };
    const file = exportCalendarFile(view, OPTIONS);
    expect(file.skipped).toEqual([{ eventId: 'cairo', summary: 'Swimming' }]);
    expect(file.ics).toBe(exportEvents(simple));
    expect(() => exportCalendar(view, OPTIONS)).toThrow(UntilNotConvertible);
    // Any other fault still fails the export.
    expect(() => exportCalendarFile({ events: [{ ...series, rrule: 'FREQ=HOURLY' }], deadlines: [] }, OPTIONS)).toThrow();
  });
});
