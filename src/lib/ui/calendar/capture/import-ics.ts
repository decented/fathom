import {
  addDays,
  assertTime,
  instantToWall,
  isCalendarDate,
  isWallTime,
  parseRRule,
  wallToInstant,
  weekday,
  type CalendarTime,
} from '../../../core/calendar';
import { WEEKDAYS } from '../form';
import type { CaptureFields } from './post';

export const MAX_ICS = 512 * 1024;
interface Property {
  value: string;
  params: Map<string, string>;
}
function refuse(): never {
  throw new RangeError('Unsupported calendar file');
}
function repeatRefused(): never {
  throw new RangeError('Unsupported repeat');
}
/** Where `mark` first stands outside a double-quoted parameter value (RFC 5545 §3.2 allows `:`, `;` and `,` inside one), or -1. */
function outsideQuotes(line: string, mark: string, from = 0): number {
  let quoted = false;
  for (let i = from; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (!quoted && line[i] === mark) return i;
  }
  return -1;
}
function parameters(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (let at = outsideQuotes(text, ';'); at >= 0; at = outsideQuotes(text, ';', from)) {
    out.push(text.slice(from, at));
    from = at + 1;
  }
  return [...out, text.slice(from)];
}
/** Outlook names zones in its own words ("GMT Standard Time"), which no IANA database knows. */
function knownZone(tz: string): boolean {
  try {
    instantToWall(0, tz);
    return true;
  } catch {
    return false;
  }
}
const unescape = (s: string) => s.replace(/\\([nN,;\\])/gu, (_, c: string) => (c.toLowerCase() === 'n' ? '\n' : c));
/** A time whose zone name is unknown comes back with a blank zone, for the guardian to choose in the review: an offset is never guessed. */
function endpoint(prop: Property, zone: string): CalendarTime {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/u.exec(prop.value);
  if (!m) return refuse();
  const date = m[1] + '-' + m[2] + '-' + m[3];
  if (!isCalendarDate(date)) return refuse();
  const type = prop.params.get('VALUE');
  const tz = prop.params.get('TZID');
  if (!m[4]) {
    if ((type && type !== 'DATE') || tz) return refuse();
    return { date };
  }
  if ((type && type !== 'DATE-TIME') || m[6] !== '00' || (m[7] && tz)) return refuse();
  const named = m[7] ? 'UTC' : (tz ?? zone);
  const known = knownZone(named);
  const time = { date, time: m[4] + ':' + m[5], tz: known ? named : '' };
  assertTime({ ...time, tz: known ? named : 'UTC' });
  if (known && wallToInstant(time) === null) return refuse();
  return time;
}
function repeat(raw: string, start: CalendarTime): CaptureFields {
  const parts = new Map<string, string>();
  for (const piece of raw.toUpperCase().split(';')) {
    const [key, value, extra] = piece.split('=');
    if (!key || !value || extra !== undefined || parts.has(key)) return repeatRefused();
    parts.set(key, value);
  }
  // Remove only filters that select exactly the dates the base rule already produces.
  const freq = parts.get('FREQ');
  const interval = parts.get('INTERVAL') ?? '1';
  const weekStart = parts.get('WKST');
  const startDay = WEEKDAYS[weekday(start.date)];
  // The week start only decides which days share a week, so it changes nothing for a weekly rule on the start's own weekday alone.
  const oneDay = !parts.has('BYDAY') || parts.get('BYDAY') === startDay;
  if (weekStart === 'MO' || (WEEKDAYS.some((day) => day === weekStart) && (freq !== 'WEEKLY' || interval === '1' || oneDay))) {
    parts.delete('WKST');
  }
  const sameMonthDay = parts.get('BYMONTHDAY') === String(Number(start.date.slice(8)));
  const sameMonth = parts.get('BYMONTH') === String(Number(start.date.slice(5, 7)));
  if (freq === 'MONTHLY' && sameMonthDay) parts.delete('BYMONTHDAY');
  if (freq === 'YEARLY' && sameMonth) {
    parts.delete('BYMONTH');
    if (sameMonthDay) parts.delete('BYMONTHDAY');
  } else if (freq === 'YEARLY' && !parts.has('BYMONTH') && sameMonthDay && interval === '1') {
    // Without BYMONTH this yields the named day every month of each selected year.
    parts.set('FREQ', 'MONTHLY');
    parts.delete('BYMONTHDAY');
  }
  if (freq === 'WEEKLY' && parts.get('BYDAY') === startDay) parts.delete('BYDAY');
  const until = parts.get('UNTIL');
  let untilUnknown = false;
  if (until?.includes('T')) {
    if (!('tz' in start) || !/^\d{8}T\d{6}Z$/u.test(until)) return repeatRefused();
    const limit = Date.parse(until.replace(/^(....)(..)(..)T(..)(..)(..)Z$/u, '$1-$2-$3T$4:$5:$6Z'));
    if (!Number.isFinite(limit)) return repeatRefused();
    if (start.tz === '') {
      // The last date depends on the zone, so it is left blank for the guardian with the zone.
      if (parts.has('COUNT')) return repeatRefused();
      untilUnknown = true;
      parts.delete('UNTIL');
    } else {
      const local = instantToWall(limit, start.tz);
      // Whether that day's occurrence is within the limit is a question of instants: where the clocks go back, a later time can read earlier.
      const last = wallToInstant({ date: local.date, time: start.time, tz: start.tz });
      const past = last === null ? local.time < start.time : last > limit;
      parts.set('UNTIL', past ? addDays(local.date, -1) : local.date);
    }
  }
  try {
    const rule = parseRRule([...parts].map(([k, v]) => k + '=' + v).join(';'));
    return {
      frequency: rule.freq,
      interval: String(rule.interval),
      days: [...(rule.byday ?? [])],
      repeatEnd: rule.until || untilUnknown ? 'until' : rule.count ? 'count' : 'never',
      ...(rule.until ? { untilDate: rule.until } : untilUnknown ? { untilDate: '' } : {}),
      ...(rule.count ? { count: String(rule.count) } : {}),
    };
  } catch {
    return repeatRefused();
  }
}

/** The review's repeat fields for a stored rule (a followed private calendar's series, spec 09 B.8), or none when the review cannot show that repeat. */
export function repeatFields(rule: string, start: CalendarTime): CaptureFields {
  try { return repeat(rule, start); } catch { return {}; }
}

/** Day and week units are civil. Hours and minutes are elapsed time after the civil shift. */
function durationEnd(start: CalendarTime, value: string): CalendarTime {
  const match = /^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/u.exec(value);
  if (!match || value.endsWith('T')) return refuse();
  const days = Number(match[1] ?? 0) * 7 + Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0) * 3600 + Number(match[4] ?? 0) * 60 + Number(match[5] ?? 0);
  if (!Number.isSafeInteger(seconds) || seconds % 60 !== 0 || (!seconds && !days)) return refuse();
  const date = addDays(start.date, days);
  if (!isWallTime(start)) return seconds === 0 ? { date } : refuse();
  // Elapsed hours need the zone (its clocks may change on the way), so without one the end is left blank.
  if (start.tz === '') return seconds === 0 ? { ...start, date } : { date: '', time: '', tz: '' };
  const shifted = wallToInstant({ ...start, date });
  if (shifted === null) return refuse();
  const instant = shifted + seconds * 1000;
  const end = instantToWall(instant, start.tz);
  // A second fold instant needs an unambiguous end zone in the editable form.
  return wallToInstant(end) === instant ? end : instantToWall(instant, 'UTC');
}

function event(props: Map<string, Property>, zone: string): CaptureFields {
  const startProp = props.get('DTSTART');
  if (!startProp) return refuse();
  const start = endpoint(startProp, zone);
  const endProp = props.get('DTEND');
  const duration = props.get('DURATION');
  if (endProp && duration) return refuse();
  const end = endProp ? endpoint(endProp, zone) : duration ? durationEnd(start, duration.value) : undefined;
  if (end && isWallTime(start) !== isWallTime(end)) return refuse();
  const f: CaptureFields = {
    summary: unescape(props.get('SUMMARY')?.value ?? ''),
    startDate: start.date,
    allDay: !('time' in start),
  };
  if ('time' in start) Object.assign(f, { startTime: start.time, zone: start.tz, ...(start.tz === '' ? { endZone: '' } : {}) });
  if (end) {
    if (isWallTime(end) && isWallTime(start)) {
      // Without both zones the order cannot be told here; saving the review checks it.
      if (start.tz !== '' && end.tz !== '' && wallToInstant(end)! <= wallToInstant(start)!) return refuse();
      Object.assign(f, { hasEnd: true, endDate: end.date, endTime: end.time, endZone: end.tz });
    } else {
      if (end.date <= start.date) return refuse();
      Object.assign(f, { hasEnd: true, endDate: addDays(end.date, -1) });
    }
  }
  if (props.has('LOCATION')) f.location = unescape(props.get('LOCATION')!.value);
  const notes = [unescape(props.get('DESCRIPTION')?.value ?? ''), props.get('URL')?.value].filter(Boolean);
  if (notes.length) f.description = notes.join('\n');
  if (props.has('RRULE')) Object.assign(f, repeat(props.get('RRULE')!.value, start));
  return f;
}

/** Read direct VEVENT properties only. Alarms, external attachments and invitations are never executed. */
export function readIcs(input: string, zone: string): CaptureFields[] {
  if (input.length > MAX_ICS) return refuse();
  const stack: string[] = [],
    result: CaptureFields[] = [];
  let props = new Map<string, Property>(),
    complete = false;
  const kept = new Set(['SUMMARY', 'DESCRIPTION', 'LOCATION', 'URL', 'DTSTART', 'DTEND', 'DURATION', 'RRULE']);
  for (const line of input
    .replace(/^\uFEFF/u, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/\n[ \t]/gu, '')
    .split('\n')) {
    if (!line.trim()) continue;
    if (line.indexOf(':') < 1 || complete) return refuse();
    // A quote left open only matters in a line this reads: another one is passed over as before.
    const whole = outsideQuotes(line, ':');
    const colon = whole < 0 ? line.indexOf(':') : whole;
    const [rawKey, ...params] = parameters(line.slice(0, colon));
    const key = rawKey!.toUpperCase(),
      value = line.slice(colon + 1);
    if (key === 'BEGIN') {
      const kind = value.toUpperCase();
      if (
        (!stack.length && kind !== 'VCALENDAR') ||
        (kind === 'VEVENT' && stack.join('/') !== 'VCALENDAR') ||
        stack.length > 12
      )
        return refuse();
      stack.push(kind);
      if (kind === 'VEVENT') props = new Map();
    } else if (key === 'END') {
      if (stack.pop() !== value.toUpperCase()) return refuse();
      if (value.toUpperCase() === 'VEVENT') {
        if (result.length >= 100) return refuse();
        result.push(event(props, zone));
      }
      if (!stack.length) complete = true;
    } else if (!stack.length) return refuse();
    else if (stack.join('/') === 'VCALENDAR/VEVENT') {
      if (['RDATE', 'EXDATE', 'EXRULE', 'RECURRENCE-ID'].includes(key)) return repeatRefused();
      if (key === 'STATUS' && value.toUpperCase() !== 'CONFIRMED') return refuse();
      if (!kept.has(key)) continue;
      if (props.has(key) || whole < 0) return refuse();
      const values = new Map<string, string>();
      for (const p of params) {
        const eq = p.indexOf('=');
        if (eq < 1) return refuse();
        const name = p.slice(0, eq).toUpperCase();
        if (values.has(name) || name === 'ENCODING') return refuse();
        values.set(name, p.slice(eq + 1).replace(/^"(.*)"$/u, '$1'));
      }
      props.set(key, { value, params: values });
    } else if (
      stack.join('/') === 'VCALENDAR' &&
      key === 'METHOD' &&
      !['PUBLISH', 'REQUEST'].includes(value.toUpperCase())
    )
      return refuse();
  }
  if (!complete || !result.length) return refuse();
  return result;
}
