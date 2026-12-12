import { getLocale } from '../../paraglide/runtime.js';

// Dates for display (spec 13: the language is the person's; en-GB only in M2). `YYYY-MM-DD` is a plain calendar date, so it is
// formatted in UTC and no time zone shifts it.

function dateOf(date: string): Date | null {
  const [y, m, d] = date.split('-').map(Number);
  return y && m && d ? new Date(Date.UTC(y, m - 1, d)) : null;
}

/** "Tuesday 14 October 2026". Falls back to the text itself when it is not a date. */
export function longDate(date: string): string {
  const d = dateOf(date);
  return d ? d.toLocaleDateString(getLocale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : date;
}

/** The day before `date` (both `YYYY-MM-DD`). */
export function dayBefore(date: string): string {
  const d = dateOf(date);
  if (!d) return date;
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** A weekday and date without the year; civic dates are formatted independently of the machine's zone. */
export function dayHeading(date: string): string {
  const d = dateOf(date);
  if (!d) return date;
  const weekday = d.toLocaleDateString(getLocale(), { weekday: 'long', timeZone: 'UTC' });
  const day = d.toLocaleDateString(getLocale(), { day: 'numeric', month: 'long', timeZone: 'UTC' });
  return `${weekday}, ${day}`;
}

/** Localised hour and minute for a wall-clock reading, independent of the system's current zone. */
export function clockLabel(time: string, compact = false): string {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return time;
  const d = new Date(Date.UTC(2000, 0, 1, hour, minute));
  return d.toLocaleTimeString(getLocale(), { hour: 'numeric', minute: compact && minute === 0 ? undefined : '2-digit', hour12: true, timeZone: 'UTC' });
}

export function weekdayName(date: string): string {
  const d = dateOf(date);
  return d?.toLocaleDateString(getLocale(), { weekday: 'long', timeZone: 'UTC' }) ?? date;
}

/** Monday is index zero in a calendar recurrence rule. Use one known Monday in UTC for the label. */
export function weekdayLabel(index: number, length: 'short' | 'long'): string {
  return new Intl.DateTimeFormat(getLocale(), { weekday: length, timeZone: 'UTC' }).format(Date.UTC(2026, 9, 19 + index));
}
