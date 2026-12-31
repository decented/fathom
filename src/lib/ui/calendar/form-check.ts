import { isCalendarDate, wallToInstant, weekday } from '../../core/calendar';
import type { MessageId } from '../t';
import { formValues, WEEKDAYS, type CalendarForm } from './form';
import { validCalendarValues } from './requests';
import { withZones } from './zone';

/** The first thing wrong with an event form: the id of the field to go to ('' when no one field is at fault) and what to say. */
export interface FormFault { field: string; message: MessageId }

const zoneKnown = (tz: string): boolean => {
  try { wallToInstant({ date: '2026-01-01', time: '12:00', tz }); return true; } catch { return false; }
};
const isTime = (time: string): boolean => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
const isCount = (text: string): boolean => /^\d+$/.test(text) && Number(text) >= 1;
const fault = (field: string, message: MessageId): FormFault => ({ field, message });

function timeFault(form: CalendarForm): FormFault | null {
  if (!isCalendarDate(form.startDate)) return fault('event-start-date', 'calendar.fault.startDate');
  let start: number | null = null;
  if (!form.allDay) {
    if (!isTime(form.startTime)) return fault('event-start-time', 'calendar.fault.startTime');
    if (!zoneKnown(form.zone)) return fault('event-zone', 'calendar.fault.zone');
    start = wallToInstant({ date: form.startDate, time: form.startTime, tz: form.zone });
    if (start === null) return fault('event-start-time', 'calendar.fault.skippedTime');
  }
  if (!form.hasEnd) return null;
  if (!isCalendarDate(form.endDate)) return fault('event-end-date', 'calendar.fault.endDate');
  if (form.allDay) return form.endDate < form.startDate ? fault('event-end-date', 'calendar.fault.endBefore') : null;
  if (!isTime(form.endTime)) return fault('event-end-time', 'calendar.fault.endTime');
  if (!zoneKnown(form.endZone)) return fault('event-end-zone', 'calendar.fault.zone');
  const end = wallToInstant({ date: form.endDate, time: form.endTime, tz: form.endZone });
  if (end === null) return fault('event-end-time', 'calendar.fault.skippedTime');
  if (start !== null && end <= start) return fault(form.endDate < form.startDate ? 'event-end-date' : 'event-end-time', end === start ? 'calendar.fault.endSame' : 'calendar.fault.endBefore');
  return null;
}

/** What is wrong with the repeat on the form's date, which must be a date. */
export function repeatFault(form: CalendarForm): FormFault | null {
  if (form.frequency === 'none') return null;
  if (!isCount(form.interval)) return fault('event-interval', 'calendar.fault.interval');
  if (form.frequency === 'WEEKLY' && form.days.length && !form.days.includes(WEEKDAYS[weekday(form.startDate)]!)) return fault('event-repeat-days', 'calendar.fault.days');
  if (form.repeatEnd === 'until' && !(isCalendarDate(form.untilDate) && form.untilDate >= form.startDate)) return fault('event-until', 'calendar.fault.until');
  if (form.repeatEnd === 'count' && !isCount(form.count)) return fault('event-count', 'calendar.fault.count');
  return null;
}

/** `occurrence`: a change to one date, which carries no repeat rule of its own. */
export function formFault(typed: CalendarForm, occurrence = false): FormFault | null {
  const form = withZones(typed);
  if (!form.summary.trim()) return fault('event-summary', 'calendar.fault.title');
  const found = timeFault(form) ?? (occurrence ? null : repeatFault(form));
  if (found) return found;
  const whole = fault('', 'calendar.invalid');
  try { return validCalendarValues(formValues(occurrence ? { ...form, frequency: 'none' } : form, '00'.repeat(16))) ? null : whole; }
  catch { return whole; }
}
