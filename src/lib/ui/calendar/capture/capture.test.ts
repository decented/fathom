import { describe, expect, it, vi } from 'vitest';
import { readPost } from './post';
import { readIcs } from './import-ics';
import { fetchCapturePage } from '../../../platform/browser/capture-page-worker';

const today = '2026-11-30';
const file = (...fields: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', ...fields, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
describe('reading a post on the device', () => {
  it('reads a labelled place, en-GB date, time range and a link without opening it', () => {
    expect(
      readPost('Museum visit\n4 December 2026, 1pm–2:30 pm\nWhere: Library\nhttps://museum.example/tickets', today),
    ).toEqual({
      summary: 'Museum visit',
      startDate: '2026-12-04',
      startTime: '13:00',
      hasEnd: true,
      endDate: '2026-12-04',
      endTime: '14:30',
      location: 'Library',
      description: 'https://museum.example/tickets',
    });
  });
  it('keeps named zones and asks for ambiguous abbreviations', () => {
    expect(readPost('Club at 14:00 Europe/Paris', today)).toMatchObject({ startTime: '14:00', zone: 'Europe/Paris' });
    expect(readPost('Club at 14:00 CST', today)).toMatchObject({ startTime: '14:00', zone: '' });
  });
  it('reads multiple weekdays and leaves a bounded series for review', () => {
    expect(readPost('Every Tuesday and Thursday', today)).toMatchObject({ frequency: 'WEEKLY', days: ['TU', 'TH'] });
    expect(readPost('Every Tuesday for six weeks', today).frequency).toBeUndefined();
  });
  it('uses the supplied local date and leaves unclear or invalid details for review', () => {
    expect(readPost('Tomorrow at 12am', today)).toMatchObject({ startDate: '2026-12-01', startTime: '00:00' });
    expect(readPost('Craft club', today)).toEqual({ summary: 'Craft club' });
    expect(readPost('04/12/2026 or 05/12/2026 at 9 or 10', today).startDate).toBeUndefined();
    expect(readPost('31/02/2026 at 29:20', today).startTime).toBe('');
  });
});
describe('one-off iCalendar import', () => {
  it('unfolds text, unescapes punctuation, converts exclusive all-day ends and keeps equivalent repeats', () => {
    const [draft] = readIcs(
      file(
        'SUMMARY:Robots\\, science and',
        '  art',
        'DTSTART;VALUE=DATE:20261204',
        'DTEND;VALUE=DATE:20261207',
        'RRULE:FREQ=MONTHLY;BYMONTHDAY=4;COUNT=3',
      ),
      'Europe/London',
    );
    expect(draft).toMatchObject({
      summary: 'Robots, science and art',
      startDate: '2026-12-04',
      allDay: true,
      endDate: '2026-12-06',
      frequency: 'MONTHLY',
      count: '3',
    });
  });
  it('preserves every month selected by a yearly BYMONTHDAY without a month filter', () => {
    const first = 'DTSTART;VALUE=DATE:20261204';
    expect(readIcs(file(first, 'RRULE:FREQ=YEARLY;BYMONTHDAY=4'), 'UTC')[0]?.frequency).toBe('MONTHLY');
    expect(readIcs(file(first, 'RRULE:FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=4'), 'UTC')[0]?.frequency).toBe('YEARLY');
    expect(() => readIcs(file(first, 'RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTHDAY=4'), 'UTC')).toThrow(
      'Unsupported repeat',
    );
  });
  it('keeps floating times in the current zone and UTC times absolute', () => {
    const [draft] = readIcs(file('DTSTART:20261204T130000', 'DTEND:20261204T190000Z'), 'America/New_York');
    expect(draft).toMatchObject({ startTime: '13:00', zone: 'America/New_York', endTime: '19:00', endZone: 'UTC' });
  });
  it('preserves a one-day duration across a clock change and a timed end inside the repeated hour', () => {
    const [day] = readIcs(file('DTSTART;TZID=Europe/London:20260328T090000', 'DURATION:P1D'), 'UTC');
    expect(day).toMatchObject({ endDate: '2026-03-29', endTime: '09:00', endZone: 'Europe/London' });
    const [fold] = readIcs(file('DTSTART;TZID=Europe/London:20261025T003000', 'DURATION:PT2H'), 'UTC');
    expect(fold).toMatchObject({ endDate: '2026-10-25', endTime: '01:30', endZone: 'UTC' });
  });
  it('refuses repeat exceptions and rules whose dates would change', () => {
    for (const rule of [
      'RRULE:FREQ=MONTHLY;BYDAY=-1FR',
      'RDATE:20261212',
      'EXDATE:20261211',
      'RECURRENCE-ID:20261204',
    ]) {
      expect(() => readIcs(file('DTSTART;VALUE=DATE:20261204', rule), 'UTC')).toThrow('Unsupported repeat');
    }
  });
  it('keeps multiple events separate and ignores alarm text and external attachments', () => {
    const input = file(
      'SUMMARY:First',
      'DTSTART:20261204',
      'ATTACH:https://example.org/one',
      'BEGIN:VALARM',
      'DESCRIPTION:alarm',
      'END:VALARM',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'SUMMARY:Second',
      'DTSTART:20261205',
    );
    const output = readIcs(input, 'UTC');
    expect(output.map((e) => e.summary)).toEqual(['First', 'Second']);
    expect(output[0]?.description).toBeUndefined();
  });
});
describe('explicit single-page read', () => {
  it('sends exactly one credential-free GET, refusing redirects', async () => {
    const fetcher = vi.fn(
      async () => new Response('<p>Post</p><img src="/another">', { headers: { 'content-type': 'text/html' } }),
    );
    await expect(fetchCapturePage('https://club.example/post', fetcher)).resolves.toMatchObject({
      html: true,
      text: expect.stringContaining('Post'),
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]).toEqual([
      new URL('https://club.example/post'),
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      }),
    ]);
  });
  it('refuses non-HTTPS addresses, embedded credentials and oversized content', async () => {
    const fetcher = vi.fn(
      async () => new Response('a'.repeat(256 * 1024 + 1), { headers: { 'content-type': 'text/plain' } }),
    );
    for (const address of ['file:///event', 'http://club.example', 'https://name@club.example'])
      await expect(fetchCapturePage(address, fetcher)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await expect(fetchCapturePage('https://club.example', fetcher)).rejects.toThrow('Page too large');
  });
});
