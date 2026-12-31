import { instantToWall, wallToInstant } from '../core/calendar/wall-time';
import type { Deadline } from './shared';

// Pure calendar helpers for the views. "Now" and the time zone are always parameters (M2 plan decision 1, spec 14 §2):
// nothing here reads the clock or the default zone.

/** The caller's "now" (whole seconds) and IANA time zone: what every date-relative view needs. */
export interface Clock {
  nowSec: number;
  tz: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat | null {
  const have = formatters.get(tz);
  if (have) return have;
  try {
    // An explicit timeZone every time: the default zone is never consulted.
    const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(tz, f);
    return f;
  } catch {
    return null;
  }
}

// 0001-01-02 and 9999-12-30, both 00:00 UTC: a day inside the years 0001..9999, so no zone's offset carries a wall date out of them.
const MIN_SEC = -62_135_510_400;
const MAX_SEC = 253_402_128_000;

/** Wall date `YYYY-MM-DD` and time `HH:MM` of an instant in `tz`; an unknown zone name falls back to `fallbackTz`, then UTC. Never throws: a signed
 * `created_at` can be any whole number (spec 05 §3), so an instant outside the years 0001..9999 shows as the nearest one inside (NaN as 0). */
export function localParts(sec: number, tz: string, fallbackTz = 'UTC'): { date: string; time: string } {
  const f = formatterFor(tz) ?? formatterFor(fallbackTz) ?? formatterFor('UTC')!;
  const get: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(Math.min(MAX_SEC, Math.max(MIN_SEC, sec || 0)) * 1000))) get[p.type] = p.value;
  return { date: `${get.year!.padStart(4, '0')}-${get.month}-${get.day}`, time: `${get.hour}:${get.minute}` };
}

/** The wall date of an instant in `tz`. */
export const dateIn = (sec: number, tz: string): string => localParts(sec, tz).date;

/** Timed deadlines use the viewer's calendar day for grouping and labels. Keep the stored values for editing,
 * date-only deadlines and times the local zone database cannot resolve. */
export function deadlineIn(deadline: Exclude<Deadline, { kind: 'none' }>, tz: string): { date: string; time?: string } {
  if (!deadline.tz || !deadline.time || deadline.tz === tz) return deadline;
  try {
    const instant = wallToInstant({ date: deadline.date, time: deadline.time, tz: deadline.tz });
    if (instant !== null) return instantToWall(instant, tz);
  } catch { /* An unavailable zone must not prevent Plan from opening. */ }
  return deadline;
}

/** Days since 1970-01-01 of a `YYYY-MM-DD` date (UTC arithmetic on a plain calendar date; no zone involved). */
export function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

/**
 * The last day (as a day number) of the calendar week that contains `date`; weeks start on `weekStartsOn`
 * (0 = Sunday .. 6 = Saturday; default Monday, the en-GB week).
 */
export function endOfWeek(date: string, weekStartsOn = 1): number {
  const dn = dayNumber(date);
  const dow = (((dn + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
  const lastDow = (weekStartsOn + 6) % 7;
  return dn + ((lastDow - dow + 7) % 7);
}

export const monthOf = (date: string): string => date.slice(0, 7);
