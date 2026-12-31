import { type LedgerFact, type Snapshot } from '../core';
import { addDays, addYearsClamped, allowanceSet, assertDate, dateFromNumber, dateNumber, daysBetween, daysInMonth, expandEvent, expandWindow, instantToWall, isCalendarDate, isWallTime, lapsedOverrides, parseRRule, validateCalendarEvent, wallToInstant, weekday, type CalendarDeadline, type CalendarEvent, type CalendarRange, type CalendarTime, type EventFields, type EventOverride, type FilteredCalendarView, type Occurrence, type RecurrenceRule, type WalkAllowance } from '../core/calendar';
import { byL, confirmationOf, deadlineOf, liveItems, optStr, peopleOf, str, strList, type Confirmation, type Deadline, type Live } from './shared';

/** Authenticated membership comes from the caller's accepted audience configuration/key-delivery boundary, never participants or a tier's name. */
export interface CalendarAudienceQuery {
  viewer: string; owner: string; tierId: string;
  /** Always present for a read decision; metadata-only audienceMembers queries may omit it. */
  epochId?: string;
}
export interface CalendarAccess {
  canReadAudience(query: CalendarAudienceQuery): boolean;
  audienceMembers?(query: CalendarAudienceQuery): readonly string[] | null;
  /**
   * The walk allowance of the followed calendar a copy (an event carrying `source`) came from, when this device knows it (the guardian's copy links; the fact itself names no follow).
   * A copy it does not name, or an access that has none, draws on the allowance of its bucket (`copyWalkAllowance`).
   */
  copyWalkAllowance?(copy: { owner: string; id: string }): WalkAllowance | undefined;
}
/** Zone conversions the walks of the copies of one bucket (see `copyWalkAllowance`) may spend in an app run (the same size as one followed calendar's). */
export const COPY_WALK_ALLOWANCE = 50_000;
/** At most this many buckets have an allowance of their own in a run (a device has a few calendars and audiences); any more share one overflow allowance. */
export const COPY_BUCKETS_MAX = 256;
const buckets = allowanceSet(COPY_WALK_ALLOWANCE, COPY_BUCKETS_MAX);
/**
 * The allowance of a bucket of copies no link on this device names a follow for: the vault owner, the calendar the copy is in (or the family calendar) and its audience, all
 * already on the copy (`CalendarEventDetail.walkBucket`). One budget for the whole app run, spent by every draw; two follows copied into one calendar for the same
 * audience share it. The copy's fact names no follow, and a child's device has no links.
 */
export const copyWalkAllowance = (bucket: string): WalkAllowance => buckets.get(bucket);
/** A fresh run: every bucket starts again (for tests). */
export const resetCopyWalkAllowances = (): void => buckets.clear();
export interface CalendarPerson { pubkey: string; name: string; colour: string }
/** A named calendar the viewer can read (spec 09 §14): its audience tier is also the tier it is sealed under. */
export interface NamedCalendar {
  id: string;
  owner: string;
  name: string;
  /** The default audience for new events in it: a tier id of the owner's vault. */
  audience: string;
  /** Shared by link outside the family (part B sets it; always false until then). */
  shared: boolean;
  /** Any family guardian may rename it (the authority row). */
  canEdit: boolean;
}
export interface CalendarEventDetail {
  id: string;
  owner: string;
  seriesId: string;
  tierId: string;
  /** The bucket of this event's copies' walk allowance when no link names their follow: its vault owner, its `calendar` field as written (not as resolved, so the bucket cannot change when the calendar becomes unreadable) and its audience. */
  walkBucket: string;
  /** Authenticated audience member identities, or null when the access port supplies only a read decision. */
  audience: readonly string[] | null;
  event: CalendarEvent;
  creator: CalendarPerson | null;
  lastChangedBy: CalendarPerson | null;
  lastChangedAt: number;
  lastFactId: string;
  confirmation: Confirmation;
  canEdit: boolean;
  /** The named calendar the event is in, or null for the family calendar. An absent, unknown, unreadable or tombstoned calendar is null too (spec 09 §14). */
  calendar: NamedCalendar | null;
  /** A copy of an event from a followed calendar (it carries the part C `source` key). Never published in a link-shared calendar (spec 09 B, the session's rule). */
  copied: boolean;
  overrideItems: readonly { id: string; recurrenceId: string; tierId: string }[];
  /**
   * The changes to single dates that no longer fit the event, left out of `event` and `overrideItems` (spec 09 §5): a date the series no longer has, or a time that is all-day where the
   * event is timed (or the other way round). They stay stored, and apply again if the event comes to fit them.
   */
  lapsed: readonly EventOverride[];
}
export type CalendarViewMode = 'month' | 'week' | 'day' | 'agenda';
export type CalendarRowType = 'event' | 'deadline' | 'log';
export interface CalendarFilters { people?: readonly string[]; types?: readonly CalendarRowType[] }
export interface CalendarViewOptions {
  view: CalendarViewMode;
  date: string;
  tz: string;
  /** Sunday = 0, Monday = 1. */
  weekStartsOn?: number;
  /** Agenda only; default 31 days from date. Inclusive from, exclusive to, at most two years. */
  range?: CalendarRange;
  filters?: CalendarFilters;
}
export interface CalendarEventRow {
  kind: 'event';
  key: string;
  date: string;
  /** Last occupied viewer-zone date (a midnight-exclusive end does not occupy the next day). */
  endDate: string;
  summary: string;
  owner: string;
  id: string;
  seriesId: string;
  recurrenceId: string;
  start: CalendarTime;
  end: CalendarTime;
  allDay: boolean;
  occurrence: Occurrence;
  source: CalendarEventDetail;
  participants: CalendarPerson[];
  canEdit: boolean;
  /** The row's calendar (its name is the row's label), or null for the family calendar. */
  calendar: NamedCalendar | null;
}
export interface CalendarDeadlineRow {
  kind: 'deadline'; key: string; date: string; endDate: string; time: string | null;
  owner: string; id: string; itemType: 'project' | 'todo'; summary: string; description: string | null;
  hardness: 'hard' | 'soft'; deadline: Exclude<Deadline, { kind: 'none' }>; colour: string | null; completed: boolean;
}
export interface CalendarLogMarker {
  kind: 'log'; key: string; date: string; endDate: string; owner: string; summary: string;
  colour: string | null; entryIds: string[]; count: number;
}
export type CalendarRow = CalendarEventRow | CalendarDeadlineRow | CalendarLogMarker;
export interface CalendarDay { date: string; inPeriod: boolean; rows: CalendarRow[] }
export interface CalendarIssue { owner: string; id: string; code: 'event-unavailable' | 'deadline-unavailable'; detail: string }
export interface CalendarView {
  range: CalendarRange; days: CalendarDay[]; rows: CalendarRow[];
  events: CalendarEventRow[]; deadlines: CalendarDeadlineRow[]; markers: CalendarLogMarker[];
  exportView: FilteredCalendarView;
  /** A series that cannot expand is omitted as a whole, with an explicit issue rather than partial occurrences. */
  issues: CalendarIssue[];
  /** A series whose last dates in the range cannot be told (core recurrence's `EXPAND_REACH`): the dates that can are in `rows`; the screen names the series. */
  cutShort: CalendarCutShort[];
}
export interface CalendarCutShort { owner: string; id: string; summary: string; calendar?: NamedCalendar }

const cmp = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const qualified = (owner: string, id: string): string => `${owner}:${id}`;
const member = (snap: Snapshot, person: string): boolean => peopleOf(snap).has(person);
const guardian = (snap: Snapshot, person: string): boolean => snap.ledger.record.guardians.some((p) => p.pubkey === person);
/** The allowance a copy's walks spend (spec 09 §11, "Copies"): its follow's, when this device knows it, else its bucket's. None for an event the family wrote, which stays exact. */
const allowanceOf = (access: CalendarAccess | undefined, source: Pick<CalendarEventDetail, 'owner' | 'id' | 'copied' | 'walkBucket'>): WalkAllowance | undefined =>
  source.copied ? access?.copyWalkAllowance?.({ owner: source.owner, id: source.id }) ?? copyWalkAllowance(source.walkBucket) : undefined;
const personOf = (snap: Snapshot, person: string | undefined): CalendarPerson | null => {
  const p = person === undefined ? undefined : peopleOf(snap).get(person);
  return p && person ? { pubkey: person, name: p.name, colour: p.colour } : null;
};

/** A tier must be listed exactly once, and in the fact's actual vault. Conflicting directory entries never grant access. */
function tierName(snap: Snapshot, owner: string, tierId: string): string | null {
  let found: { owner: string; name: string } | null = null;
  for (const vault of snap.ledger.record.vaults) for (const [name, id] of Object.entries(vault.tiers)) {
    if (id !== tierId) continue;
    if (found !== null) return null;
    found = { owner: vault.pubkey, name };
  }
  return found?.owner === owner ? found.name : null;
}

/** Built-in tiers follow 04 §1. Audience access is deliberately not inferred from guardian role, participants, or cached decrypted fields. */
function readsFact(snap: Snapshot, viewer: string, fact: LedgerFact, access?: CalendarAccess): boolean {
  if (!member(snap, viewer)) return false;
  const name = tierName(snap, fact.vaultOwner, fact.tierId);
  if (name === null) return false;
  const childVault = snap.ledger.record.children.some((p) => p.pubkey === fact.vaultOwner);
  const adultVault = guardian(snap, fact.vaultOwner);
  switch (fact.tierName) {
    case 'private': return name === 'private' && adultVault && viewer === fact.vaultOwner;
    case 'family': return name === 'family' && adultVault;
    case 'own': return name === 'own' && childVault && (viewer === fact.vaultOwner || guardian(snap, viewer));
    case 'keepers': return name === 'keepers' && childVault && guardian(snap, viewer);
    case 'audience': return typeof fact.epochId === 'string' && fact.epochId.length > 0 && adultVault && !['private', 'family', 'own', 'keepers'].includes(name) && access?.canReadAudience({ viewer, owner: fact.vaultOwner, tierId: fact.tierId, epochId: fact.epochId }) === true;
  }
}

/** A create replaces every field. Only it and subsequent accepted contributors may supply the current projection. */
function currentFacts(live: Live): readonly LedgerFact[] {
  let start = -1;
  for (let i = 0; i < live.facts.length; i++) if (live.facts[i]!.content.op === 'create') start = i;
  return start < 0 ? [] : live.facts.slice(start);
}
/** The facts of an item as the viewer may read them (tier rules, spec 04 §1), or null if any current fact is unreadable. */
export function readable(snap: Snapshot, viewer: string, live: Live, access?: CalendarAccess, tierId?: string): readonly LedgerFact[] | null {
  const facts = currentFacts(live);
  return facts.length > 0 && facts.every((f) => (tierId === undefined || f.tierId === tierId) && readsFact(snap, viewer, f, access)) ? facts : null;
}

function calendarTime(value: unknown): CalendarTime | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const o = value as Record<string, unknown>;
  if (typeof o.date !== 'string') return undefined;
  if (typeof o.time === 'string' && typeof o.tz === 'string') return { date: o.date, time: o.time, tz: o.tz };
  return { date: o.date };
}
function eventFields(fields: Readonly<Record<string, unknown>>): Partial<EventFields> {
  const out: Partial<EventFields> = {};
  const put = (key: string, value: unknown): void => { if (value !== undefined) Object.defineProperty(out, key, { value, enumerable: true, configurable: true }); };
  for (const key of ['summary', 'description', 'location'] as const) if (typeof fields[key] === 'string') put(key, fields[key]);
  put('start', calendarTime(fields.start));
  put('end', calendarTime(fields.end));
  if (Array.isArray(fields.participants)) put('participants', strList(fields.participants));
  if (Array.isArray(fields.reminders)) put('reminders', fields.reminders.filter((n): n is number => typeof n === 'number'));
  if (fields.status === 'confirmed' || fields.status === 'cancelled') put('status', fields.status);
  return out;
}

/**
 * The named calendars (spec 09 §14) the viewer can read, by name then id. A calendar whose tier the viewer cannot read, or whose sealed tier differs from its own `audience`
 * field, is not listed: its events show as the family calendar.
 */
export function namedCalendars(snap: Snapshot, viewer: string, access?: CalendarAccess): NamedCalendar[] {
  if (!member(snap, viewer)) return [];
  const out: NamedCalendar[] = [];
  for (const live of liveItems(snap).get('cal.calendar') ?? []) {
    const audience = optStr(live.fields.audience), name = optStr(live.fields.name);
    if (audience === null || name === null || !readable(snap, viewer, live, access, audience)) continue;
    out.push({ id: live.id, owner: live.owner, name, audience, shared: live.fields.shared === true, canEdit: guardian(snap, viewer) && guardian(snap, live.owner) });
  }
  return out.sort((a, b) => cmp(a.name, b.name) || cmp(a.owner, b.owner) || cmp(a.id, b.id));
}

/** Readable calendar sources; override identity is (actual vault owner, event item, original date), never an unqualified item id.
 * Duplicate override items use greatest last accepted fact order (Lamport, then signed fact id), then greatest stable item id. */
export function calendarSources(snap: Snapshot, viewer: string, access?: CalendarAccess): CalendarEventDetail[] {
  if (!member(snap, viewer)) return [];
  const sources: CalendarEventDetail[] = [];
  const all = liveItems(snap);
  const calendars = new Map(namedCalendars(snap, viewer, access).map((c) => [qualified(c.owner, c.id), c]));
  for (const live of all.get('cal.event') ?? []) {
    const audience = optStr(live.fields.audience);
    if (audience === null || !readable(snap, viewer, live, access, audience)) continue;
    const fields = eventFields(live.fields);
    if (fields.summary === undefined || fields.start === undefined) continue;
    const overrides = new Map<string, Live>();
    if (typeof live.fields.rrule === 'string') for (const override of all.get('cal.override') ?? []) {
      if (override.owner !== live.owner || override.fields.event_id !== live.id || !readable(snap, viewer, override, access, audience)) continue;
      const date = optStr(override.fields.recurrence_id);
      if (date === null || !isCalendarDate(date)) continue;
      const old = overrides.get(date);
      if (!old || byL(old.last, override.last) < 0 || (byL(old.last, override.last) === 0 && cmp(old.id, override.id) < 0)) overrides.set(date, override);
    }
    const selected = [...overrides.entries()].sort(([a], [b]) => cmp(a, b));
    const changes = selected.map(([recurrenceId, o]): EventOverride => ({ ...eventFields(o.fields), recurrenceId }));
    const series: CalendarEvent = {
      ...fields, summary: fields.summary, start: fields.start, eventId: qualified(live.owner, live.id),
      ...(typeof live.fields.rrule === 'string' ? { rrule: live.fields.rrule } : {}),
    };
    const walk = { owner: live.owner, id: live.id, copied: typeof live.fields.source === 'string', walkBucket: JSON.stringify([live.owner, typeof live.fields.calendar === 'string' ? live.fields.calendar : null, audience]) };
    // A guardian can change the series while another changes one of its dates. Every device folds the same facts, so every device leaves out the same changes and draws the rest.
    const whole: CalendarEvent = changes.length > 0 ? { ...series, overrides: changes } : series;
    const allowance = changes.length > 0 ? allowanceOf(access, walk) : undefined;
    const gone = lapsedOverrides(whole, allowance ? { walkAllowance: allowance } : {});
    const kept = gone.size > 0 ? changes.filter((o) => !gone.has(o.recurrenceId)) : changes;
    const event: CalendarEvent = gone.size === 0 ? whole : kept.length > 0 ? { ...series, overrides: kept } : series;
    const changed = selected.reduce((last, [, o]) => byL(last, o.last) < 0 ? o.last : last, live.last);
    const query = { viewer, owner: live.owner, tierId: audience };
    sources.push({
      ...walk, seriesId: event.eventId, tierId: audience,
      audience: access?.audienceMembers?.(query)?.filter((p) => member(snap, p)) ?? null,
      event, creator: personOf(snap, snap.ledger.devices.get(live.first.author)?.person),
      lastChangedBy: personOf(snap, snap.ledger.devices.get(changed.author)?.person), lastChangedAt: changed.createdAt,
      lastFactId: changed.id, confirmation: confirmationOf(changed), canEdit: guardian(snap, viewer) && guardian(snap, live.owner),
      calendar: typeof live.fields.calendar === 'string' ? calendars.get(qualified(live.owner, live.fields.calendar)) ?? null : null,
      overrideItems: selected.filter(([recurrenceId]) => !gone.has(recurrenceId)).map(([recurrenceId, o]) => ({ id: o.id, recurrenceId, tierId: audience })),
      lapsed: changes.filter((o) => gone.has(o.recurrenceId)),
    });
  }
  return sources.sort((a, b) => cmp(a.seriesId, b.seriesId));
}
export function calendarEventDetail(snap: Snapshot, viewer: string, owner: string, id: string, access?: CalendarAccess): CalendarEventDetail | null {
  return calendarSources(snap, viewer, access).find((e) => e.owner === owner && e.id === id) ?? null;
}

/** The month grid includes whole weeks; weekStartsOn uses the device setting's Sunday=0 convention. */
export function calendarRange(options: CalendarViewOptions): CalendarRange {
  assertDate(options.date);
  const weekStartsOn = options.weekStartsOn ?? 1;
  if (!Number.isInteger(weekStartsOn) || weekStartsOn < 0 || weekStartsOn > 6) throw new RangeError('Invalid calendar week start');
  let range: CalendarRange;
  if (options.view === 'day') range = { from: options.date, to: addDays(options.date, 1) };
  else if (options.view === 'week') {
    const from = addDays(options.date, -((weekday(options.date) + 1 - weekStartsOn + 7) % 7));
    range = { from, to: addDays(from, 7) };
  } else if (options.view === 'month') {
    const first = options.date.slice(0, 8) + '01';
    const next = addDays(first, daysInMonth(Number(first.slice(0, 4)), Number(first.slice(5, 7))));
    const from = addDays(first, -((weekday(first) + 1 - weekStartsOn + 7) % 7));
    const after = (weekStartsOn - (weekday(next) + 1) % 7 + 7) % 7;
    range = { from, to: addDays(next, after) };
  } else range = options.range ?? { from: options.date, to: addDays(options.date, 31) };
  assertDate(range.from); assertDate(range.to);
  if (range.from >= range.to || (Number(range.from.slice(0, 4)) <= 9997 && range.to > addYearsClamped(range.from, 2))) throw new RangeError('Calendar view requires a nonempty range of at most two years');
  return { ...range };
}

const peopleMatch = (participants: readonly string[] | undefined, selected: ReadonlySet<string> | null): boolean => selected === null || !participants?.length || participants.some((p) => selected.has(p));
const inRange = (date: string, range: CalendarRange): boolean => date >= range.from && date < range.to;
const overlaps = (from: string, to: string, range: CalendarRange): boolean => from < range.to && to >= range.from;
const clampDate = (date: string, delta: number): string => dateFromNumber(Math.min(dateNumber('9999-12-31'), Math.max(dateNumber('0001-01-01'), dateNumber(date) + delta * 86_400_000)));

/** The days a span covers past its first, by its dates alone. A timed one may end a day later in another zone or after a clock change. */
const lengthDays = (start: CalendarTime, end: CalendarTime | undefined): number => Math.max(0, daysBetween(start.date, (end ?? start).date)) + (isWallTime(start) ? 1 : 0);
/** The longest a date of the event lasts, in days. From dates alone: an organiser may give each of a series' changed dates an end, and this is asked on every draw. */
function spanDays(event: CalendarEvent): number {
  let span = lengthDays(event.start, event.end);
  for (const o of event.overrides ?? []) if (o.end) span = Math.max(span, lengthDays(o.start ?? { ...event.start, date: o.recurrenceId }, o.end));
  return span;
}

/** How many of a followed series' earlier dates are looked at for one that still runs on the days shown (spec 09 §11). */
export const LOOK_BACK_OCCURRENCES = 62;
/** How many such dates one drawing of a followed calendar looks at in all, so that no number of series with long dates slows the screen. */
export const LOOK_BACK_TOTAL = 512;
/** What is left of `LOOK_BACK_TOTAL` in one drawing. */
export interface LookBack { dates: number }
/** The most days one search may cover, the days shown included. */
const SEARCH_DAYS = 8 * 366;
/** The days to look back: `span`, or fewer where those would hold more of the rule's dates than may be looked at, or more days than `room`. What it takes is off `lookBack`. */
function lookBackDays(rule: RecurrenceRule, span: number, room: number, lookBack: LookBack): number {
  const each = rule.byday?.length ?? 1, round = rule.interval * { DAILY: 1, WEEKLY: 7, MONTHLY: 28, YEARLY: 365 }[rule.freq];
  const days = Math.min(span, room, Math.floor(Math.min(LOOK_BACK_OCCURRENCES, lookBack.dates) / each) * round);
  lookBack.dates -= Math.floor(days / round) * each;
  return days;
}
/** The last date a series may start on, by dates alone: never too early (a day some months lack, or a time a clock change skips, puts COUNT's last date off). */
function lastStart(event: CalendarEvent, rule: RecurrenceRule): string {
  if (rule.count === undefined) return rule.until ?? '9999-12-31';
  const rare = Number(event.start.date.slice(8)) > 28 && (rule.freq === 'MONTHLY' || rule.freq === 'YEARLY') ? 8 : 1;
  const days = Math.ceil(rule.count / (rule.byday?.length ?? 1)) * rule.interval * { DAILY: 1, WEEKLY: 7, MONTHLY: 31, YEARLY: 366 }[rule.freq] * rare;
  return clampDate(event.start.date, days + Math.ceil(days / 90));
}
/** Whether a date that began before `from`, where the search starts, may still run on the days shown. */
function leavesOut(event: CalendarEvent, rule: RecurrenceRule, from: string, range: CalendarRange): boolean {
  if (event.status === 'cancelled') return false;
  const length = lengthDays(event.start, event.end), runs = (start: string, days: number): boolean => start < from && clampDate(start, days + 1) >= range.from;
  for (const o of event.overrides ?? []) {
    const start = o.start ?? { ...event.start, date: o.recurrenceId };
    if (o.status !== 'cancelled' && runs(start.date, o.end ? lengthDays(start, o.end) : length)) return true;
  }
  // The latest plain date before the search: the series' last, or any up to the day before.
  const last = [lastStart(event, rule), clampDate(from, -1)].sort()[0]!;
  return event.start.date < from && runs(last, length);
}

/** Expand enough source-zone start dates to include viewer-zone overlaps and long/moved-in instances; never silently truncate a series. `tooLong`: the series' last
 * dates in the range cannot be told (core recurrence's `EXPAND_REACH`); the occurrences that can are drawn. The caller keeps the ones that overlap its own days.
 * `lookBack`, for a series the family did not write: the search goes back over at most `LOOK_BACK_OCCURRENCES` dates, and no more than are left to the drawing, whatever lengths the
 * organiser gave; `long` says that a date left out by that may still run on the days shown. */
export function overlapOccurrences(event: CalendarEvent, range: CalendarRange, walkAllowance?: WalkAllowance, lookBack?: LookBack): { list: Occurrence[]; tooLong: boolean; long: boolean } {
  validateCalendarEvent(event);
  if (!event.rrule) return { list: [...expandEvent(event, { from: event.start.date, to: addDays(event.start.date, 1) })], tooLong: false, long: false };
  const to = clampDate(range.to, 2), span = spanDays(event), rule = lookBack ? parseRRule(event.rrule) : null;
  const back = rule && lookBack ? lookBackDays(rule, span, SEARCH_DAYS - daysBetween(range.from, to) - 2, lookBack) : span;
  let from = clampDate(range.from, -back - 2);
  const long = rule !== null && back < span && leavesOut(event, rule, from, range);
  if (daysBetween(from, to) > SEARCH_DAYS) throw new RangeError('Calendar overlap expansion exceeds its bounded search range');
  const result = new Map<string, Occurrence>();
  let tooLong = false;
  while (from < to) {
    const end = Number(from.slice(0, 4)) <= 9997 ? [to, addYearsClamped(from, 2)].sort()[0]! : to;
    const drawn = expandWindow(event, { from, to: end }, walkAllowance ? { walkAllowance } : {});
    tooLong ||= drawn.tooLong;
    for (const occurrence of drawn.occurrences) result.set(occurrence.recurrenceId, occurrence);
    if (result.size > 2000) throw new RangeError('Calendar occurrence limit exceeded');
    from = end;
  }
  return { list: [...result.values()], tooLong, long };
}
function eventRow(snap: Snapshot, source: CalendarEventDetail, occurrence: Occurrence, tz: string): CalendarEventRow {
  const allDay = !isWallTime(occurrence.start);
  const start = allDay ? { ...occurrence.start } : instantToWall(occurrence.startInstant!, tz);
  const end = allDay ? { ...occurrence.end } : instantToWall(occurrence.endInstant!, tz);
  const endDate = allDay ? end.date : instantToWall(occurrence.endInstant! - 1, tz).date;
  return {
    kind: 'event', key: `${source.seriesId}@${occurrence.recurrenceId}`, date: start.date, endDate, summary: occurrence.summary,
    owner: source.owner, id: source.id, seriesId: source.seriesId, recurrenceId: occurrence.recurrenceId, start, end, allDay,
    occurrence, source, participants: (occurrence.participants ?? []).flatMap((p) => { const person = personOf(snap, p); return person ? [person] : []; }), canEdit: source.canEdit,
    calendar: source.calendar,
  };
}
function standalone(row: CalendarEventRow): CalendarEvent {
  const o = row.occurrence;
  // A generated end may be the second fold; an explicit UTC endpoint preserves that exact elapsed duration when the filtered instance is exported alone.
  const end = isWallTime(o.end) && o.endInstant !== undefined && wallToInstant(o.end) !== o.endInstant ? instantToWall(o.endInstant, 'UTC') : o.end;
  return { ...o, eventId: row.key, end, overrides: undefined, rrule: undefined };
}
function deadlineRow(snap: Snapshot, live: Live, tz: string): CalendarDeadlineRow | null {
  const deadline = deadlineOf(live.fields.deadline);
  if (deadline.kind === 'none' || !isCalendarDate(deadline.date)) return null;
  let date = deadline.date;
  let time = deadline.time ?? null;
  if (deadline.time && deadline.tz) {
    const instant = wallToInstant({ date, time: deadline.time, tz: deadline.tz });
    if (instant === null) throw new RangeError('Deadline falls in a nonexistent local time');
    const display = instantToWall(instant, tz); date = display.date; time = display.time;
  }
  return {
    kind: 'deadline', key: `${qualified(live.owner, live.id)}:${live.type}`, date, endDate: date, time,
    owner: live.owner, id: live.id, itemType: live.type as 'project' | 'todo', summary: str(live.fields.title),
    description: optStr(live.fields.description) ?? optStr(live.fields.notes), hardness: deadline.kind, deadline,
    colour: peopleOf(snap).get(live.owner)?.colour ?? null,
    completed: live.type === 'todo' ? live.item.result.state!.done : live.fields.status === 'done' || live.fields.status === 'archived',
  };
}
const rowOrder = (a: CalendarRow, b: CalendarRow): number => cmp(a.date, b.date)
  || cmp(a.kind === 'event' && isWallTime(a.start) ? a.start.time : a.kind === 'deadline' ? a.time ?? '' : '', b.kind === 'event' && isWallTime(b.start) ? b.start.time : b.kind === 'deadline' ? b.time ?? '' : '')
  || cmp(a.kind, b.kind) || cmp(a.key, b.key);

/** The same access-filtered projection supplies all four calendar layouts and ICS. The viewer is the signed-in identity, not the selected person filter. */
export function calendarView(snap: Snapshot, viewer: string, options: CalendarViewOptions, access?: CalendarAccess): CalendarView {
  const range = calendarRange(options);
  // Validate the explicit viewer zone even for an empty calendar; never consult or fall back to the host's zone.
  instantToWall(dateNumber(options.date), options.tz);
  const selected = options.filters?.people === undefined ? null : new Set(options.filters.people);
  const types = new Set<CalendarRowType>(options.filters?.types ?? ['event', 'deadline', 'log']);
  const events: CalendarEventRow[] = [];
  const deadlines: CalendarDeadlineRow[] = [];
  const markers: CalendarLogMarker[] = [];
  const exportEvents: CalendarEvent[] = [];
  const walkAllowances = new Map<string, WalkAllowance>();
  const cut = new Set<string>();
  const issues: CalendarIssue[] = [];
  const cutShort: CalendarCutShort[] = [];
  if (types.has('event')) for (const source of calendarSources(snap, viewer, access)) {
    if (source.event.status === 'cancelled') continue;
    try {
      // A copy is the organiser's rule in the family's view: its walks are spent from its follow's allowance (the guardian's copy links), else its bucket's. Family-authored events stay exact.
      const allowance = allowanceOf(access, source);
      const expanded = overlapOccurrences(source.event, range, allowance);
      const cutHere = expanded.tooLong && peopleMatch(source.event.participants, selected);
      // The warning contains the event title. It follows the same layer as the occurrence, even when no date could be drawn.
      if (cutHere) cutShort.push({ owner: source.owner, id: source.id, summary: source.event.summary, ...(source.calendar ? { calendar: source.calendar } : {}) });
      const rows = expanded.list.map((o) => eventRow(snap, source, o, options.tz)).filter((r) => overlaps(r.date, r.endDate, range) && peopleMatch(r.occurrence.participants, selected));
      // A copy cut short with no date drawn still reaches Export, which leaves it out and names it; a series with no date in the range at all does not.
      if (rows.length === 0 && !(cutHere && allowance)) continue;
      events.push(...rows);
      if (cutHere && allowance) cut.add(source.seriesId);
      if (peopleMatch(source.event.participants, selected)) {
        // Export expands the copy's edited dates under the allowance the draw spent (one object), so it leaves a copy the allowance cannot tell out of the file, named.
        if (allowance) walkAllowances.set(source.seriesId, allowance);
        // Hidden exceptions cancel their original instance using only metadata the visible master already exposes. Hidden summaries, moved starts and participants never enter export.
        exportEvents.push({ ...source.event, ...(source.event.overrides ? { overrides: source.event.overrides.map((o) => peopleMatch(o.participants ?? source.event.participants, selected) ? o : { recurrenceId: o.recurrenceId, status: 'cancelled' as const }) } : {}) });
      } else exportEvents.push(...rows.map(standalone));
    } catch (error) { issues.push({ owner: source.owner, id: source.id, code: 'event-unavailable', detail: error instanceof Error ? error.message : 'Calendar event unavailable' }); }
  }
  const live = liveItems(snap);
  if (types.has('deadline')) for (const type of ['project', 'todo'] as const) for (const item of live.get(type) ?? []) {
    if ((selected !== null && !selected.has(item.owner)) || !readable(snap, viewer, item)) continue;
    try { const row = deadlineRow(snap, item, options.tz); if (row && inRange(row.date, range)) deadlines.push(row); }
    catch (error) { issues.push({ owner: item.owner, id: item.id, code: 'deadline-unavailable', detail: error instanceof Error ? error.message : 'Calendar deadline unavailable' }); }
  }
  if (types.has('log') && member(snap, viewer)) {
    const allowed = new Set([viewer, ...(guardian(snap, viewer) ? snap.ledger.record.children.map((p) => p.pubkey) : [])]);
    const byDay = new Map<string, Live[]>();
    for (const item of live.get('entry') ?? []) {
      if (!allowed.has(item.owner) || (selected !== null && !selected.has(item.owner)) || !readable(snap, viewer, item)) continue;
      const date = str(item.fields.date);
      if (!isCalendarDate(date) || !inRange(date, range)) continue;
      const key = `${item.owner}:${date}`;
      const rows = byDay.get(key) ?? []; rows.push(item); byDay.set(key, rows);
    }
    for (const [key, entries] of byDay) {
      entries.sort((a, b) => byL(b.first, a.first) || cmp(a.id, b.id));
      const owner = entries[0]!.owner;
      const date = str(entries[0]!.fields.date);
      markers.push({ kind: 'log', key: `log:${key}`, date, endDate: date, owner, summary: peopleOf(snap).get(owner)?.name ?? '', colour: peopleOf(snap).get(owner)?.colour ?? null, entryIds: entries.map((e) => e.id), count: entries.length });
    }
  }
  events.sort(rowOrder); deadlines.sort(rowOrder); markers.sort(rowOrder);
  const rows = [...events, ...deadlines, ...markers].sort(rowOrder);
  if (rows.length > 5000) throw new RangeError('Calendar row limit exceeded');
  const days: CalendarDay[] = [];
  for (let date = range.from; date < range.to; date = addDays(date, 1)) days.push({ date, inPeriod: options.view !== 'month' || date.slice(0, 7) === options.date.slice(0, 7), rows: rows.filter((r) => r.date <= date && r.endDate >= date) });
  const exportDeadlines: CalendarDeadline[] = deadlines.map((d) => ({ itemId: qualified(d.owner, d.id), kind: d.itemType, summary: d.summary, date: d.date, ...(d.description !== null ? { description: d.description } : {}) }));
  return { range, days, rows, events, deadlines, markers, exportView: { events: exportEvents, deadlines: exportDeadlines, ...(walkAllowances.size > 0 ? { walkAllowances } : {}), ...(cut.size > 0 ? { cut } : {}) }, issues, cutShort };
}
