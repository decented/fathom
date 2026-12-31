import { addDays, daysBetween, instantToWall, wallToInstant, formatRRule, isWallTime, parseRRule, type CalendarEvent, type Weekday } from '../../core/calendar';
import type { MessageId } from '../t';
import type { CalendarValues } from './requests';

export const FREQUENCIES = ['none', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const;
/** The words for a reminder offset the form offers (minutes before the start); null for any other, which is shown as minutes. */
export const reminderKey = (minutes: number): MessageId | null => minutes === 0 ? 'calendar.reminder.start' : minutes === 15 ? 'calendar.reminder.quarter' : minutes === 60 ? 'calendar.reminder.hour' : minutes === 1440 ? 'calendar.reminder.day' : null;
export const WEEKDAYS: readonly Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
export interface CalendarForm {
  summary: string; description: string; location: string;
  allDay: boolean; startDate: string; startTime: string; zone: string;
  hasEnd: boolean; endDate: string; endTime: string; endZone: string;
  frequency: typeof FREQUENCIES[number]; interval: string; days: Weekday[];
  repeatEnd: 'never' | 'until' | 'count'; untilDate: string; count: string;
  participants: string[]; reminders: number[]; children: string[];
  status: 'confirmed' | 'cancelled';
  /** The named calendar's item id (spec 09 §14), or '' for the family calendar. A new event always starts in the family calendar. */
  calendar: string;
}
export function blankCalendarForm(date: string, zone: string): CalendarForm {
  return { summary:'', description:'', location:'', allDay:false, startDate:date, startTime:'09:00', zone, hasEnd:false, endDate:date, endTime:'10:00', endZone:zone,
    frequency:'none', interval:'1', days:[], repeatEnd:'never', untilDate:date, count:'10', participants:[], reminders:[60], children:[], status:'confirmed', calendar:'' };
}
export function calendarForm(event: CalendarEvent, children: readonly string[], zone: string): CalendarForm {
  const rule = event.rrule ? parseRRule(event.rrule) : null;
  return { ...blankCalendarForm(event.start.date, zone), summary:event.summary, description:event.description ?? '', location:event.location ?? '',
    allDay:!isWallTime(event.start), startTime:isWallTime(event.start) ? event.start.time : '09:00', zone:isWallTime(event.start) ? event.start.tz : zone,
    hasEnd:!!event.end, endDate:event.end?.date ?? event.start.date, endTime:event.end && isWallTime(event.end) ? event.end.time : '10:00', endZone:event.end && isWallTime(event.end) ? event.end.tz : isWallTime(event.start) ? event.start.tz : zone,
    frequency:rule?.freq ?? 'none', interval:String(rule?.interval ?? 1), days:[...rule?.byday ?? []], repeatEnd:rule?.until ? 'until' : rule?.count ? 'count' : 'never', untilDate:rule?.until ?? event.start.date, count:String(rule?.count ?? 10),
    participants:[...event.participants ?? []], reminders:[...event.reminders ?? [60]], children:[...children], status:event.status ?? 'confirmed' };
}
/**
 * Raw form strings survive drafts; numeric conversion happens only on an explicit save. `keepCalendar` says nothing about the calendar (an edit whose calendar the person did not
 * change, so one this device cannot read is never cleared by a save); otherwise the form's calendar is written, '' meaning the family calendar.
 */
export function formValues(form: CalendarForm, audience: string, keepCalendar = false): CalendarValues {
  const rrule = form.frequency === 'none' ? '' : formatRRule({ freq:form.frequency, interval:Number(form.interval), ...(form.frequency === 'WEEKLY' && form.days.length ? { byday:form.days } : {}), ...(form.repeatEnd === 'count' ? { count:Number(form.count) } : form.repeatEnd === 'until' ? { until:form.untilDate } : {}) });
  return { summary:form.summary, description:form.description, location:form.location,
    start:form.allDay ? { date:form.startDate } : { date:form.startDate, time:form.startTime, tz:form.zone },
    ...(form.hasEnd ? { end:form.allDay ? { date:form.endDate } : { date:form.endDate, time:form.endTime, tz:form.endZone } } : {}),
    rrule, participants:[...form.participants], reminders:[...form.reminders], status:form.status, audience, ...(keepCalendar ? {} : { calendar:form.calendar }) };
}
export function readCalendarForm(raw: unknown): CalendarForm | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  for (const key of ['summary','description','location','startDate','startTime','zone','endDate','endTime','endZone','interval','untilDate','count']) if (typeof f[key] !== 'string') return null;
  if (typeof f.allDay !== 'boolean' || typeof f.hasEnd !== 'boolean' || !FREQUENCIES.includes(f.frequency as CalendarForm['frequency']) || !['never','until','count'].includes(f.repeatEnd as string) || !['confirmed','cancelled'].includes(f.status as string)) return null;
  if (!Array.isArray(f.days) || !f.days.every((d) => WEEKDAYS.includes(d)) || !Array.isArray(f.participants) || !f.participants.every((p) => typeof p === 'string') || !Array.isArray(f.children) || !f.children.every((p) => typeof p === 'string') || !Array.isArray(f.reminders) || !f.reminders.every((r) => Number.isSafeInteger(r) && r >= 0)) return null;
  // A draft saved before named calendars has no calendar: it is in the family calendar. Anything but an item id or '' is not a calendar.
  if (f.calendar !== undefined && !(typeof f.calendar === 'string' && (f.calendar === '' || /^[0-9a-f]{32}$/.test(f.calendar)))) return null;
  return { ...structuredClone(raw) as CalendarForm, calendar: typeof f.calendar === 'string' ? f.calendar : '' };
}

/** Moving a start carries an explicitly chosen end by the same duration; raw invalid input remains editable. */
export function moveCalendarStart(form: CalendarForm, change: { date?: string; time?: string; zone?: string; allDay?: boolean }): CalendarForm {
  const next = { ...form, startDate:change.date ?? form.startDate, startTime:change.time ?? form.startTime, zone:change.zone ?? form.zone, allDay:change.allDay ?? form.allDay };
  if (!form.hasEnd) return next;
  try {
    if (form.allDay || next.allDay) next.endDate = addDays(form.endDate,daysBetween(form.startDate,next.startDate));
    else {
      const old = wallToInstant({date:form.startDate,time:form.startTime,tz:form.zone});
      const moved = wallToInstant({date:next.startDate,time:next.startTime,tz:next.zone});
      const end = wallToInstant({date:form.endDate,time:form.endTime,tz:form.endZone});
      if (old !== null && moved !== null && end !== null && end > old) { const shifted = instantToWall(end + moved - old,form.endZone); next.endDate = shifted.date; next.endTime = shifted.time; }
    }
  } catch { /* Incomplete dates/zones stay in the draft and are validated on save. */ }
  return next;
}

/** A review's form: what a post or a file gave, laid over what the form had. Where it gives a start and no end, the end the form had moves with the start. */
export function withCaptured(form: CalendarForm, fields: Partial<CalendarForm>): CalendarForm {
  const { startDate, startTime, zone, allDay } = fields;
  if (fields.hasEnd || !form.hasEnd || !startDate) return { ...form, ...fields };
  // A zone left blank is for the person to choose: the end is worked out in the one the form had.
  const moved = moveCalendarStart(form, { date: startDate, time: startTime || undefined, zone: zone || undefined, allDay });
  return { ...moved, ...fields };
}
