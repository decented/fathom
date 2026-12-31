import { describe, expect, it, vi } from 'vitest';
import { findLink, readPost } from './post';
import { readIcs } from './import-ics';
import { blankCalendarForm, formValues } from '../form';
import { validCalendarValues } from '../requests';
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
  it('uses the supplied local date and leaves unclear or invalid details for review', () => {
    expect(readPost('Tomorrow at 12am', today)).toMatchObject({ startDate: '2026-12-01', startTime: '00:00' });
    expect(readPost('Craft club', today)).toEqual({ summary: 'Craft club' });
    expect(readPost('04/12/2026 or 05/12/2026 at 9 or 10', today).startDate).toBeUndefined();
    expect(readPost('31/02/2026 at 29:20', today).startTime).toBe('');
  });
  it('drops the punctuation after a link', () => {
    expect(findLink('see https://x.example/a).')).toBe('https://x.example/a');
    expect(findLink('see https://x.example/a(b)c, then')).toBe('https://x.example/a(b)c');
    expect(findLink('(see https://x.example/a_(b)).')).toBe('https://x.example/a_(b)');
    expect(findLink('see https://x.example/a)(b), then')).toBe('https://x.example/a)(b)');
  });
  // Work that grows with the square of the length takes tens of seconds here; one pass takes milliseconds, so the limit is generous.
  it('reads a crafted link as long as a post may be in one pass', { timeout: 120_000 }, () => {
    const started = performance.now();
    findLink('http://a' + ')'.repeat(99_000) + 'a');
    expect(performance.now() - started).toBeLessThan(3_000);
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
  it('reads past a colon or semicolon inside a quoted parameter', () => {
    const [draft] = readIcs(
      file(
        'DTSTART;VALUE=DATE:20261204',
        'LOCATION;ALTREP="http://rooms.example/a;b/f123.vcf":Conference Room',
        'DESCRIPTION;ALTREP="data:text/html,<b>hi</b>";LANGUAGE=en:Bring: a hat; and gloves',
        'ORGANIZER;CN="Unclosed:mailto:club@club.example',
      ),
      'UTC',
    );
    expect(draft).toMatchObject({ location: 'Conference Room', description: 'Bring: a hat; and gloves' });
    expect(() => readIcs(file('DTSTART;VALUE=DATE:20261204', 'LOCATION;ALTREP="http://a:Hall'), 'UTC')).toThrow();
  });
  it('drops a week start that cannot change a date, and refuses one that can', () => {
    const start = 'DTSTART;VALUE=DATE:20270105'; // a Tuesday
    for (const rule of ['WKST=SU;INTERVAL=2;BYDAY=TU', 'INTERVAL=2;WKST=SU'])
      expect(readIcs(file(start, 'RRULE:FREQ=WEEKLY;' + rule), 'UTC')[0]).toMatchObject({ frequency: 'WEEKLY', interval: '2', days: [] });
    for (const rule of ['WKST=SU;INTERVAL=2;BYDAY=TU,SU', 'WKST=XX;INTERVAL=2;BYDAY=TU'])
      expect(() => readIcs(file(start, 'RRULE:FREQ=WEEKLY;' + rule), 'UTC')).toThrow('Unsupported repeat');
  });
  it('opens a timed event whose zone name is unknown with the zone left to choose', () => {
    const outlook = 'TZID=GMT Standard Time:20270105T';
    const [draft] = readIcs(file('SUMMARY:Club', `DTSTART;${outlook}090000`, `DTEND;${outlook}103000`), 'Europe/Paris');
    expect(draft).toMatchObject({ startDate: '2027-01-05', startTime: '09:00', zone: '', hasEnd: true, endDate: '2027-01-05', endTime: '10:30', endZone: '' });
    const form = { ...blankCalendarForm('2026-12-01', 'Europe/Paris'), ...draft };
    expect(validCalendarValues(formValues(form, '0'.repeat(32)))).toBe(false);
    expect(validCalendarValues(formValues({ ...form, zone: 'Europe/London', endZone: 'Europe/London' }, '0'.repeat(32)))).toBe(true);
    expect(() => readIcs(file('DTSTART;TZID=GMT Standard Time:20270105T256000'), 'UTC')).toThrow();
  });
  it('leaves blank what cannot be worked out without the zone', () => {
    const start = 'DTSTART;TZID=GMT Standard Time:20270105T090000';
    expect(readIcs(file(start, 'DURATION:P1D'), 'UTC')[0]).toMatchObject({ endDate: '2027-01-06', endTime: '09:00', endZone: '' });
    expect(readIcs(file(start, 'DURATION:PT90M'), 'UTC')[0]).toMatchObject({ hasEnd: true, endDate: '', endTime: '', endZone: '' });
    expect(readIcs(file(start, 'RRULE:FREQ=WEEKLY;UNTIL=20270202T090000Z'), 'UTC')[0]).toMatchObject({ frequency: 'WEEKLY', repeatEnd: 'until', untilDate: '' });
    expect(readIcs(file(start, 'RRULE:FREQ=WEEKLY;UNTIL=20270202'), 'UTC')[0]).toMatchObject({ repeatEnd: 'until', untilDate: '2027-02-02' });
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

describe('a series limit given as an instant, where the clocks go back (spec 09)', () => {
  const rule = (until: string) => readIcs(file('SUMMARY:Watch', 'DTSTART;TZID=Europe/London:20261004T013000', 'RRULE:FREQ=WEEKLY;UNTIL=' + until), 'UTC')[0]!.untilDate;
  // 25 October 2026 has two 01:30s in London; the series takes the first, at 00:30 UTC.
  it('keeps the last date when its start is at or before the limit, in the repeated hour too', () => {
    expect(rule('20261025T011500Z')).toBe('2026-10-25');
    expect(rule('20261025T003000Z')).toBe('2026-10-25');
    expect(rule('20261025T002959Z')).toBe('2026-10-24');
    expect(rule('20261018T003000Z')).toBe('2026-10-18');
    expect(rule('20261018T002959Z')).toBe('2026-10-17');
  });
});

describe('a link that ends in brackets', () => {
  it('keeps the brackets that are part of the address', () => {
    const address = 'https://museum.example/Visit_(January)';
    for (const text of [address, `See ${address}.`, `(see ${address}).`, `Tickets (${address}), today`, `${address}!)`]) expect(findLink(text), text).toBe(address);
    expect(findLink('see https://x.example/a_((b)) now')).toBe('https://x.example/a_((b))');
  });
});
