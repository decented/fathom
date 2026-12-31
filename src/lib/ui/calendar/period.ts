import { getLocale } from '../../paraglide/runtime.js';
import { addDays, dateNumber, weekday } from '../../core/calendar';
import { t } from '../t';

/** How many rows a day of the month shows before the rest are counted. */
export const MONTH_ROWS = 4;

/** The first `limit` rows of a day, the calendar's own before the followed ones, and how many are left. */
export function capRows<R, L>(rows: readonly R[], layer: readonly L[], limit = MONTH_ROWS): { rows: R[]; layer: L[]; more: number } {
  const own = rows.slice(0, limit), others = layer.slice(0, limit - own.length);
  return { rows: own, layer: others, more: rows.length - own.length + layer.length - others.length };
}

/** "21 to 27 December 2026": the days the week holding `date` covers. `weekStartsOn`: Sunday 0, Monday 1. */
export function weekTitle(date: string, weekStartsOn: number): string {
  const from = addDays(date, -((weekday(date) + 1 - weekStartsOn + 7) % 7)), to = addDays(from, 6);
  const words = (day: string, options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(getLocale(), { ...options, timeZone: 'UTC' }).format(dateNumber(day));
  const whole: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric' };
  const first = from.slice(0, 7) === to.slice(0, 7) ? words(from, { day: 'numeric' })
    : from.slice(0, 4) === to.slice(0, 4) ? words(from, { day: 'numeric', month: 'long' }) : words(from, whole);
  return t('calendar.fromTo', { from: first, to: words(to, whole) });
}
