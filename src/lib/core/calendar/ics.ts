import type { CalendarEvent, CalendarExportOptions, CalendarTime, CalendarTimeZoneDefinition, EventFields, FilteredCalendarView, WallTime } from './types';
import { expandEvent, formatRRule, parseRRule, RecurrenceTooLong, validateCalendarEvent } from './recurrence';
import { addDays, assertDate, assertTime, daysBetween, instantToWall, isWallTime, wallToInstant } from './wall-time';

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** RFC 5545 TEXT escaping. Raw line breaks never reach content-line framing. A control character TEXT cannot carry (RFC 5545 §3.3.11: not TAB) becomes a space,
 * so one pasted form feed does not fail the export of the whole view (spec 09 §9; review R9-08). */
export function escapeIcsText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replaceAll('\\', '\\\\').replace(/\r\n|\r|\n/g, '\\n').replaceAll(';', '\\;').replaceAll(',', '\\,');
}

/** 75 UTF-8 octets, including the continuation's leading space; never splits a code point. */
export function foldIcsLine(line: string): string {
  if (/[\r\n]/.test(line)) throw new RangeError('Content lines cannot contain raw line breaks');
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    if (bytes + size > 75) {
      parts.push(current);
      current = ' ';
      bytes = 1;
    }
    current += char;
    bytes += size;
  }
  parts.push(current);
  return parts.join('\r\n');
}

function basicTime(value: { date: string; time: string }): string {
  assertDate(value.date);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)) throw new RangeError('Invalid calendar time');
  return `${value.date.replaceAll('-', '')}T${value.time.replace(':', '')}00`;
}

function timeProperty(name: string, value: CalendarTime): string {
  assertTime(value);
  return isWallTime(value) ? `${name};TZID=${value.tz}:${basicTime(value)}` : `${name};VALUE=DATE:${value.date.replaceAll('-', '')}`;
}

function utcTime(instant: number): string { return new Date(instant).toISOString().replaceAll('-', '').replaceAll(':', '').replace('.000', ''); }

function validateUtc(value: string): void {
  if (!/^\d{8}T\d{6}Z$/.test(value)) throw new RangeError('Expected a UTC basic date-time');
  assertDate(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`);
  if (Number(value.slice(9, 11)) > 23 || Number(value.slice(11, 13)) > 59 || Number(value.slice(13, 15)) > 59) throw new RangeError('Invalid UTC time');
}

function stableUid(kind: string, id: string): string {
  if (!id) throw new RangeError('Export item needs a stable id');
  return `${kind}-${encodeURIComponent(id)}@fathom`;
}

/** The last date a calendar can name, and its last second: no exclusive end can be written after either. */
const LAST_DATE = '9999-12-31', LAST_SECOND = 253_402_300_799_000;

/** The end of an all-day item, whose `last` day is included: the following DATE. On the last supported date there is none, so a one-day item has no end (a DATE start alone
 * lasts that day, RFC 5545 §3.6.1) and a longer one says how many days it lasts. */
function allDayEnd(start: string, last: string): string[] {
  if (last !== LAST_DATE) return [timeProperty('DTEND', { date: addDays(last, 1) })];
  return start === last ? [] : [`DURATION:P${daysBetween(start, last) + 1}D`];
}

/** The end of a timed event: the wall time given, or an hour after the start. A length instead where a wall time cannot say it. */
function timedEnd(fields: EventFields, start: WallTime): string {
  const from = wallToInstant(start), given = fields.end && isWallTime(fields.end) ? fields.end : null;
  if (from === null) throw new RangeError('Nonexistent calendar start');
  const exactEnd = 'endInstant' in fields && typeof fields.endInstant === 'number' ? fields.endInstant : given ? wallToInstant(given)! : from + 3_600_000;
  const duration = `DURATION:PT${(exactEnd - from) / 1000}S`;
  let end = given;
  // The hour can run past the last supported date.
  if (end === null) try { end = instantToWall(exactEnd, start.tz); } catch { return duration; }
  // A wall-only DTEND cannot express the second occurrence of a folded clock time.
  return wallToInstant(end) === exactEnd ? timeProperty('DTEND', end) : duration;
}

/** The last second of `date` in a zone, an inclusive UNTIL that keeps every start on that date. */
function lastSecondOf(date: string, tz: string): number {
  if (date !== LAST_DATE) {
    const midnight = wallToInstant({ date: addDays(date, 1), time: '00:00', tz });
    if (midnight === null) throw new UntilNotConvertible();
    return midnight - 1000;
  }
  // West of Greenwich that day ends after the last instant there is, so the series runs to that instant.
  let minute: number | null;
  try { minute = wallToInstant({ date, time: '23:59', tz }); } catch { return LAST_SECOND; }
  if (minute === null) throw new UntilNotConvertible();
  return minute + 59_000;
}

/** A timed series whose last day ends at a local midnight that does not exist (a clock change at 00:00): its UNTIL has no UTC form here, and no offset is invented. */
export class UntilNotConvertible extends RangeError {
  constructor() { super('UNTIL ends at a nonexistent local midnight; supply an earlier supported boundary'); this.name = 'UntilNotConvertible'; }
}

function eventLines(event: CalendarEvent, fields: EventFields, dtstamp: string, recurrenceId?: string): string[] {
  const lines = ['BEGIN:VEVENT', `UID:${stableUid('event', event.eventId)}`, `DTSTAMP:${dtstamp}`];
  if (recurrenceId) lines.push(timeProperty('RECURRENCE-ID', { ...event.start, date: recurrenceId }));
  lines.push(timeProperty('DTSTART', fields.start));
  lines.push(...isWallTime(fields.start) ? [timedEnd(fields, fields.start)] : allDayEnd(fields.start.date, fields.end?.date ?? fields.start.date), `SUMMARY:${escapeIcsText(fields.summary)}`);
  if (fields.description !== undefined) lines.push(`DESCRIPTION:${escapeIcsText(fields.description)}`);
  if (fields.location !== undefined) lines.push(`LOCATION:${escapeIcsText(fields.location)}`);
  lines.push(`STATUS:${(fields.status ?? 'confirmed').toUpperCase()}`);
  if (!recurrenceId && event.rrule) {
    const rule = parseRRule(event.rrule);
    let value = formatRRule(rule);
    if (rule.until && isWallTime(event.start)) {
      // Inclusive local date -> inclusive UTC boundary, preserving all starts on that date.
      value = value.replace(/UNTIL=\d{8}$/, `UNTIL=${utcTime(lastSecondOf(rule.until, event.start.tz))}`);
    }
    lines.push(`RRULE:${value}`);
  }
  for (const participant of [...new Set(fields.participants ?? [])].sort(compare)) lines.push(`ATTENDEE:urn:fathom:member:${encodeURIComponent(participant)}`);
  for (const reminder of [...new Set(fields.reminders ?? [])].sort((a, b) => a - b)) {
    // DATE alarms are relative to local midnight (RFC 5545 3.8.6.3). This
    // nominal nine-hour offset approximates Fathom's native 09:00 anchor;
    // accurate RFC minute durations can land an hour apart across DST.
    const minutes = 540 - reminder;
    const trigger = isWallTime(fields.start) ? `-PT${reminder}M` : `${minutes < 0 ? '-' : ''}PT${Math.abs(minutes)}M`;
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:${trigger}`, `DESCRIPTION:${escapeIcsText(fields.summary)}`, 'END:VALARM');
  }
  lines.push('END:VEVENT');
  return lines;
}

function zoneLines(definition: CalendarTimeZoneDefinition): string[] {
  assertTime({ date: '2000-01-01', time: '00:00', tz: definition.tzid });
  if (definition.observances.length === 0) throw new RangeError('Timezone definition needs observances');
  const lines = ['BEGIN:VTIMEZONE', `TZID:${definition.tzid}`];
  const starts = new Set<string>();
  for (const observance of [...definition.observances].sort((a, b) => compare(basicTime(a.start), basicTime(b.start)) || compare(a.kind, b.kind))) {
    if (observance.kind !== 'STANDARD' && observance.kind !== 'DAYLIGHT') throw new RangeError('Invalid timezone observance');
    const start = basicTime(observance.start);
    if (starts.has(start)) throw new RangeError('Duplicate timezone transition');
    starts.add(start);
    for (const offset of [observance.offsetFrom, observance.offsetTo]) {
      if (!/^[+-](?:[01]\d|2[0-3])[0-5]\d(?:[0-5]\d)?$/.test(offset) || /^-0000(?:00)?$/.test(offset)) throw new RangeError('Invalid timezone offset');
    }
    lines.push(`BEGIN:${observance.kind}`, `DTSTART:${start}`, `TZOFFSETFROM:${observance.offsetFrom}`, `TZOFFSETTO:${observance.offsetTo}`);
    if (observance.name !== undefined) lines.push(`TZNAME:${escapeIcsText(observance.name)}`);
    if (observance.yearly) {
      const { month, ordinal, weekday, untilUtc } = observance.yearly;
      if (!Number.isInteger(month) || month < 1 || month > 12 || ![1, 2, 3, 4, -1].includes(ordinal) || !['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].includes(weekday)) throw new RangeError('Invalid timezone annual rule');
      if (untilUtc) validateUtc(untilUtc);
      lines.push(`RRULE:FREQ=YEARLY;BYMONTH=${month};BYDAY=${ordinal}${weekday}${untilUtc ? `;UNTIL=${untilUtc}` : ''}`);
    }
    if (observance.dates?.length) lines.push(`RDATE:${[...new Set(observance.dates.map(basicTime))].sort(compare).join(',')}`);
    lines.push(`END:${observance.kind}`);
  }
  lines.push('END:VTIMEZONE');
  return lines;
}

/** An export and the series left out of it: those whose overrides' places cannot be told (`RecurrenceTooLong`, core recurrence's `EXPAND_REACH`), and those whose UNTIL
 * cannot be written (`UntilNotConvertible`). */
export interface CalendarExport {
  readonly ics: string;
  readonly skipped: readonly { readonly eventId: string; readonly summary: string }[];
}

/** Deterministic export of an already-authorized, already-filtered view. No clock, model lookup,
 * membership inference, network request, or marker serialization is performed here. A series that cannot be written (see `CalendarExport`) throws. */
export function exportCalendar(view: FilteredCalendarView, options: CalendarExportOptions): string {
  return build(view, options, false).ics;
}

/** As `exportCalendar`, for a screen: a series that cannot be written (see `CalendarExport`) is left out as a whole (its master and every override) and named in `skipped`, so one such
 * series never stops the rest of the calendar being exported. */
export function exportCalendarFile(view: FilteredCalendarView, options: CalendarExportOptions): CalendarExport {
  return build(view, options, true);
}

function build(view: FilteredCalendarView, options: CalendarExportOptions, skip: boolean): CalendarExport {
  validateUtc(options.dtstamp);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fathom//Family Calendar//EN', 'CALSCALE:GREGORIAN'];
  const eventIds = new Set<string>();
  for (const event of view.events) {
    if (eventIds.has(event.eventId)) throw new RangeError('Duplicate event id in export');
    eventIds.add(event.eventId);
    validateCalendarEvent(event);
  }
  // Each series' lines are built whole before any is kept, so a series left out leaves nothing behind (not its master, not its zone).
  const skipped: { eventId: string; summary: string }[] = [];
  const kept: { event: CalendarEvent; lines: string[] }[] = [];
  for (const event of [...view.events].sort((a, b) => compare(a.eventId, b.eventId))) {
    let own: string[];
    try {
      // A copy the draw cut short is left out whole, even when its edited dates need no walk (its rule alone would export, but the family's own view could not tell it either).
      if (view.cut?.has(event.eventId)) throw new RecurrenceTooLong();
      own = eventLines(event, event, options.dtstamp);
      for (const override of [...(event.overrides ?? [])].sort((a, b) => compare(a.recurrenceId, b.recurrenceId))) {
        // Bounded membership validation plus common materialization keeps export and views consistent.
        const date = override.start?.date ?? override.recurrenceId;
        // No window can hold an occurrence moved to the last supported date (a window's end is exclusive), so its series is left out, named.
        if (date === '9999-12-31') throw new RecurrenceTooLong();
        const allowance = view.walkAllowances?.get(event.eventId);
        const occurrence = expandEvent(event, { from: date, to: addDays(date, 1) }, { includeCancelled: true, ...(allowance ? { walkAllowance: allowance } : {}) }).find((value) => value.recurrenceId === override.recurrenceId);
        if (!occurrence) throw new RangeError('Override has no exportable occurrence');
        own.push(...eventLines(event, occurrence, options.dtstamp, override.recurrenceId));
      }
    } catch (error) {
      if (!skip || !(error instanceof RecurrenceTooLong || error instanceof UntilNotConvertible)) throw error;
      skipped.push({ eventId: event.eventId, summary: event.summary });
      continue;
    }
    kept.push({ event, lines: own });
  }
  const zones = new Set<string>();
  for (const { event } of kept) {
    if (isWallTime(event.start)) zones.add(event.start.tz);
    if (event.end && isWallTime(event.end)) zones.add(event.end.tz);
    for (const override of event.overrides ?? []) {
      if (override.start && isWallTime(override.start)) zones.add(override.start.tz);
      if (override.end && isWallTime(override.end)) zones.add(override.end.tz);
    }
  }
  const definitions = new Map<string, CalendarTimeZoneDefinition>();
  for (const zone of options.timeZones ?? []) {
    if (definitions.has(zone.tzid)) throw new RangeError('Duplicate timezone definition');
    definitions.set(zone.tzid, zone);
  }
  for (const tzid of [...zones].sort(compare)) {
    const definition = definitions.get(tzid);
    if (definition) lines.push(...zoneLines(definition));
  }
  for (const { lines: own } of kept) lines.push(...own);
  const deadlineIds = new Set<string>();
  for (const deadline of [...view.deadlines].sort((a, b) => compare(a.kind, b.kind) || compare(a.itemId, b.itemId))) {
    if (deadline.kind !== 'project' && deadline.kind !== 'todo') throw new RangeError('Invalid deadline kind');
    const uid = stableUid(deadline.kind, deadline.itemId);
    if (deadlineIds.has(uid)) throw new RangeError('Duplicate deadline in export');
    deadlineIds.add(uid);
    assertDate(deadline.date);
    if (!deadline.summary) throw new RangeError('Deadline needs a summary');
    lines.push('BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${options.dtstamp}`, timeProperty('DTSTART', { date: deadline.date }), ...allDayEnd(deadline.date, deadline.date), `SUMMARY:${escapeIcsText(deadline.summary)}`);
    if (deadline.description !== undefined) lines.push(`DESCRIPTION:${escapeIcsText(deadline.description)}`);
    lines.push('CATEGORIES:deadline', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return { ics: `${lines.map(foldIcsLine).join('\r\n')}\r\n`, skipped };
}
