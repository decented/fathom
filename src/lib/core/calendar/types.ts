/** Stored local dates and minute-precision wall times; never implicit device-local time. */
export interface AllDay { readonly date: string }
export interface WallTime extends AllDay { readonly time: string; readonly tz: string }
export type CalendarTime = AllDay | WallTime;
export type Weekday = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';
export interface RecurrenceRule {
  readonly freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  readonly interval: number;
  readonly byday?: readonly Weekday[];
  readonly count?: number;
  /** Inclusive local date, independent of the event's all-day/timed shape. */
  readonly until?: string;
}
export interface EventFields {
  readonly summary: string;
  readonly description?: string;
  readonly location?: string;
  readonly start: CalendarTime;
  /** All-day end is inclusive; timed end is exclusive and may use a different zone from start. */
  readonly end?: CalendarTime;
  readonly participants?: readonly string[];
  readonly reminders?: readonly number[];
  readonly status?: 'confirmed' | 'cancelled';
}
export interface EventOverride extends Partial<EventFields> {
  /** Original start date in the series' zone, even if this occurrence was moved. */
  readonly recurrenceId: string;
}
/** Projection of a folded, readable event. Storage/authority are deliberately outside this module. */
export interface CalendarEvent extends EventFields {
  /** Opaque projection identity. Combined-vault adapters qualify the raw item by
   * authenticated vault owner (for example owner:item) and resolve overrides in
   * that source vault before assigning this shared series identity. */
  readonly eventId: string;
  readonly rrule?: string;
  readonly overrides?: readonly EventOverride[];
}
export interface Occurrence extends EventFields {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly end: CalendarTime;
  readonly status: 'confirmed' | 'cancelled';
  /** Timed occurrences expose exact instants as well as wall fields, including a second-fold end. */
  readonly startInstant?: number;
  readonly endInstant?: number;
}
/** Start-date range, inclusive from and exclusive to; maximum two calendar years. */
export interface CalendarRange { readonly from: string; readonly to: string }
export interface ExpansionOptions {
  readonly maxOccurrences?: number;
  readonly maxCandidates?: number;
  readonly includeCancelled?: boolean;
  /**
   * Zone conversions that the walks of long timed counted series (core recurrence's "drawing a window of a series") may spend in this expansion, taken from a budget
   * shared by every expansion given the same object: a followed calendar's and its copies', for an app run (`followWalkAllowance` in app/walk-allowances.ts; `calendarView` for copies). Once it is spent, a
   * walk stops where it has got to, and a window that needs it to go further is too long to tell in full. Absent: every walk is exact up to `EXPAND_REACH`.
   */
  readonly walkAllowance?: WalkAllowance;
}
/** A budget of zone conversions for walks, spent as they are made (see `ExpansionOptions.walkAllowance`). */
export interface WalkAllowance { remaining: number }
export interface CalendarDeadline {
  /** Opaque projection identity, qualified by authenticated vault owner when
   * combining vaults. A raw storage item is unique only within its vault. */
  readonly itemId: string;
  readonly kind: 'project' | 'todo';
  readonly summary: string;
  readonly date: string;
  readonly description?: string;
}
/** Caller supplies only events/deadlines visible under both access controls and view filters.
 * No vault/model input, implicit audience widening, or log-marker export is supported. */
export interface FilteredCalendarView {
  readonly events: readonly CalendarEvent[];
  readonly deadlines: readonly CalendarDeadline[];
  /**
   * The walk allowance a series was drawn on, by event id: a copy of a followed calendar's event (spec 09 C.7). Export expands the series' overrides under the same object, so what
   * the draw spent is not spent again; a walk it cuts leaves the series out of the file, named. It sits beside the events, not on them: an event's content is the key its walks are kept under.
   */
  readonly walkAllowances?: ReadonlyMap<string, WalkAllowance>;
  /** Series (by event id) the draw could not tell in full under their allowance, whether or not any of their dates fell in the range: Export leaves each out of the file and names it. */
  readonly cut?: ReadonlySet<string>;
}
export interface CalendarExportOptions {
  /** Explicit UTC basic date-time, e.g. 20261018T120000Z. Never read the clock. */
  readonly dtstamp: string;
  /** Include definitions covering every instance for self-contained RFC 5545 interchange.
   * Without them, recipients must understand the stored IANA TZIDs. */
  readonly timeZones?: readonly CalendarTimeZoneDefinition[];
}

/** Optional authoritative timezone rules supplied by the platform. No rules are invented from Intl snapshots. */
export interface CalendarZoneObservance {
  readonly kind: 'STANDARD' | 'DAYLIGHT';
  readonly start: { readonly date: string; readonly time: string };
  readonly offsetFrom: string;
  readonly offsetTo: string;
  readonly name?: string;
  readonly yearly?: {
    readonly month: number;
    readonly weekday: Weekday;
    readonly ordinal: 1 | 2 | 3 | 4 | -1;
    readonly untilUtc?: string;
  };
  readonly dates?: readonly { readonly date: string; readonly time: string }[];
}
export interface CalendarTimeZoneDefinition {
  readonly tzid: string;
  readonly observances: readonly CalendarZoneObservance[];
}
