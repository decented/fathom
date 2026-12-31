import type { CalendarEvent, CalendarRange, CalendarTime, EventFields, EventOverride, ExpansionOptions, Occurrence, RecurrenceRule, WalkAllowance, WallTime, Weekday } from './types';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { addDays, addYearsClamped, assertDate, assertTime, daysBetween, daysInMonth, instantToWall, isWallTime, isCalendarDate, wallTimeExists, wallToInstant, weekday } from './wall-time';

const WEEKDAYS: readonly Weekday[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const MAX_INTEGER = 2_147_483_647;

function positiveInteger(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > MAX_INTEGER) throw new RangeError('RRULE integer must be in 1..2147483647');
  return Number(value);
}

/** Strict supported v1 subset. Unsupported or duplicate properties never silently simplify. */
export function parseRRule(text: string): RecurrenceRule {
  const fields = new Map<string, string>();
  for (const part of text.split(';')) {
    const pair = part.split('=');
    if (pair.length !== 2 || !pair[0] || !pair[1] || fields.has(pair[0])) throw new RangeError('Invalid or duplicate RRULE part');
    if (!['FREQ', 'INTERVAL', 'BYDAY', 'COUNT', 'UNTIL'].includes(pair[0])) throw new RangeError(`Unsupported RRULE part: ${pair[0]}`);
    fields.set(pair[0], pair[1]);
  }
  const freq = fields.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') throw new RangeError('Unsupported RRULE frequency');
  const interval = positiveInteger(fields.get('INTERVAL') ?? '1');
  if (fields.has('COUNT') && fields.has('UNTIL')) throw new RangeError('COUNT and UNTIL are mutually exclusive');
  let byday: Weekday[] | undefined;
  const rawDays = fields.get('BYDAY');
  if (rawDays !== undefined) {
    if (freq !== 'WEEKLY') throw new RangeError('BYDAY is supported only for weekly repeats');
    const values = rawDays.split(',');
    if (values.some((day) => !WEEKDAYS.includes(day as Weekday)) || new Set(values).size !== values.length) throw new RangeError('Invalid or duplicate BYDAY');
    byday = WEEKDAYS.filter((day) => values.includes(day));
  }
  const count = fields.has('COUNT') ? positiveInteger(fields.get('COUNT')!) : undefined;
  let until = fields.get('UNTIL');
  if (until !== undefined) {
    if (/^\d{8}$/.test(until)) until = `${until.slice(0, 4)}-${until.slice(4, 6)}-${until.slice(6)}`;
    assertDate(until);
  }
  return { freq, interval, ...(byday ? { byday } : {}), ...(count !== undefined ? { count } : {}), ...(until ? { until } : {}) };
}

export function formatRRule(rule: RecurrenceRule): string {
  const raw = [`FREQ=${rule.freq}`, `INTERVAL=${rule.interval}`];
  if (rule.byday !== undefined) raw.push(`BYDAY=${rule.byday.join(',')}`);
  if (rule.count !== undefined) raw.push(`COUNT=${rule.count}`);
  if (rule.until !== undefined) raw.push(`UNTIL=${rule.until.replaceAll('-', '')}`);
  const checked = parseRRule(raw.join(';'));
  const result = [`FREQ=${checked.freq}`, `INTERVAL=${checked.interval}`];
  if (checked.byday) result.push(`BYDAY=${checked.byday.join(',')}`);
  if (checked.count !== undefined) result.push(`COUNT=${checked.count}`);
  if (checked.until) result.push(`UNTIL=${checked.until.replaceAll('-', '')}`);
  return result.join(';');
}

function validateFields(event: EventFields): number {
  if (typeof event.summary !== 'string' || event.summary.length === 0) throw new RangeError('An event needs a summary');
  assertTime(event.start);
  if (event.status !== undefined && event.status !== 'confirmed' && event.status !== 'cancelled') throw new RangeError('Invalid event status');
  if (event.reminders?.some((n) => !Number.isSafeInteger(n) || n < 0 || n > MAX_INTEGER)) throw new RangeError('Invalid reminder offset');
  if (event.end) {
    assertTime(event.end);
    if (isWallTime(event.start) !== isWallTime(event.end)) throw new RangeError('Start and end must have the same shape');
  }
  return eventDuration(event);
}

/** Civil day span for all-day events; elapsed milliseconds for timed ones. */
function eventDuration(event: EventFields): number {
  if (!isWallTime(event.start)) {
    const span = event.end ? daysBetween(event.start.date, event.end.date) : 0;
    if (span < 0) throw new RangeError('All-day end precedes start');
    return span;
  }
  const start = wallToInstant(event.start);
  if (start === null) throw new RangeError('Event starts in a nonexistent local time');
  if (!event.end) return 3_600_000;
  if (!isWallTime(event.end)) throw new RangeError('Timed end required');
  const end = wallToInstant(event.end);
  if (end === null || end <= start) throw new RangeError('Timed end must exist and follow start');
  return end - start;
}

/** The checks of `validateCalendarEvent`, uncached; returns the event's duration (see `eventDuration`). */
function checkCalendarEvent(event: CalendarEvent): number {
  if (typeof event.eventId !== 'string' || event.eventId.length === 0) throw new RangeError('An event needs a stable id');
  const duration = validateFields(event);
  const rule = event.rrule === undefined ? undefined : parseRRule(event.rrule);
  if (rule?.byday && !rule.byday.includes(WEEKDAYS[weekday(event.start.date)]!)) throw new RangeError('Weekly BYDAY must include DTSTART weekday');
  if (rule?.until && rule.until < event.start.date) throw new RangeError('UNTIL precedes DTSTART');
  if (event.overrides?.length && !rule) throw new RangeError('Overrides require a repeating event');
  const seen = new Set<string>();
  for (const override of event.overrides ?? []) {
    assertDate(override.recurrenceId);
    if (seen.has(override.recurrenceId)) throw new RangeError('Duplicate recurrence override');
    seen.add(override.recurrenceId);
    if (override.start && isWallTime(override.start) !== isWallTime(event.start)) throw new RangeError('Overrides preserve all-day/timed shape');
    const resolved = applyOverride(event, override.recurrenceId, override);
    // An inherited end can be the second fold occurrence, which plain wall fields cannot encode.
    // Explicitly edited ends are interpreted using the normal first-fold policy.
    validateFields({ ...resolved, end: override.end });
  }
  return duration;
}

/**
 * What one event's content settles, worked out once and kept per content (the screens draw the same events on every render; a followed entry's 64 overrides cost
 * several zone conversions each to check). `overrides` is filled in when first needed. Nothing here depends on a clock or on the caller's limits.
 */
interface Facts {
  readonly error?: unknown;
  readonly duration: number;
  /**
   * Whether each override names an occurrence: the error to throw if one names none, else the overrides whose place is past `EXPAND_REACH` (cannot be told), and those
   * whose place a walk allowance cut short (`pending`, with their candidate index): told on a later call, when there is allowance left or none is given.
   */
  overrides?: { error?: RangeError; readonly unknown: Set<string>; readonly pending: Map<string, number> };
  /** The overrides that no longer fit the event (see `lapsedOverrides`), and those a walk allowance cut short, with their candidate index, told on a later call. */
  lapsed?: { readonly ids: Set<string>; readonly pending: Map<string, number> };
}
/**
 * Facts kept, most recently used last. The working set is every event a screen checks on a render: the family's own, up to 1,024 copies (`COPIES_MAX`) and up to
 * 20 x 256 private-calendar entries, so the bound sits above it (a cache smaller than the set it cycles through keeps nothing). The key is the content, or a digest
 * of it past `FACTS_KEY_INLINE`, so the bound is on entries of a bounded size, whatever an entry holds.
 */
const FACTS_MAX = 8_192;
/** Walks kept (see `walkOf`). */
const WALKS_MAX = 8_192;
/**
 * How many facts and walks are kept: `FACTS_MAX` and `WALKS_MAX`. Nothing in the app changes these; a test cuts them down to a few entries to show that no answer
 * depends on what happens to be kept.
 */
export const CACHE_LIMITS = { facts: FACTS_MAX, walks: WALKS_MAX };
/** Content up to this many characters is kept as its own key: at most 4 MiB of keys in all. */
const FACTS_KEY_INLINE = 512;
const factsKept = new Map<string, Facts>();
/** A bounded map kept in order of use: a hit moves to the back, and the front goes when full. */
function recall<V>(map: Map<string, V>, key: string): V | undefined {
  const have = map.get(key);
  if (have !== undefined) { map.delete(key); map.set(key, have); }
  return have;
}
function remember<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  while (map.size >= Math.max(1, max)) map.delete(map.keys().next().value!);
  map.set(key, value);
}
/** Whether a field or element anywhere in `value` is set to `undefined` (which plain JSON drops, or writes as null in an array). */
function holdsUndefined(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  for (const item of Array.isArray(value) ? value : Object.values(value)) if (item === undefined || holdsUndefined(item)) return true;
  return false;
}
/**
 * An event's content as a key: its JSON, or, when a field in it is set to `undefined`, a JSON that keeps such a field (as `"u"`, every string marked `"s…"` so no
 * value can stand for it) under its own prefix. The two differ: `{ summary: undefined }` in an override takes the summary away, which is invalid, where leaving
 * `summary` out keeps the series' own. Plain JSON stays the usual case (a replacer function would make every key about half as slow again).
 */
function contentKey(event: CalendarEvent): [string, string] {
  if (!holdsUndefined(event)) return ['j', JSON.stringify(event)];
  return ['k', JSON.stringify(event, (_key, value: unknown) => (value === undefined ? 'u' : typeof value === 'string' ? `s${value}` : value))];
}
function factsOf(event: CalendarEvent): Facts {
  let key: string | null = null;
  try {
    const [kind, json] = contentKey(event);
    // A small event is its own key (hashing would cost more than it saves); a larger one (a private entry may be 16 KiB) is keyed by its digest.
    key = json.length <= FACTS_KEY_INLINE ? `${kind}${json}` : `${kind === 'j' ? 'h' : 'g'}${bytesToHex(sha256(utf8ToBytes(json)))}`;
  } catch { /* not kept */ }
  const have = key === null ? undefined : recall(factsKept, key);
  if (have) return have;
  let made: Facts;
  try { made = { duration: checkCalendarEvent(event) }; } catch (error) { made = { error, duration: 0 }; }
  if (key !== null) remember(factsKept, key, made, CACHE_LIMITS.facts);
  return made;
}

/** Throws unless the event is valid: its times, repeat and every override. The verdict is kept per content. */
export function validateCalendarEvent(event: CalendarEvent): void {
  const facts = factsOf(event);
  if ('error' in facts) throw facts.error;
}

function eventOnDate(event: CalendarEvent, date: string, duration = eventDuration(event), at?: number): EventFields & { end: CalendarTime } {
  const start = { ...event.start, date };
  let end: CalendarTime;
  // Preserve the authored endpoint, including its independent zone, on DTSTART.
  // Later occurrences keep elapsed duration and project their end in the start zone.
  if (date === event.start.date && event.end) end = event.end;
  else if (isWallTime(start)) {
    const instant = at ?? wallToInstant(start);
    if (instant === null) throw new RangeError('Occurrence starts in a nonexistent local time');
    end = instantToWall(instant + duration, start.tz);
  } else end = { date: addDays(date, duration) };
  return { summary: event.summary, ...(event.description !== undefined ? { description: event.description } : {}), ...(event.location !== undefined ? { location: event.location } : {}), ...(event.participants ? { participants: event.participants } : {}), ...(event.reminders ? { reminders: event.reminders } : {}), start, end, status: event.status ?? 'confirmed' };
}

function applyOverride(event: CalendarEvent, date: string, override?: EventOverride, duration = eventDuration(event)): EventFields & { end: CalendarTime } {
  const base = eventOnDate(event, date, duration);
  if (!override) return base;
  const { recurrenceId: _id, ...patch } = override;
  const start = patch.start ?? base.start;
  let end = patch.end ?? base.end;
  if (patch.start && !patch.end) {
    if (isWallTime(start)) {
      const instant = wallToInstant(start);
      if (instant === null) throw new RangeError('Override starts in a nonexistent local time');
      end = instantToWall(instant + duration, start.tz);
    } else end = { date: addDays(start.date, duration) };
  }
  return { ...base, ...patch, start, end, ...(event.status === 'cancelled' ? { status: 'cancelled' as const } : {}) };
}

interface Budget { remaining: number }
function spend(budget: Budget): void {
  if (--budget.remaining < 0) throw new RangeError('Recurrence candidate limit exceeded');
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function monthIndex(date: string): number { return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1; }

const isLeap = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Leap years among `first`, `first + stride`, ... (`n` of them): years repeat their leap pattern every 400, so at most 400 are looked at. */
function leapYearsIn(first: number, stride: number, n: number): number {
  const cycle = 400 / gcd(stride % 400, 400), seen = Math.min(n, cycle), rest = n % cycle;
  let inCycle = 0, inRest = 0;
  for (let t = 0; t < seen; t++) if (isLeap(first + t * stride)) { inCycle++; if (t < rest) inRest++; }
  return n >= cycle ? Math.floor(n / cycle) * inCycle + inRest : inCycle;
}

/** How many of the `n` months `base`, `base + step`, ... (month indices, year * 12 + month - 1) have a day `day` (29 to 31). At most twelve classes of month, and 400 years. */
function monthsWithDay(base: number, step: number, n: number, day: number): number {
  const classes = 12 / gcd(step % 12, 12);
  let total = 0;
  for (let r = 0; r < classes && r < n; r++) {
    const count = Math.floor((n - 1 - r) / classes) + 1, first = base + r * step, month = first % 12 + 1;
    if (month !== 2) { if (day <= ([4, 6, 9, 11].includes(month) ? 30 : 31)) total += count; continue; }
    if (day === 29) total += leapYearsIn(Math.floor(first / 12), (classes * step) / 12, count);
  }
  return total;
}

/** How many candidates (as `indexedCandidates` numbers them from DTSTART) the periods before `bucket` hold: integer steps, never a scan. */
function candidatesBefore(start: string, rule: RecurrenceRule, bucket: number): number {
  if (bucket <= 0) return 0;
  if (rule.freq === 'DAILY') return bucket;
  if (rule.freq === 'WEEKLY') {
    const w = weekday(start), days = rule.byday ? rule.byday.map((day) => WEEKDAYS.indexOf(day)) : [w];
    return days.filter((day) => day >= w).length + (bucket - 1) * days.length;
  }
  const day = Number(start.slice(8));
  return day <= 28 ? bucket : monthsWithDay(monthIndex(start), rule.freq === 'MONTHLY' ? rule.interval : rule.interval * 12, bucket, day);
}

/**
 * The candidate dates of a series in `[from, to)`, each with its index: how many candidates come before it from DTSTART (a nonexistent timed one included, since telling
 * that costs a zone conversion). Jumps straight to the period holding `from`, counted series too: the index is worked out by `candidatesBefore`, not by a scan. The first
 * period may yield dates before `from`. Each period and date spends the budget; exhaustion throws and never returns partial data.
 */
function* indexedCandidates(start: string, rule: RecurrenceRule, from: string, to: string, budget: Budget): Generator<[string, number]> {
  const anchorWeek = addDays(start, -weekday(start));
  let bucket = 0;
  if (from > start) {
    const distance = rule.freq === 'DAILY' ? daysBetween(start, from)
      : rule.freq === 'WEEKLY' ? Math.floor(daysBetween(anchorWeek, from) / 7)
      : rule.freq === 'MONTHLY' ? monthIndex(from) - monthIndex(start)
      : Number(from.slice(0, 4)) - Number(start.slice(0, 4));
    bucket = Math.max(0, Math.floor(distance / rule.interval));
  }
  let index = candidatesBefore(start, rule, bucket);
  const room = daysBetween(start, '9999-12-31'), weekRoom = daysBetween(anchorWeek, '9999-12-31');
  while (true) {
    spend(budget);
    let dates: string[] = [];
    let periodStart: string;
    if (rule.freq === 'DAILY') {
      if (bucket * rule.interval > room) return;
      periodStart = addDays(start, bucket * rule.interval);
      dates = [periodStart];
    } else if (rule.freq === 'WEEKLY') {
      if (bucket * rule.interval * 7 > weekRoom) return;
      periodStart = addDays(anchorWeek, bucket * rule.interval * 7);
      dates = (rule.byday ?? [WEEKDAYS[weekday(start)]!]).map((day) => {
        const delta = WEEKDAYS.indexOf(day);
        return delta <= daysBetween(periodStart, '9999-12-31') ? addDays(periodStart, delta) : '';
      }).filter(Boolean);
    } else {
      const target = rule.freq === 'MONTHLY' ? monthIndex(start) + bucket * rule.interval : monthIndex(start) + bucket * rule.interval * 12;
      const year = Math.floor(target / 12);
      const month = target % 12 + 1;
      if (year > 9999) return;
      periodStart = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
      const day = Number(start.slice(8));
      if (day <= daysInMonth(year, month)) dates = [`${periodStart.slice(0, 8)}${String(day).padStart(2, '0')}`];
    }
    if (periodStart >= to || (rule.until && periodStart > rule.until)) return;
    for (const date of dates) {
      spend(budget);
      if (date < start) continue;
      if (date < to && (!rule.until || date <= rule.until)) yield [date, index];
      index++;
    }
    bucket++;
  }
}

/** The candidate dates of a series up to `to`. An uncounted series jumps to the period holding `from`; a counted one is walked from DTSTART (callers count it). */
function* candidateDates(start: string, rule: RecurrenceRule, from: string, to: string, budget: Budget): Generator<string> {
  for (const [date] of indexedCandidates(start, rule, rule.count === undefined ? from : start, to, budget)) yield date;
}

function validStart(event: CalendarEvent, date: string): boolean {
  return !isWallTime(event.start) || wallToInstant({ ...event.start, date }) !== null;
}

function isOccurrenceDate(event: CalendarEvent, rule: RecurrenceRule, date: string, budget: Budget): boolean {
  if (date < event.start.date || (rule.until && date > rule.until)) return false;
  let count = 0;
  // A target on the maximum supported date has no representable exclusive successor.
  const to = date === '9999-12-31' ? '9999-12-32' : addDays(date, 1);
  for (const candidate of candidateDates(event.start.date, rule, date, to, budget)) {
    if (!validStart(event, candidate)) continue;
    count++;
    if (rule.count !== undefined && count > rule.count) return false;
    if (candidate === date) return true;
  }
  return false;
}

// ---- drawing a window of a series (spec 09 §11; the Calendar rows fix and its review) ----
//
// An organiser outside the family controls a followed series (and the copies shared with children), so drawing a window must cost work in proportion to the window, not
// to the series' age. The candidates of the window are reached by index arithmetic (`indexedCandidates`), counted series too. Whether a candidate is within COUNT:
// - an all-day series: its index is its occurrence number (a date alone always exists), so `index < COUNT` decides, exactly;
// - a timed series: a candidate in a DST gap does not exist and does not count, so the occurrence number is the index less the gaps before it. `index < COUNT` is
//   certainly within; an index past COUNT by at least the gap margin (four a year: no zone has had more than two) is certainly not; only the narrow band between asks
//   how many candidates before it exist. That is a walk from DTSTART with `wallTimeExists` (about one zone conversion a candidate), kept per series (its start and
//   rule) and resumed where it stopped, never repeated: it goes only as far as the candidate asked about, or to the series' last occurrence, and at most
//   `EXPAND_REACH` candidates. Within that reach the answer is exact; past it the window is too long to tell: `expandEvent` throws `RecurrenceTooLong` (it never
//   returns partial data), `expandWindow` returns what it could tell and says so.
// Whether an override names an occurrence is told the same way, once per content and per override: one that names none makes the event invalid (every window throws);
// one whose place is past the reach affects only windows it could show in. Telling it never spends the caller's `maxCandidates`: each override is looked up by index
// in its own period (`OVERRIDE_PROBE`), and its count by the kept walk, so a series with a thousand edited dates is checked as the old walk checked it, whatever
// window is asked for.
// The event's checks, its duration, its overrides' verdicts and each series' walk are kept (`factsOf`, `walkOf`): no clock and no caller limit in them, so a window's
// answer is a function of the event and the window alone, the same on every run and whatever was asked before.
// A walk allowance (`ExpansionOptions.walkAllowance`, given only for a followed calendar's series and the copies made from them) bounds what the walks of one followed calendar may cost in a
// session: once it is spent, a walk stops where it has got to and stays an exact prefix, a window that needs more is too long to tell, and an override it cut short is
// left to tell later (never kept as unknown), so the family's own series, which have none, still get the exact answer from the same kept walk.

/**
 * Candidates (from DTSTART) the walk of one timed counted series may look at. The old walk (a scan from DTSTART in every window under the default 10,000 work units,
 * one for each period and one for each date) reached at most 8,750 candidates (a weekly series on all seven days) and 5,000 for a daily one, so every window it could
 * draw is drawn the same. A caller's `maxCandidates` does not change it: the walk is kept per series and must not depend on who asked first.
 */
export const EXPAND_REACH = 10_000;

/** A series too long to tell in full in this window: its walk would pass `EXPAND_REACH`. Thrown only by `expandEvent`; screens catch it and draw what they can. */
export class RecurrenceTooLong extends RangeError {
  constructor() { super('Recurrence candidate limit exceeded'); this.name = 'RecurrenceTooLong'; }
}

/** The most DST gaps a timed series can have met by `date`: four a year (no zone-year in the tz database has more than two; the margin keeps a wrong answer away). */
const gapMargin = (start: string, date: string): number => 4 * (Number(date.slice(0, 4)) - Number(start.slice(0, 4)) + 1);

/** How far the walk of one series has gone: candidates `0 .. seen - 1` looked at, `existing` of them exist. */
interface Walk {
  seen: number;
  existing: number;
  /** The date of candidate `seen - 1`, where the walk resumes. */
  at: string | null;
  /** The date of the last occurrence once found; null when the candidates ran out at 9999-12-31 first. */
  last?: string | null;
  readonly zone: { offsets?: number[]; work: number };
}
/** Walks kept, per start and rule (nothing else changes them, so edits to a summary or an override keep the walk), in order of use. */
const walksKept = new Map<string, Walk>();
function walkOf(start: WallTime, rule: RecurrenceRule): Walk {
  const key = JSON.stringify([start.date, start.time, start.tz, rule]);
  const have = recall(walksKept, key);
  if (have) return have;
  const made: Walk = { seen: 0, existing: 0, at: null, zone: { work: 0 } };
  remember(walksKept, key, made, CACHE_LIMITS.walks);
  return made;
}

/**
 * Walks on until the candidates before `index` are all looked at (only those count for it), the last occurrence is found, or `EXPAND_REACH` is reached; or, given an
 * allowance, until it is spent (checked before each candidate, so it is overrun by at most one candidate's conversions). The walk is always an exact prefix.
 */
function advance(walk: Walk, start: WallTime, rule: RecurrenceRule, index: number, allowance: WalkAllowance | undefined): void {
  if (walk.last !== undefined || walk.seen >= Math.min(index, EXPAND_REACH)) return;
  if (allowance && allowance.remaining <= 0) return;
  for (const [date, k] of indexedCandidates(start.date, rule, walk.at ?? start.date, '9999-12-32', { remaining: Number.MAX_SAFE_INTEGER })) {
    if (k < walk.seen) continue;
    if (allowance && allowance.remaining <= 0) return;
    const work = walk.zone.work;
    const exists = wallTimeExists({ ...start, date }, walk.zone);
    if (allowance) allowance.remaining -= walk.zone.work - work;
    walk.seen = k + 1;
    walk.at = date;
    if (exists && ++walk.existing === rule.count) { walk.last = date; return; }
    if (walk.seen >= Math.min(index, EXPAND_REACH)) return;
  }
  walk.last = null;
}

/**
 * Whether the existing candidate `date`, with index `index`, is within the series' COUNT (see above): 'too-long' past `EXPAND_REACH` (for good), 'cut' when the
 * allowance ran out first (for now: a later call with allowance left, or with none given, tells it).
 */
function withinCount(event: CalendarEvent, rule: RecurrenceRule, date: string, index: number, allowance: WalkAllowance | undefined): boolean | 'too-long' | 'cut' {
  if (rule.count === undefined || index < rule.count) return true;
  if (!isWallTime(event.start) || index - rule.count >= gapMargin(event.start.date, date)) return false;
  const walk = walkOf(event.start, rule);
  advance(walk, event.start, rule, index, allowance);
  if (walk.last !== undefined) return walk.last === null || date <= walk.last;
  // Fewer than COUNT of the candidates before `index` exist (the last was not found among them): this one is within.
  return walk.seen >= index ? true : walk.seen >= EXPAND_REACH ? 'too-long' : 'cut';
}

/**
 * The work that looking one override up costs (`indexedCandidates` from its own date): the period that holds it with its dates (at most seven), and the start of the
 * next. Its own budget, never the caller's, so the verdict does not depend on who asked first.
 */
const OVERRIDE_PROBE = 16;

/** Where `date` stands in the series: null if it is not a candidate that exists, else its candidate index. Index arithmetic, as for a range of dates. */
function candidateIndex(event: CalendarEvent, rule: RecurrenceRule, date: string): number | null {
  if (date < event.start.date || (rule.until && date > rule.until)) return null;
  let index = -1;
  for (const [candidate, k] of indexedCandidates(event.start.date, rule, date, date === '9999-12-31' ? '9999-12-32' : addDays(date, 1), { remaining: OVERRIDE_PROBE })) if (candidate === date) index = k;
  return index < 0 || !validStart(event, date) ? null : index;
}

/**
 * The overrides whose place cannot be told in this call: past `EXPAND_REACH`, or cut short by the allowance. One that names no occurrence throws. Kept per content,
 * except what an allowance cut short, which is told again on the next call.
 */
function overridesVerdict(event: CalendarEvent, rule: RecurrenceRule, facts: Facts, allowance: WalkAllowance | undefined): ReadonlySet<string> {
  const judge = (id: string, index: number | null, verdict: NonNullable<Facts['overrides']>): boolean => {
    const named = index === null ? false : withinCount(event, rule, id, index, allowance);
    if (named === false) { verdict.error = new RangeError('Override does not identify an occurrence'); return false; }
    if (named === 'too-long') verdict.unknown.add(id);
    else if (named === 'cut') verdict.pending.set(id, index!);
    return true;
  };
  if (facts.overrides === undefined) {
    const verdict: NonNullable<Facts['overrides']> = { unknown: new Set(), pending: new Map() };
    for (const override of event.overrides ?? []) if (!judge(override.recurrenceId, candidateIndex(event, rule, override.recurrenceId), verdict)) break;
    facts.overrides = verdict;
  } else if (facts.overrides.pending.size > 0 && !facts.overrides.error) {
    const verdict = facts.overrides;
    for (const [id, index] of [...verdict.pending]) {
      verdict.pending.delete(id);
      if (!judge(id, index, verdict)) break;
    }
  }
  if (facts.overrides.error) throw facts.overrides.error;
  return facts.overrides.pending.size === 0 ? facts.overrides.unknown : new Set([...facts.overrides.unknown, ...facts.overrides.pending.keys()]);
}

/** An event with more overrides than this is refused by the expander's default limit; its overrides are not looked up one by one either. */
const LAPSED_MAX = 10_000;
const NONE: ReadonlySet<string> = new Set();
/**
 * The overrides (by recurrence id) of a valid series that no longer fit it: one that names no occurrence, or whose own start or end is all-day where the series is timed (or
 * the other way round). Two devices make such an event without either doing wrong: one changes the series while the other changes one of its dates. The expander stays
 * strict (such an event throws in every window); a projection leaves these out first, and draws the rest.
 *
 * Each is looked up by index in its own period, as `overridesVerdict` does, never by expanding the series; a counted timed series spends the walk it keeps, from the
 * caller's allowance. One whose place cannot be told (past `EXPAND_REACH`, or cut short by the allowance) is not said to have lapsed. Any other fault, in the event or in an
 * override, is left for the expander to report. Kept per content, except what an allowance cut short.
 */
export function lapsedOverrides(event: CalendarEvent, options: Pick<ExpansionOptions, 'walkAllowance'> = {}): ReadonlySet<string> {
  if (event.rrule === undefined || !event.overrides?.length || event.overrides.length > LAPSED_MAX) return NONE;
  const facts = factsOf(event);
  if (facts.lapsed && facts.lapsed.pending.size === 0) return facts.lapsed.ids;
  let rule: RecurrenceRule;
  try { rule = parseRRule(event.rrule); } catch { return NONE; }
  const judge = (id: string, index: number | null, lapsed: NonNullable<Facts['lapsed']>): void => {
    const named = index === null ? false : withinCount(event, rule, id, index, options.walkAllowance);
    if (named === false) lapsed.ids.add(id);
    else if (named === 'cut') lapsed.pending.set(id, index!);
  };
  if (facts.lapsed) {
    for (const [id, index] of [...facts.lapsed.pending]) { facts.lapsed.pending.delete(id); judge(id, index, facts.lapsed); }
    return facts.lapsed.ids;
  }
  const lapsed: NonNullable<Facts['lapsed']> = { ids: new Set(), pending: new Map() };
  const { overrides, ...plain } = event;
  try { checkCalendarEvent(plain); } catch { facts.lapsed = lapsed; return lapsed.ids; }
  const timed = isWallTime(event.start);
  for (const { recurrenceId: id, start, end } of overrides) {
    if (!isCalendarDate(id)) continue;
    if ([start, end].some((time) => time !== undefined && isWallTime(time) !== timed)) lapsed.ids.add(id);
    else judge(id, candidateIndex(event, rule, id), lapsed);
  }
  facts.lapsed = lapsed;
  return lapsed.ids;
}

/** A window of a series: its occurrences, and whether the series was too long to tell them all (see above). */
export interface WindowExpansion {
  readonly occurrences: readonly Occurrence[];
  readonly tooLong: boolean;
}

function expand(event: CalendarEvent, range: CalendarRange, options: ExpansionOptions, partial: boolean): WindowExpansion {
  assertDate(range.from);
  assertDate(range.to);
  if (range.from >= range.to || (Number(range.from.slice(0, 4)) <= 9997 && range.to > addYearsClamped(range.from, 2))) throw new RangeError('Expansion requires a nonempty range of at most two years');
  const maxOccurrences = options.maxOccurrences ?? 1_000;
  const maxCandidates = options.maxCandidates ?? 10_000;
  if (!Number.isSafeInteger(maxOccurrences) || maxOccurrences < 1 || maxOccurrences > 100_000 || !Number.isSafeInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 1_000_000) throw new RangeError('Invalid expansion limits');
  if ((event.overrides?.length ?? 0) > maxCandidates) throw new RangeError('Override limit exceeded');
  const facts = factsOf(event);
  if ('error' in facts) throw facts.error;
  const { duration } = facts;
  const rule = event.rrule === undefined ? undefined : parseRRule(event.rrule);
  const budget = { remaining: maxCandidates };
  const overrides = new Map((event.overrides ?? []).map((value) => [value.recurrenceId, value]));
  const results = new Map<string, Occurrence>();
  const keep = (occurrence: Occurrence): void => {
    results.set(occurrence.recurrenceId, occurrence);
    if (results.size > maxOccurrences) throw new RangeError('Occurrence limit exceeded');
  };
  const inRange = (date: string): boolean => date >= range.from && date < range.to;
  const add = (date: string, override?: EventOverride) => {
    // Its start date is known without a zone conversion: an override outside the window costs nothing more.
    if (!inRange(override?.start?.date ?? date)) return;
    const fields = applyOverride(event, date, override, duration);
    if (fields.status === 'cancelled' && !options.includeCancelled) return;
    const startInstant = isWallTime(fields.start) ? wallToInstant(fields.start) : null;
    const instants = startInstant === null ? {} : { startInstant, endInstant: startInstant + (override?.end ? eventDuration(fields) : duration) };
    keep({ ...fields, ...instants, eventId: event.eventId, recurrenceId: date, status: fields.status ?? 'confirmed' });
  };
  let tooLong = false;
  const over = (): void => { if (!partial) throw new RecurrenceTooLong(); tooLong = true; };
  if (!rule) add(event.start.date);
  else {
    const unknown = overridesVerdict(event, rule, facts, options.walkAllowance);
    const timed = isWallTime(event.start);
    const plainHidden = event.status === 'cancelled' && !options.includeCancelled;
    for (const [date, index] of indexedCandidates(event.start.date, rule, range.from, range.to, budget)) {
      if (date < range.from) continue;
      const at = timed ? wallToInstant({ ...(event.start as WallTime), date }) : null;
      if (timed && at === null) continue;
      const within = withinCount(event, rule, date, index, options.walkAllowance);
      if (within === 'too-long' || within === 'cut') { over(); break; }
      if (!within) break;
      if (overrides.has(date) || plainHidden) continue;
      const fields = eventOnDate(event, date, duration, at ?? undefined);
      keep({ ...fields, ...(at === null ? {} : { startInstant: at, endInstant: at + duration }), eventId: event.eventId, recurrenceId: date, status: fields.status ?? 'confirmed' });
    }
    for (const override of overrides.values()) {
      // An override whose place cannot be told matters only to a window it could show in (where it is, or where it moves to).
      if (unknown.has(override.recurrenceId)) { if (inRange(override.recurrenceId) || inRange(override.start?.date ?? override.recurrenceId)) over(); continue; }
      add(override.recurrenceId, override);
    }
  }
  const occurrences = [...results.values()].sort((a, b) => compare(a.start.date, b.start.date) || compare(isWallTime(a.start) ? a.start.time : '', isWallTime(b.start) ? b.start.time : '') || compare(a.recurrenceId, b.recurrenceId));
  return { occurrences, tooLong };
}

/** Endpoints select effective start dates in the event's stored zone. Moved-in overrides are included. Costs work in proportion to the window (see above); a series too
 * long to tell in full in this window throws `RecurrenceTooLong`, never returns partial data. */
export function expandEvent(event: CalendarEvent, range: CalendarRange, options: ExpansionOptions = {}): readonly Occurrence[] {
  return expand(event, range, options, false).occurrences;
}

/** As `expandEvent`, for a screen that draws what it can: for a series too long to tell in full in this window (see above), the occurrences it could tell (those
 * before the reach, and overrides whose place is known), and `tooLong`. */
export function expandWindow(event: CalendarEvent, range: CalendarRange, options: ExpansionOptions = {}): WindowExpansion {
  return expand(event, range, options, true);
}

/** Ends the old series the preceding day and creates a new identity; COUNT's remaining occurrences
 * include the selected occurrence. Existing later overrides are refused so the caller must resolve them explicitly. */
export function splitSeries(event: CalendarEvent, recurrenceId: string, newEventId: string): { previous: CalendarEvent | null; following: CalendarEvent } {
  validateCalendarEvent(event);
  assertDate(recurrenceId);
  if (!event.rrule || !newEventId || newEventId === event.eventId) throw new RangeError('Splitting requires a repeat and a new event id');
  const rule = parseRRule(event.rrule);
  const budget = { remaining: 100_000 };
  if (!isOccurrenceDate(event, rule, recurrenceId, budget)) throw new RangeError('Split date is not an occurrence');
  if (event.overrides?.some((override) => override.recurrenceId >= recurrenceId)) throw new RangeError('Resolve following overrides before splitting');
  let previousCount = 0;
  if (rule.count !== undefined) {
    for (const date of candidateDates(event.start.date, rule, event.start.date, recurrenceId, budget)) if (validStart(event, date)) previousCount++;
  }
  const { count: _count, until: _until, ...openRule } = rule;
  const previous = recurrenceId === event.start.date ? null : {
    ...event, rrule: formatRRule({ ...openRule, until: addDays(recurrenceId, -1) }),
  };
  const nextFields = eventOnDate(event, recurrenceId);
  // Keep an omitted default end omitted: its elapsed hour may end in the second fold.
  const followingFields = event.end ? nextFields : { ...nextFields, end: undefined };
  if (event.end && isWallTime(nextFields.start) && isWallTime(nextFields.end)
    && wallToInstant(nextFields.end) !== wallToInstant(nextFields.start)! + eventDuration(event)) {
    throw new RangeError('Split end cannot represent the inherited elapsed duration');
  }
  validateFields(followingFields);
  const nextRule = rule.count !== undefined ? { ...openRule, count: rule.count - previousCount } : rule;
  const following: CalendarEvent = { ...followingFields, eventId: newEventId, rrule: formatRRule(nextRule) };
  return { previous, following };
}

// ---- the end of a series (spec 09 C.4, M-6; the final calendar review's Major 1) ----
//
// An organiser outside the family controls a followed series, so working out when it ends must cost little whatever the rule says. Nothing walks the whole series
// through `expandEvent` (which, for a counted series, rescans from DTSTART in every window, and converts every candidate's wall time):
// - no COUNT and no UNTIL: open-ended (future);
// - UNTIL: candidates jump straight to the last span before UNTIL (an uncounted series never scans from DTSTART), widened only to look past cancelled occurrences;
// - COUNT: one date-only scan from DTSTART, at most `SERIES_COUNT_MAX` occurrences (more counts as future). Telling whether a timed candidate exists (a DST gap
//   skips it, and it then does not count) costs a zone conversion, so at most `SERIES_ZONE_WORK` of them are spent; past that every candidate is taken to exist and
//   the end is pushed later by a margin of two per year, so it is over-estimated, never under-estimated. Over-estimating only means "still future", the safe side.
// The result is the same on every run (no clock), and is kept per event content, so a plan run or a publishing round works it out once.

/** A counted series with more occurrences than this counts as open-ended. */
export const SERIES_COUNT_MAX = 2_000;
/** Zone conversions (see `wallTimeExists`) one series' end may spend telling whether its timed candidates exist. */
export const SERIES_ZONE_WORK = 64;
/** Date-only candidates one series' end may look at. */
const SERIES_CANDIDATES = 40_000;
const SERIES_ENDS_MAX = 512;
const DAY_MS = 86_400_000;
const PERIOD_DAYS: Record<RecurrenceRule['freq'], number> = { DAILY: 1, WEEKLY: 7, MONTHLY: 62, YEARLY: 366 };

export interface SeriesEnd {
  /** When the last occurrence that is not cancelled ends (ms). Infinity: open-ended, or too long to work out. Null: it cannot be said (an invalid event). */
  readonly ms: number | null;
  /** The date the last occurrence ends on, cancelled ones included (an all-day end is inclusive). `open` as for Infinity, null as for null. */
  readonly date: string | 'open' | null;
}
const OPEN: SeriesEnd = { ms: Infinity, date: 'open' };

const pad = (n: number, width: number): string => String(n).padStart(width, '0');
/**
 * The `k`-th candidate date (from 0) of a series, as `candidateDates` yields them from DTSTART, worked out without a scan (a few integer steps a candidate for
 * a day of the month past the 28th, which some months lack). Null past 9999-12-31. Whether a timed candidate exists is not looked at.
 */
function nthCandidate(start: string, rule: RecurrenceRule, k: number): string | null {
  const room = daysBetween(start, '9999-12-31');
  if (rule.freq === 'DAILY') { const days = k * rule.interval; return days > room ? null : addDays(start, days); }
  if (rule.freq === 'WEEKLY') {
    const w = weekday(start), days = (rule.byday ?? [WEEKDAYS[w]!]).map((day) => WEEKDAYS.indexOf(day));
    const first = days.filter((day) => day >= w);
    let period: number, offset: number;
    if (k < first.length) { period = 0; offset = first[k]!; } else { const rest = k - first.length; period = 1 + Math.floor(rest / days.length); offset = days[rest % days.length]!; }
    const total = period * rule.interval * 7 + offset - w;
    return total > room ? null : addDays(start, total);
  }
  const step = rule.freq === 'MONTHLY' ? rule.interval : rule.interval * 12, day = Number(start.slice(8)), base = monthIndex(start);
  const at = (target: number): string | null => { const year = Math.floor(target / 12); return year > 9999 ? null : `${pad(year, 4)}-${pad(target % 12 + 1, 2)}-${pad(day, 2)}`; };
  if (day <= 28) return at(base + k * step);
  for (let target = base, seen = -1; Math.floor(target / 12) <= 9999; target += step) {
    if (day <= daysInMonth(Math.floor(target / 12), target % 12 + 1) && ++seen === k) return at(target);
  }
  return null;
}
const UNKNOWN: SeriesEnd = { ms: null, date: null };
const seriesEnds = new Map<string, SeriesEnd>();

/** When an event ends, single or a series (see above). Kept per event content (at most 512 kept). */
export function seriesEnd(event: CalendarEvent): SeriesEnd {
  const key = JSON.stringify([event.eventId, event.summary, event.start, event.end ?? null, event.status ?? null, event.rrule ?? null, event.reminders ?? null, event.overrides ?? null]);
  const have = seriesEnds.get(key);
  if (have) return have;
  let result: SeriesEnd;
  try { result = workOutSeriesEnd(event); } catch { result = UNKNOWN; }
  if (seriesEnds.size >= SERIES_ENDS_MAX) seriesEnds.clear();
  seriesEnds.set(key, result);
  return result;
}

/** Ms at which a time span ends: a timed end at its instant, a date alone at the end of its (inclusive) day, read in UTC. */
function endMsOf(end: CalendarTime): number | null {
  if (isWallTime(end)) return wallToInstant(end);
  return Date.parse(`${end.date}T00:00:00Z`) + DAY_MS;
}

/** A single event's end: its end if it has one, else its start. */
function singleEnd(event: Pick<EventFields, 'start' | 'end'>): SeriesEnd {
  const last = event.end ?? event.start, ms = endMsOf(last);
  return { ms: ms === null || Number.isNaN(ms) ? null : ms, date: last.date };
}

/** The checks of `validateCalendarEvent` that cost no zone conversion per override: the event itself in full, and each override's shape. Up to 64 overrides of
 * a followed entry are the organiser's, so their full check (several conversions each) is left to where they are shown. */
function validateSeriesShape(event: CalendarEvent): void {
  const { overrides, ...plain } = event;
  validateCalendarEvent(plain);
  const seen = new Set<string>();
  for (const override of overrides ?? []) {
    assertDate(override.recurrenceId);
    if (seen.has(override.recurrenceId)) throw new RangeError('Duplicate recurrence override');
    seen.add(override.recurrenceId);
    for (const time of [override.start, override.end]) {
      if (time === undefined) continue;
      assertTime(time);
      if (isWallTime(time) !== isWallTime(event.start)) throw new RangeError('Overrides preserve all-day/timed shape');
    }
  }
}

function workOutSeriesEnd(event: CalendarEvent): SeriesEnd {
  if (event.rrule === undefined) return singleEnd(event);
  validateSeriesShape(event);
  const rule = parseRRule(event.rrule);
  if (rule.count === undefined && rule.until === undefined) return OPEN;
  if (rule.count !== undefined && rule.count > SERIES_COUNT_MAX) return OPEN;
  const start = event.start.date;
  const overrides = new Map((event.overrides ?? []).map((o) => [o.recurrenceId, o]));
  const cancelledAll = event.status === 'cancelled';
  const cancelled = (date: string): boolean => cancelledAll || (overrides.get(date)?.status ?? event.status) === 'cancelled';
  const cancels = cancelledAll ? 0 : [...overrides.values()].filter((o) => o.status === 'cancelled').length;
  // The last occurrences kept: enough to step back over every cancelled one.
  const want = cancels + 1;
  const budget: Budget = { remaining: SERIES_CANDIDATES };
  const zone = { work: 0 } as { offsets?: number[]; work: number };
  let exact = true;
  const exists = (date: string): boolean => {
    if (!isWallTime(event.start)) return true;
    if (zone.work >= SERIES_ZONE_WORK) { exact = false; return true; }
    return wallTimeExists({ ...event.start, date }, zone);
  };
  const occurs = new Set<string>();
  let tail: string[] = [], whole = false;
  try {
    if (rule.count !== undefined && !isWallTime(event.start)) {
      // A date alone always exists: the count-th candidate is the last occurrence, worked out without a scan.
      const first = Math.max(0, rule.count - want), last = nthCandidate(start, rule, rule.count - 1);
      if (last === null) return OPEN;
      for (let k = first; k < rule.count; k++) tail.push(nthCandidate(start, rule, k)!);
      const open: RecurrenceRule = { freq: rule.freq, interval: rule.interval, ...(rule.byday ? { byday: rule.byday } : {}) };
      for (const id of overrides.keys()) if (id <= last && [...candidateDates(start, open, id, addDays(id, 1), budget)].includes(id)) occurs.add(id);
      whole = rule.count <= want;
    } else if (rule.count !== undefined) {
      // A timed series: candidates are checked for a DST gap while the zone work lasts; past that, the rest are taken on trust and the end pushed later by a
      // margin of two candidates a year (a gap skips at most that many), so it is over-estimated.
      let n = 0, index = -1;
      for (const date of candidateDates(start, rule, start, '9999-12-32', budget)) {
        index++;
        if (zone.work >= SERIES_ZONE_WORK) {
          exact = false;
          const estimate = nthCandidate(start, rule, index + rule.count - n - 1);
          const last = estimate === null ? null : nthCandidate(start, rule, index + rule.count - n - 1 + 2 * (Number(estimate.slice(0, 4)) - Number(date.slice(0, 4)) + 1));
          if (last === null) return OPEN;
          tail = [last];
          break;
        }
        if (!exists(date)) continue;
        n++;
        if (overrides.has(date)) occurs.add(date);
        tail.push(date); if (tail.length > want) tail.shift();
        if (n === rule.count) break;
      }
      whole = exact && n <= want;
    } else {
      const until = rule.until!, to = until === '9999-12-31' ? '9999-12-32' : addDays(until, 1);
      for (let span = PERIOD_DAYS[rule.freq] * rule.interval + 7; ; span *= 4) {
        const from = daysBetween(start, until) <= span ? start : addDays(until, -span);
        const dates: string[] = [];
        for (const date of candidateDates(start, rule, from, to, budget)) if (exists(date)) dates.push(date);
        if (dates.length >= want || from === start) { tail = dates.slice(-want); whole = from === start; break; }
      }
      for (const id of overrides.keys()) if (id <= until) occurs.add(id);
    }
  } catch (error) {
    if (budget.remaining < 0) return OPEN;
    throw error;
  }
  const duration = eventDuration(event);
  /** The end of the occurrence on `date`: its instant (ms) and its date. A date taken on trust that has no start falls back to a day past it. */
  const endOf = (date: string): { ms: number; date: string } => {
    const override = overrides.get(date);
    try {
      const fields = applyOverride(event, date, override);
      if (isWallTime(fields.start)) {
        const at = wallToInstant(fields.start);
        if (at === null) throw new RangeError('no start');
        return { ms: at + (override?.end ? eventDuration(fields) : duration), date: fields.end.date };
      }
      return { ms: Date.parse(`${fields.end.date}T00:00:00Z`) + DAY_MS, date: fields.end.date };
    } catch (error) {
      if (exact) throw error;
      const days = isWallTime(event.start) ? Math.ceil(duration / DAY_MS) + 1 : duration + 1;
      return { ms: Date.parse(`${date}T00:00:00Z`) + 2 * DAY_MS + (isWallTime(event.start) ? duration : duration * DAY_MS), date: addDays(date, days) };
    }
  };
  if (tail.length === 0) return singleEnd(event);
  let ms = -Infinity, date = endOf(tail[tail.length - 1]!).date;
  for (let i = tail.length - 1; i >= 0; i--) if (!cancelled(tail[i]!)) { ms = endOf(tail[i]!).ms; break; }
  // A moved or lengthened occurrence may end after the last one. Each override's end is first bounded by dates alone (no zone conversion): its own end date,
  // or its start date plus the length in days. Only the four latest are worked out exactly; any other that could still be later counts at its bound (an
  // over-estimate), so the organiser's overrides cost at most four exact ends. An override that names no occurrence is not one: it is only ever over-counted.
  const lengthDays = isWallTime(event.start) ? Math.ceil(duration / DAY_MS) : duration;
  const movers = [...overrides].filter(([id, o]) => (occurs.has(id) || !exact) && id <= tail[tail.length - 1]! && (o.start !== undefined || o.end !== undefined))
    .map(([id, o]) => ({ id, bound: o.end?.date ?? addDays(o.start!.date, lengthDays) }))
    .sort((a, b) => (a.bound < b.bound ? 1 : a.bound > b.bound ? -1 : 0));
  movers.forEach(({ id, bound }, i) => {
    if (i < 4) {
      const end = endOf(id);
      if (end.date > date) date = end.date;
      if (!cancelled(id) && end.ms > ms) ms = end.ms;
      return;
    }
    if (bound > date) date = bound;
    const upper = Date.parse(`${bound}T00:00:00Z`) + 2 * DAY_MS;
    if (!cancelled(id) && upper > ms) ms = upper;
  });
  if (ms === -Infinity) {
    // Every occurrence looked at is cancelled: the whole series (as the old walk said, it ends with its first), else an over-estimate from the last one.
    if (cancelledAll || whole) ms = singleEnd(event).ms ?? -Infinity;
    if (ms === -Infinity) ms = endOf(tail[tail.length - 1]!).ms;
  }
  return { ms, date };
}
