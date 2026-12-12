import type { FilteredCalendarView, CalendarTimeZoneDefinition } from '../types';

/** Frozen input for calendar.ics; do not regenerate the golden vector during tests. */
export const GOLDEN_VIEW: FilteredCalendarView = {
  events: [
    { eventId: 'trip', summary: 'Family trip', start: { date: '2026-07-10' }, end: { date: '2026-07-12' }, description: 'Pack snacks; water, maps\\torch\nMeet outside.' },
    { eventId: 'meet', summary: 'Café 🎈 – 一緒に家族の時間 Café 🎈 – 一緒に家族の時間 Café 🎈 – 一緒に家族の時間 ', description: 'First line\r\nSecond, line; slash\\end', location: 'Sam’s kitchen, London', start: { date: '2026-03-23', time: '09:00', tz: 'Europe/London' }, end: { date: '2026-03-23', time: '10:30', tz: 'Europe/London' }, rrule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20260406', participants: ['sam', 'alex'], reminders: [60, 1440], overrides: [
      { recurrenceId: '2026-03-30', start: { date: '2026-03-31', time: '10:00', tz: 'Europe/London' }, summary: 'Moved; meeting' },
      { recurrenceId: '2026-04-06', status: 'cancelled' },
    ] },
    { eventId: 'nyc', summary: 'Call New York', start: { date: '2026-03-08', time: '09:00', tz: 'America/New_York' } },
  ],
  deadlines: [
    { kind: 'todo', itemId: 'school', summary: 'Return form', date: '2026-04-03' },
    { kind: 'project', itemId: 'garden', summary: 'Plant seedlings', description: 'Hard deadline', date: '2026-04-02' },
  ],
};

export const LONDON_ZONE: CalendarTimeZoneDefinition = {
  tzid: 'Europe/London',
  observances: [
    { kind: 'DAYLIGHT', start: { date: '1996-03-31', time: '01:00' }, offsetFrom: '+0000', offsetTo: '+0100', name: 'BST', yearly: { month: 3, weekday: 'SU', ordinal: -1 } },
    { kind: 'STANDARD', start: { date: '1996-10-27', time: '02:00' }, offsetFrom: '+0100', offsetTo: '+0000', name: 'GMT', yearly: { month: 10, weekday: 'SU', ordinal: -1 } },
  ],
};
