import { describe, expect, it } from 'vitest';
import type { CaptureFields } from '../../ui/calendar/capture/post';
import type { CommunityEvent } from './community';
import { communityCaptureFields } from './community-capture';

const address = { kind: 31922 as const, publisher: 'a'.repeat(64), identifier: 'x' };
const base = { address, id: 'e'.repeat(64), createdAt: 1, title: 'Forest school', description: 'Bring boots', location: 'The woods' };

describe('community event to capture fields', () => {
  it('maps an exclusive NIP-52 end date to Fathom\'s inclusive end (the A6 fixture)', () => {
    // start day N, end day N+1: a one-day event.
    const oneDay = communityCaptureFields({ ...base, allDay: true, startDate: '2026-12-02', endDate: '2026-12-03' }, 'Europe/London');
    expect(oneDay).toEqual({ summary: 'Forest school', description: 'Bring boots', location: 'The woods', allDay: true, startDate: '2026-12-02' });
    // start N, end N+3: three days, N..N+2 inclusive.
    expect(communityCaptureFields({ ...base, allDay: true, startDate: '2026-12-30', endDate: '2027-01-02' }, 'Europe/London'))
      .toMatchObject({ allDay: true, startDate: '2026-12-30', hasEnd: true, endDate: '2027-01-01' });
    // no end: ends on the start date.
    expect(communityCaptureFields({ ...base, allDay: true, startDate: '2026-12-02' }, 'Europe/London')).not.toHaveProperty('hasEnd');
  });

  it('cleans organiser text like the read-only pages do: control and direction-override characters go, a description keeps its line breaks', () => {
    const fields = communityCaptureFields({
      ...base, allDay: true, startDate: '2026-12-02',
      title: 'Forest\u202e school\u0007\nclub', description: 'Line one\r\nBring\u202d boots\u0000\n\tTab', location: 'The\u2066 woods\u200f',
    }, 'Europe/London')!;
    expect(fields.summary).toBe('Forest school club');
    expect(fields.description).toBe('Line one\nBring boots\n\tTab');
    expect(fields.location).toBe('The woods');
  });

  it('maps a timed event through its own zone, keeping the instant', () => {
    // 1796207400 = 2026-12-02 10:30 UTC; 1796211000 = 11:30 UTC.
    expect(communityCaptureFields({ ...base, allDay: false, startSeconds: 1796207400, endSeconds: 1796211000, startZone: 'America/New_York', endZone: 'America/New_York' }, 'Europe/London'))
      .toMatchObject({ allDay: false, startDate: '2026-12-02', startTime: '05:30', zone: 'America/New_York', hasEnd: true, endDate: '2026-12-02', endTime: '06:30', endZone: 'America/New_York' });
  });

  it('keeps the zone for a start that is not on a whole minute', () => {
    expect(communityCaptureFields({ ...base, allDay: false, startSeconds: 1796207430, startZone: 'America/New_York' }, 'Europe/London'))
      .toMatchObject({ startDate: '2026-12-02', startTime: '05:30', zone: 'America/New_York' });
  });

  it('uses the device zone when the hint is missing or unknown, and the start zone for a missing end zone', () => {
    expect(communityCaptureFields({ ...base, allDay: false, startSeconds: 1796207400 }, 'Europe/London'))
      .toMatchObject({ startTime: '10:30', zone: 'Europe/London' });
    expect(communityCaptureFields({ ...base, allDay: false, startSeconds: 1796207400, startZone: 'Not/AZone' }, 'Asia/Tokyo'))
      .toMatchObject({ startTime: '19:30', zone: 'Asia/Tokyo' });
    const result = communityCaptureFields({ ...base, allDay: false, startSeconds: 1796207400, endSeconds: 1796211000, startZone: 'Asia/Tokyo' }, 'Europe/London');
    expect(result).toMatchObject({ endTime: '20:30', endZone: 'Asia/Tokyo' });
  });

  it('uses UTC for an instant that its zone repeats', () => {
    // 2026-10-25 01:30 UTC is the second 01:30 in London (clocks went back at 02:00 BST).
    const result = communityCaptureFields({ ...base, allDay: false, startSeconds: Date.UTC(2026, 9, 25, 1, 30) / 1000, startZone: 'Europe/London' }, 'Europe/London');
    expect(result).toMatchObject({ startDate: '2026-10-25', startTime: '01:30', zone: 'UTC' });
  });

  it('bounds text and refuses an instant outside the supported years', () => {
    const long = communityCaptureFields({ ...base, title: 't'.repeat(300), description: 'd'.repeat(20_000), location: 'l'.repeat(2000), allDay: true, startDate: '2026-12-02' }, 'UTC')!;
    expect([long.summary.length, long.description.length, long.location.length]).toEqual([200, 10_000, 1000]);
    expect(communityCaptureFields({ ...base, allDay: false, startSeconds: 8_000_000_000_000 }, 'UTC')).toBeUndefined();
  });

  it('is accepted by the capture review', () => {
    const fields: CaptureFields = communityCaptureFields({ ...base, allDay: true, startDate: '2026-12-02' }, 'UTC')!;
    expect(fields.summary).toBe('Forest school');
  });
});
