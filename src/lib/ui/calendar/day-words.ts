import { getLocale } from '../../paraglide/runtime.js';
import { isWallTime, type CalendarTime, type RecurrenceRule } from '../../core/calendar';
import { WEEKDAYS } from './form';
import { clockLabel } from '../log/format';
import { t, type MessageId } from '../t';

/** "Tuesday 29 December", with the year only when it is not this one. A plain calendar date, so formatted in UTC. */
export function dayWords(date: string, thisYear = new Date().getFullYear()): string {
  const value = new Date(`${date}T12:00:00Z`);
  if (!Number.isFinite(value.getTime())) return date;
  const part = (options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(getLocale(), { ...options, timeZone: 'UTC' }).format(value);
  const words = `${part({ weekday: 'long' })} ${part({ day: 'numeric', month: 'long' })}`;
  return value.getUTCFullYear() === thisYear ? words : `${words} ${part({ year: 'numeric' })}`;
}

/** "Tuesday 22 December, 5:00 pm to 6:00 pm", or without times for all-day dates. The zone is the caller's to say. */
export function whenWords(start: CalendarTime, end?: CalendarTime): string {
  const at = (time: CalendarTime): string => isWallTime(time) ? `${dayWords(time.date)}, ${clockLabel(time.time)}` : dayWords(time.date);
  const from = at(start);
  if (!end) return from;
  const to = isWallTime(end) && end.date === start.date ? clockLabel(end.time) : at(end);
  return to === from ? from : t('calendar.fromTo', { from, to });
}

const UNITS = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' } as const;
/** "Every week", "Every 2 weeks". */
export function repeatWords(rule: Pick<RecurrenceRule, 'freq' | 'interval'>): string {
  const unit = UNITS[rule.freq];
  return rule.interval === 1 ? t(`calendar.every.${unit}` as MessageId) : t(`calendar.every.${unit}s` as 'calendar.every.days', { count: String(rule.interval) });
}

/** A whole repeat rule, as the event's page says it: how often, then the weekdays, the last date or the number of times, where it has them. */
export function ruleWords(rule: RecurrenceRule): string {
  const day = new Intl.DateTimeFormat(getLocale(), { weekday: 'short', timeZone: 'UTC' });
  return [
    repeatWords(rule),
    ...(rule.byday?.length ? [rule.byday.map((d) => day.format(Date.UTC(2026, 9, 19 + WEEKDAYS.indexOf(d)))).join(', ')] : []),
    ...(rule.until ? [t('calendar.untilDate', { date: dayWords(rule.until) })] : []),
    ...(rule.count ? [t('calendar.repeatCount', { count: String(rule.count) })] : []),
  ].join(' · ');
}
