import { sha256 } from '@noble/hashes/sha2.js';
import { toHex, utf8 } from '../../../core';
import { addDays, instantToWall, type WalkAllowance } from '../../../core/calendar';
import type { CommunityEvent } from '../../../core/calendar/community';
import { lineText } from '../../../core/calendar/community-text';
import { communityAddress, type Follow } from '../../../app/communities';
import { FOLLOW_WALK_ALLOWANCE, followWalkAllowance } from '../../../app/walk-allowances';
import { LOOK_BACK_TOTAL, overlapOccurrences, type LookBack } from '../../../views/calendar';

// The community layer of the Calendar screen (spec 09 §13): the occurrences of followed calendars, drawn beside the family's and never mixed into the family's
// own view (views/calendar.ts), so reminders, export and the duplicate check never see them.

/** A community event on a viewer's calendar days. Dates are the viewer's own; `time` is empty for an all-day event. */
export interface CommunityRow {
  /** Distinct from every family row key. */
  key: string;
  follow: string;
  community: string;
  /** Stable, URL-safe name of the event within its calendar (a hash of its address). */
  event: string;
  summary: string;
  date: string;
  endDate: string;
  allDay: boolean;
  time: string;
}

/** A URL-safe name for a community event from its address text (`kind:publisher:identifier`): the address is organiser text of any shape, so the path carries a hash of it. */
export const addressKey = (address: string): string => toHex(sha256(utf8(address))).slice(0, 32);
export const eventKey = (event: Pick<CommunityEvent, 'address'>): string => addressKey(communityAddress(event));

/**
 * The days a community event occupies in the viewer's zone, or undefined when its time cannot be placed (outside the supported years).
 * An all-day event's end is exclusive (NIP-52), so its last day is the day before; a timed event's end is exclusive too, so a stop at midnight belongs to the day before.
 */
export function placement(event: CommunityEvent, tz: string): { date: string; endDate: string; allDay: boolean; time: string } | undefined {
  try {
    if (event.allDay) {
      const last = event.endDate === undefined ? event.startDate : addDays(event.endDate, -1);
      return { date: event.startDate, endDate: last > event.startDate ? last : event.startDate, allDay: true, time: '' };
    }
    const start = instantToWall(event.startSeconds * 1000, tz);
    const last = event.endSeconds === undefined ? start.date : instantToWall(event.endSeconds * 1000 - 1, tz).date;
    return { date: start.date, endDate: last > start.date ? last : start.date, allDay: false, time: start.time };
  } catch {
    return undefined;
  }
}

/** The rows of one followed calendar that touch `[from, to)` (dates; `to` exclusive) in the viewer's zone, in day then time order. */
export function communityRows(follow: Pick<Follow, 'id' | 'title'>, events: readonly CommunityEvent[], range: { from: string; to: string }, tz: string): CommunityRow[] {
  const rows: CommunityRow[] = [];
  for (const event of events) {
    const place = placement(event, tz);
    if (!place || place.date >= range.to || place.endDate < range.from) continue;
    const key = eventKey(event);
    rows.push({ key: `community:${follow.id}:${key}`, follow: follow.id, community: follow.title, event: key, summary: lineText(event.title) || event.title, ...place });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.key.localeCompare(b.key));
}

/** A row on a calendar day: it starts on or before the day and ends on or after it. */
export const rowOnDay = (row: Pick<CommunityRow, 'date' | 'endDate'>, date: string): boolean => row.date <= date && row.endDate >= date;

/** A followed series that is not drawn in full in a window: the screen says so, once for each. Its last dates cannot be told (past core recurrence's `EXPAND_REACH`), or, with
 * `long`, a date that began too long ago to be looked for may still run (`LOOK_BACK_OCCURRENCES`, `LOOK_BACK_TOTAL`). */
export interface TooLongSeries {
  key: string;
  summary: string;
  long?: true;
}

export { FOLLOW_WALK_ALLOWANCE, followWalkAllowance };

/**
 * The rows of one followed private calendar (spec 09 B.8) over `[from, to)` in the viewer's zone. An entry may repeat, with overrides, so each is expanded as the family calendar's
 * events are (`overlapOccurrences`, which looks back for long and moved occurrences, here no further than its bound) and each occurrence placed in the viewer's zone; cancelled occurrences are not drawn. Every row of a series opens the series' own page. The cost is
 * in proportion to the range, whatever the organiser's rule (`expandWindow`); a series too long to tell in full draws what it can and is listed in `tooLong`.
 * `allowance` bounds what the calendar's walks may cost (the Calendar passes the follow's `followWalkAllowance`); without one, every walk is exact up to `EXPAND_REACH`.
 */
export function privateLayer(follow: Pick<Follow, 'id' | 'title'>, events: readonly CommunityEvent[], range: { from: string; to: string }, tz: string, allowance?: WalkAllowance): { rows: CommunityRow[]; tooLong: TooLongSeries[] } {
  const rows: CommunityRow[] = [];
  const tooLong: TooLongSeries[] = [];
  const lookBack: LookBack = { dates: LOOK_BACK_TOTAL };
  const before = range.from > '0001-01-03' ? addDays(range.from, -2) : range.from;
  for (const event of events) {
    if (!event.entry) continue;
    const key = eventKey(event);
    let expansion;
    try { expansion = overlapOccurrences(event.entry, range, allowance, lookBack); } catch { continue; } // an entry that is not a valid event: no length or date the organiser chose reaches a limit
    const summary = lineText(event.entry.summary) || event.entry.summary;
    if (expansion.tooLong) tooLong.push({ key: `community:${follow.id}:${key}`, summary });
    if (expansion.long) tooLong.push({ key: `community:${follow.id}:${key}:long`, summary, long: true });
    for (const o of expansion.list) {
      if (o.end.date < before) continue; // over, whatever the zones: no conversion for a date that was only looked back at
      let place: { date: string; endDate: string; allDay: boolean; time: string };
      if (o.startInstant === undefined) {
        const last = o.end.date > o.start.date ? o.end.date : o.start.date; // an all-day end is inclusive
        place = { date: o.start.date, endDate: last, allDay: true, time: '' };
      } else {
        try {
          // The occurrence's own wall time is its start in its own zone: no conversion when the viewer shares it.
          const start = 'tz' in o.start && o.start.tz === tz ? o.start : instantToWall(o.startInstant, tz);
          const end = o.endInstant === undefined ? start.date : instantToWall(Math.max(o.startInstant, o.endInstant - 1), tz).date;
          place = { date: start.date, endDate: end > start.date ? end : start.date, allDay: false, time: start.time };
        } catch { continue; }
      }
      if (place.date >= range.to || place.endDate < range.from) continue;
      rows.push({ key: `community:${follow.id}:${key}:${o.recurrenceId}`, follow: follow.id, community: follow.title, event: key, summary: lineText(o.summary) || o.summary, ...place });
    }
  }
  return { rows: rows.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.key.localeCompare(b.key)), tooLong };
}

/** The rows of `privateLayer` alone. */
export const privateRows = (follow: Pick<Follow, 'id' | 'title'>, events: readonly CommunityEvent[], range: { from: string; to: string }, tz: string): CommunityRow[] =>
  privateLayer(follow, events, range, tz).rows;
