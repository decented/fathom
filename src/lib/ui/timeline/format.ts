import { getLocale } from '../../paraglide/runtime.js';

// Dates for the timeline (spec 13: the language is the person's; en-GB only in M2). `YYYY-MM-DD` and `YYYY-MM` are plain calendar values,
// so they are formatted in UTC and no time zone shifts them.

function utc(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

/** "October 2026" from `YYYY-MM`; the text itself when it is not a month. */
export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return y && m ? utc(y, m, 1).toLocaleDateString(getLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }) : month;
}

/** "Tue 14 Oct" from `YYYY-MM-DD`; the text itself when it is not a date. */
export function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return y && m && d ? utc(y, m, d).toLocaleDateString(getLocale(), { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) : date;
}
