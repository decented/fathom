import { describe, expect, it } from 'vitest';
import type { CommunityEvent } from '../../../core/calendar/community';
import { communityRows, eventKey, placement, rowOnDay } from './rows';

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
