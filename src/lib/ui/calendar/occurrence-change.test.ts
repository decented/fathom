import { expect, it } from 'vitest';
import { expandEvent, type CalendarEvent } from '../../core/calendar';
import { clockLabel } from '../log/format';
import { occurrenceChange } from './occurrence-change';

it('compares the particular Friday with its unmodified series, in the viewing zone', () => {
  const series: CalendarEvent = {
    eventId: 'swim', summary: 'Swimming', rrule: 'FREQ=WEEKLY;COUNT=3',
    start: { date: '2026-12-04', time: '16:00', tz: 'Europe/London' },
    end: { date: '2026-12-04', time: '17:15', tz: 'Europe/London' },
    overrides: [
      { recurrenceId: '2026-12-11', end: { date: '2026-12-11', time: '17:30', tz: 'Europe/London' } },
      { recurrenceId: '2026-12-18', summary: 'Swimming lessons' },
    ],
  };
  const rows = expandEvent(series, { from: '2026-12-01', to: '2026-12-31' });
  expect(rows).toHaveLength(3);
  expect(occurrenceChange(series, rows[0]!, 'Europe/London')).toBeNull();
  expect(occurrenceChange(series, rows[1]!, 'Europe/Paris')).toBe(`This Friday: finishes ${clockLabel('18:30')}. Usually ${clockLabel('18:15')}.`);
  expect(occurrenceChange(series, rows[2]!, 'Europe/London')).toBeNull();
});
