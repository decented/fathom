import type { CalendarEvent } from '../../core/calendar';

/** What the event page's tests stand on in place of the open profile: an event and who is looking at it. */
export const seen: { event: CalendarEvent | null; role: 'guardian' | 'child'; url: string; audience: string[] | null } = { event: null, role: 'guardian', url: 'http://localhost/calendar', audience: null };
export const MUM = 'aa'.repeat(32);
export const lesson = (change: Partial<CalendarEvent> = {}): CalendarEvent => ({
  eventId: 'e'.repeat(32), summary: 'Swimming lesson', start: { date: '2026-12-22', time: '17:00', tz: 'Europe/London' }, end: { date: '2026-12-22', time: '18:00', tz: 'Europe/London' }, rrule: 'FREQ=WEEKLY;INTERVAL=1', ...change,
});
export const detail = () => seen.event && ({ id: seen.event.eventId, owner: MUM, seriesId: 'k', tierId: 't', walkBucket: 'b', audience: seen.audience, event: seen.event, creator: null, lastChangedBy: null, lastChangedAt: 0, lastFactId: 'f', confirmation: 'confirmed', canEdit: seen.role === 'guardian', calendar: null, copied: false, overrideItems: [], lapsed: [] });
