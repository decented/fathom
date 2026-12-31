import { describe, expect, it } from 'vitest';
import { addDays, type CalendarEvent } from '../../../core/calendar';
import type { CommunityEvent } from '../../../core/calendar/community';
import { communityRows, eventKey, placement, privateLayer, privateRows, rowOnDay } from './rows';

const publisher = 'a'.repeat(64);
const address = (identifier: string, kind: 31922 | 31923 = 31922) => ({ kind, publisher, identifier });
const allDay = (identifier: string, startDate: string, endDate?: string): CommunityEvent => ({ allDay: true, startDate, endDate, address: address(identifier), id: 'b'.repeat(64), createdAt: 1, title: identifier, description: '' });
const timed = (identifier: string, startSeconds: number, endSeconds?: number): CommunityEvent => ({ allDay: false, startSeconds, endSeconds, address: address(identifier, 31923), id: 'c'.repeat(64), createdAt: 1, title: identifier, description: '' });
const follow = { id: 'f'.repeat(32), title: 'The club' };

describe('community rows', () => {
  it('an all-day end is exclusive: a start on the 4th and an end on the 5th is one day', () => {
    expect(placement(allDay('x', '2026-12-04', '2026-12-05'), 'UTC')).toEqual({ date: '2026-12-04', endDate: '2026-12-04', allDay: true, time: '' });
    expect(placement(allDay('x', '2026-12-04'), 'UTC')).toMatchObject({ date: '2026-12-04', endDate: '2026-12-04' });
    expect(placement(allDay('x', '2026-12-04', '2026-12-07'), 'UTC')).toMatchObject({ date: '2026-12-04', endDate: '2026-12-06' });
  });

  it('a timed event is placed in the viewer\'s zone, from seconds', () => {
    const start = Date.UTC(2026, 11, 4, 23, 30) / 1000;
    expect(placement(timed('x', start, start + 3600), 'UTC')).toEqual({ date: '2026-12-04', endDate: '2026-12-05', allDay: false, time: '23:30' });
    expect(placement(timed('x', start, start + 3600), 'Europe/London')).toMatchObject({ date: '2026-12-04', time: '23:30', endDate: '2026-12-05' });
    expect(placement(timed('x', start), 'Pacific/Auckland')).toMatchObject({ date: '2026-12-05', time: '12:30', endDate: '2026-12-05' });
    expect(placement(timed('x', start, Date.UTC(2026, 11, 5) / 1000), 'UTC')).toMatchObject({ date: '2026-12-04', endDate: '2026-12-04' });
  });

  it('an instant outside the supported years has no place', () => {
    expect(placement(timed('x', 8_000_000_000_000), 'UTC')).toBeUndefined();
  });

  it('keeps the rows that touch the range, in day then time order, with keys that no family row can have', () => {
    const rows = communityRows(follow, [
      allDay('late', '2026-12-20'), timed('b', Date.UTC(2026, 11, 4, 15) / 1000), timed('a', Date.UTC(2026, 11, 4, 9) / 1000), allDay('span', '2026-11-30', '2026-12-03'), allDay('past', '2026-11-01', '2026-11-02'),
    ], { from: '2026-12-01', to: '2026-12-08' }, 'UTC');
    expect(rows.map((r) => r.summary)).toEqual(['span', 'a', 'b']);
    expect(rows.every((r) => r.key.startsWith('community:') && r.community === 'The club' && r.follow === follow.id)).toBe(true);
    expect(rowOnDay(rows[0]!, '2026-12-02')).toBe(true);
    expect(rowOnDay(rows[0]!, '2026-12-03')).toBe(false);
  });

  it('names an event by a hash of its address, whatever the organiser wrote', () => {
    const odd = allDay('weird/identifier ?# ‮', '2026-12-04');
    expect(eventKey(odd)).toMatch(/^[0-9a-f]{32}$/);
    expect(eventKey(odd)).not.toBe(eventKey(allDay('weird', '2026-12-04')));
    expect(eventKey(odd)).toBe(eventKey({ address: odd.address }));
  });
});

describe('private rows that span several days (spec 09 §11)', () => {
  const entry = (over: Partial<CalendarEvent>): CommunityEvent => ({ ...allDay('camp', '2027-01-04'), entry: { eventId: 'e', summary: 'Camp', start: { date: '2027-01-04' }, end: { date: '2027-01-06' }, status: 'confirmed', ...over } });
  const on = (event: CommunityEvent, date: string) => privateRows(follow, [event], { from: date, to: addDays(date, 1) }, 'Europe/London').map((r) => [r.date, r.endDate]);

  it('shows on its first, middle and last day, whether it is all day or timed', () => {
    const timedCamp = entry({ start: { date: '2027-01-04', time: '18:00', tz: 'Europe/London' }, end: { date: '2027-01-06', time: '12:00', tz: 'Europe/London' } });
    for (const event of [entry({}), timedCamp]) {
      for (const date of ['2027-01-04', '2027-01-05', '2027-01-06']) expect(on(event, date)).toEqual([['2027-01-04', '2027-01-06']]);
      expect(on(event, '2027-01-07')).toEqual([]);
    }
  });

  it('does so for each occurrence of a series', () => {
    const series = entry({ rrule: 'FREQ=WEEKLY;INTERVAL=2' });
    for (const date of ['2027-01-18', '2027-01-19', '2027-01-20']) expect(on(series, date)).toEqual([['2027-01-18', '2027-01-20']]);
    expect(on(series, '2027-01-21')).toEqual([]);
  });

  it('counts the length of one changed occurrence', () => {
    const series = entry({ end: { date: '2027-01-04' }, rrule: 'FREQ=WEEKLY;INTERVAL=2', overrides: [{ recurrenceId: '2027-01-18', end: { date: '2027-01-24' } }] });
    expect(on(series, '2027-01-24')).toEqual([['2027-01-18', '2027-01-24']]);
  });

  it('one date with a mistyped end year leaves the rest of the series, and the date itself for as long as it is looked for', () => {
    const lesson = entry({ summary: 'Lesson', start: { date: '2027-01-04' }, end: { date: '2027-01-04' }, rrule: 'FREQ=WEEKLY', overrides: [{ recurrenceId: '2027-01-11', end: { date: '2037-01-11' } }] });
    const layer = (from: string) => privateLayer(follow, [lesson], { from, to: addDays(from, 7) }, 'Europe/London');
    expect(layer('2027-03-01').rows.map((r) => r.date)).toEqual(['2027-01-11', '2027-03-01']);
    expect(layer('2027-03-01').tooLong).toEqual([]);
    const late = layer('2030-03-04');
    expect(late.rows.map((r) => r.date)).toEqual(['2030-03-04']);
    expect(late.tooLong).toEqual([{ key: expect.stringContaining(eventKey(lesson)), summary: 'Lesson', long: true }]);
    // Before that date, and once it is over, there is nothing to say.
    expect(layer('2027-01-04').tooLong).toEqual([]);
    expect(layer('2037-03-02')).toMatchObject({ rows: [{ date: '2037-03-02' }], tooLong: [] });
  });

  it('a daily series whose every date lasts for months draws what it finds, and says that some is left out until the series is over', () => {
    const show = (rrule: string) => (from: string) => privateLayer(follow, [entry({ summary: 'Show', end: { date: '2027-06-30' }, rrule })], { from, to: addDays(from, 1) }, 'Europe/London');
    const open = show('FREQ=DAILY')('2027-08-01');
    expect(open.rows.length).toBeGreaterThan(50);
    expect(open.tooLong).toMatchObject([{ summary: 'Show', long: true }]);
    for (const rrule of ['FREQ=DAILY;COUNT=10', 'FREQ=DAILY;UNTIL=2027-01-13']) {
      expect(show(rrule)('2027-06-01').tooLong, rrule).toMatchObject([{ long: true }]);
      expect(show(rrule)('2029-06-01'), rrule).toEqual({ rows: [], tooLong: [] });
    }
  });

  it('a long date of a rare series is found, however long ago it began within the search', () => {
    const season = entry({ start: { date: '2025-04-01' }, end: { date: '2025-09-30' }, rrule: 'FREQ=YEARLY' });
    expect(privateLayer(follow, [season], { from: '2028-09-25', to: '2028-10-02' }, 'Europe/London')).toMatchObject({ rows: [{ date: '2028-04-01', endDate: '2028-09-30' }], tooLong: [] });
  });
});
