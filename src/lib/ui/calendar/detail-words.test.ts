import './detail-mocks';
import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clockLabel } from '../log/format';
import { dayWords } from './day-words';
import { lesson, MUM, seen } from './detail-harness';
import CalendarDetail from './CalendarDetail.svelte';
import CalendarRowItem from './CalendarRowItem.svelte';

beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-22T12:00:00Z')); });
afterAll(() => vi.useRealTimers());
const plain = (body: string): string => body.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const page = (): string => plain(render(CalendarDetail, { props: { owner: MUM, eventId: 'e'.repeat(32) } }).body);
const open = (change: Parameters<typeof lesson>[0] = {}, url = 'http://localhost/calendar/event', role: 'guardian' | 'child' = 'guardian') => {
  Object.assign(seen, { event: lesson(change), url, role });
  return page();
};
const words = (text: string): string => text.replace(/\s+/g, ' ');

describe('the details of an event', () => {
  it('writes the time the way the rest of the app does, without the zone of this device', () => {
    const body = open();
    expect(body).toContain(words(`Tuesday 22 December, ${clockLabel('17:00')} to ${clockLabel('18:00')}`));
    expect(body).not.toContain('17:00');
    expect(body).not.toContain('Europe/London');
  });
  it('gives the zone when it is not this device’s', () => {
    const body = open({ start: { date: '2026-12-22', time: '12:00', tz: 'America/New_York' }, end: undefined });
    expect(body).toContain('America/New_York');
    expect(body).toContain(words(clockLabel('12:00')));
  });
  it('says how often in ordinary words', () => {
    expect(open()).toContain('Every week');
    expect(open()).not.toContain('Every 1');
    expect(open({ rrule: 'FREQ=WEEKLY;INTERVAL=2' })).toContain('Every 2 weeks');
  });
  it('gives the original date only when a date has moved', () => {
    const url = 'http://localhost/calendar/event?occurrence=2026-12-29';
    expect(open({}, url)).not.toContain('Originally');
    expect(open({}, url)).toContain('Entire series');
    expect(open({ overrides: [{ recurrenceId: '2026-12-29', start: { date: '2026-12-30', time: '17:00', tz: 'Europe/London' } }] }, url)).toContain('Originally scheduled for Tuesday 29 December');
  });
  it('does not tell a child about the audience', () => {
    expect(open()).toContain('Who can see this event?');
    expect(open({}, undefined, 'child')).not.toContain('Who can see this event?');
  });
  it('a deadline with a time shows it the same way', () => {
    const body = plain(render(CalendarRowItem, { props: { row: { kind: 'deadline', key: 'k', date: '2026-12-22', endDate: '2026-12-22', time: '17:30', owner: MUM, id: 'd'.repeat(32), itemType: 'todo', summary: 'Form', hardness: 'hard', colour: null, completed: false } as never } }).body);
    expect(body).toContain(words(clockLabel('17:30')));
  });
});

describe('an event that crosses time zones (spec 09 §§4, 11)', () => {
  const at = (date: string, time: string, tz: string) => ({ date, time, tz });
  const full = (date: string, time: string): string => words(`${dayWords(date)}, ${clockLabel(time)}`);
  it('gives each end of the original time its own zone, in either direction and across a change of date', () => {
    for (const [start, end] of [
      [at('2027-01-05', '10:00', 'America/New_York'), at('2027-01-05', '10:30', 'America/Los_Angeles')],
      [at('2027-01-05', '10:00', 'America/Los_Angeles'), at('2027-01-05', '18:30', 'America/New_York')],
      [at('2027-01-05', '17:00', 'Asia/Tokyo'), at('2027-01-05', '10:00', 'America/Los_Angeles')],
      [at('2027-01-05', '10:00', 'Europe/London'), at('2027-01-05', '13:00', 'Europe/Paris')],
      [at('2027-01-05', '22:00', 'America/Los_Angeles'), at('2027-01-06', '06:30', 'America/New_York')],
    ] as const) {
      const body = open({ rrule: undefined, start, end });
      expect(body).toContain(`${full(start.date, start.time)} (${start.tz}) to ${full(end.date, end.time)} (${end.tz})`);
    }
  });
  it('asks about cancelling by the day the page shows', () => {
    const screen = readFileSync(new URL('./CalendarDetail.svelte', import.meta.url), 'utf8');
    expect(screen).toContain("t('calendar.cancelOccurrenceConfirm', { date: dayWords(viewerStart?.date ?? recurrenceId ?? '') })");
  });
});
