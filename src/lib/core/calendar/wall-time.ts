import type { CalendarTime, WallTime } from './types';

const DAY_MS = 86_400_000;
// UTC endpoints of the supported Gregorian years 0001..9999 (inclusive milliseconds).
const MIN_INSTANT = -62_135_596_800_000;
const MAX_INSTANT = 253_402_300_799_999;

function supportedInstant(value: number): boolean {
  return Number.isFinite(value) && value >= MIN_INSTANT && value <= MAX_INSTANT;
}

export function isWallTime(value: CalendarTime): value is WallTime {
  return 'time' in value;
}

export function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function assertDate(date: string): void {
  if (!isCalendarDate(date)) throw new RangeError(`Invalid calendar date: ${date}`);
}

export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || year < 1 || year > 9999 || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError('Year/month outside the supported calendar');
  }
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Numeric UTC calendar representation, used only for civil arithmetic. */
export function dateNumber(date: string): number {
  assertDate(date);
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const value = new Date(0);
  value.setUTCFullYear(year, month - 1, day);
  value.setUTCHours(0, 0, 0, 0);
  return value.getTime();
}

export function dateFromNumber(value: number): string {
  const date = new Date(value).toISOString().slice(0, 10);
  assertDate(date);
  return date;
}

export function addDays(date: string, days: number): string {
  if (!Number.isSafeInteger(days)) throw new RangeError('Days must be an integer');
  return dateFromNumber(dateNumber(date) + days * DAY_MS);
}

/** The day after `date`, or `date` itself on the last supported one: an exclusive end past 9999-12-31 cannot be written. */
export function dayAfter(date: string): string {
  return date === '9999-12-31' ? date : addDays(date, 1);
}

export function daysBetween(from: string, to: string): number {
  return (dateNumber(to) - dateNumber(from)) / DAY_MS;
}

/** Monday = 0, Sunday = 6, matching RRULE's default Monday week start. */
export function weekday(date: string): number {
  return (new Date(dateNumber(date)).getUTCDay() + 6) % 7;
}

export function addYearsClamped(date: string, years: number): string {
  assertDate(date);
  if (!Number.isSafeInteger(years)) throw new RangeError('Years must be an integer');
  const year = Number(date.slice(0, 4)) + years;
  const month = Number(date.slice(5, 7));
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(Number(date.slice(8)), daysInMonth(year, month))).padStart(2, '0')}`;
}

export function assertTime(value: CalendarTime): void {
  assertDate(value.date);
  if (!isWallTime(value)) {
    if ('tz' in value) throw new RangeError('All-day dates have no time zone');
    return;
  }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)) throw new RangeError('Invalid wall time');
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(value.tz)) throw new RangeError('Invalid time-zone identifier');
}

/** One formatter per zone (review R9-13: a projection converts thousands of times). Bounded, since zone names come from facts; a zone the runtime refuses throws and is not kept. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  const have = formatters.get(tz);
  if (have) return have;
  const made = new Intl.DateTimeFormat('en-GB-u-ca-gregory-nu-latn', {
    timeZone: tz, era: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  if (formatters.size >= 64) formatters.clear();
  formatters.set(tz, made);
  return made;
}

/**
 * The parts of an instant in a zone, kept (at most 8,192 in all, whatever the zones): a pure function, so keeping them changes nothing but the cost. `wallToInstant`
 * samples a wall time's offsets at whole twelve-hour steps from it, so the days of a series share most of their samples: a window of a daily series converts about half
 * as often.
 */
const partsKept = new Map<Intl.DateTimeFormat, Map<number, Readonly<Record<string, string>>>>();
let partsCount = 0;
function formattedParts(value: number, format: Intl.DateTimeFormat): Readonly<Record<string, string>> {
  let kept = partsKept.get(format);
  const have = kept?.get(value);
  if (have) return have;
  const made = Object.fromEntries(format.formatToParts(value).map((part) => [part.type, part.value]));
  if (partsCount >= 8_192) { partsKept.clear(); partsCount = 0; kept = undefined; }
  if (!kept) { kept = new Map(); partsKept.set(format, kept); }
  kept.set(value, made);
  partsCount++;
  return made;
}

export function instantToWall(instant: number, tz: string): WallTime {
  if (!supportedInstant(instant)) throw new RangeError('Calendar instant outside supported years 0001..9999');
  const parts = formattedParts(instant, formatter(tz));
  if (parts.era !== 'AD') throw new RangeError('Calendar wall date outside supported years 0001..9999');
  const result = { date: `${parts.year!.padStart(4, '0')}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, tz };
  assertTime(result);
  return result;
}

/** RFC 5545: a fold uses its first occurrence. Gaps return null so recurring gaps can be skipped.
 * Uses the runtime's IANA database only for display/expansion, never fact acceptance. */
export function wallToInstant(value: WallTime): number | null {
  assertTime(value);
  const format = formatter(value.tz);
  const naive = dateNumber(value.date) + Number(value.time.slice(0, 2)) * 3_600_000 + Number(value.time.slice(3)) * 60_000;
  const offsets = new Set<number>();
  // Offsets on either side of a transition, including whole-day date-line changes.
  for (const hours of [-36, -12, 0, 12, 36]) {
    const sampled = naive + hours * 3_600_000;
    if (!supportedInstant(sampled)) continue;
    const p = formattedParts(sampled, format);
    // Offset probes may cross the supported local dates while the requested
    // wall time and its actual candidate remain valid.
    if (p.era !== 'AD' || Number(p.year) > 9999) continue;
    const local = dateNumber(`${p.year!.padStart(4, '0')}-${p.month}-${p.day}`) + Number(p.hour) * 3_600_000 + Number(p.minute) * 60_000 + Number(p.second) * 1000;
    offsets.add(local - sampled);
  }
  const matches: number[] = [];
  let outsideRange = false;
  for (const offset of offsets) {
    const candidate = naive - offset;
    if (!supportedInstant(candidate)) { outsideRange = true; continue; }
    const p = formattedParts(candidate, format);
    if (p.era === 'AD' && `${p.year!.padStart(4, '0')}-${p.month}-${p.day}` === value.date && `${p.hour}:${p.minute}` === value.time && p.second === '00') matches.push(candidate);
  }
  if (matches.length === 0 && outsideRange) throw new RangeError('Calendar instant outside supported years 0001..9999');
  return matches.length === 0 ? null : Math.min(...matches);
}

/**
 * Whether a wall time exists (a DST gap skips it), for walking a long series cheaply. `hint.offsets` (local minus UTC, ms) seen at other dates of the zone are tried
 * first, the one that last matched leading: one conversion each, against up to seven for `wallToInstant`. `hint.work` counts the conversions, so a caller can bound them.
 * At most four offsets are kept.
 */
export function wallTimeExists(value: WallTime, hint: { offsets?: number[]; work: number }): boolean {
  assertTime(value);
  const naive = dateNumber(value.date) + Number(value.time.slice(0, 2)) * 3_600_000 + Number(value.time.slice(3)) * 60_000;
  for (const offset of hint.offsets ?? []) {
    if (!supportedInstant(naive - offset)) continue;
    hint.work += 1;
    const p = formattedParts(naive - offset, formatter(value.tz));
    if (p.era === 'AD' && `${p.year!.padStart(4, '0')}-${p.month}-${p.day}` === value.date && `${p.hour}:${p.minute}` === value.time && p.second === '00') {
      // The offset that matched is tried first next time: a series' days keep one offset for months.
      if (hint.offsets![0] !== offset) hint.offsets = [offset, ...hint.offsets!.filter((o) => o !== offset)];
      return true;
    }
  }
  hint.work += 7;
  const at = wallToInstant(value);
  if (at !== null) hint.offsets = [naive - at, ...(hint.offsets ?? []).filter((o) => o !== naive - at)].slice(0, 4);
  return at !== null;
}

/** Civil arithmetic, preserving the stored zone and ignoring any intervening offset change. */
export function addWallMinutes(value: WallTime, minutes: number): WallTime {
  assertTime(value);
  if (!Number.isSafeInteger(minutes)) throw new RangeError('Minutes must be an integer');
  const naive = dateNumber(value.date) + (Number(value.time.slice(0, 2)) * 60 + Number(value.time.slice(3)) + minutes) * 60_000;
  const result = { date: dateFromNumber(naive), time: new Date(naive).toISOString().slice(11, 16), tz: value.tz };
  assertTime(result);
  return result;
}
