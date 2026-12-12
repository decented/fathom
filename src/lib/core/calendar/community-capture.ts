import type { CommunityEvent } from './community';
import { blockText, lineText } from './community-text';
import { addDays, instantToWall, wallToInstant } from './index';

// A community event as the details the capture review starts from (C2, spec 09 §13 "Copy to family calendar"). The result has the shape of the review's
// `CaptureFields` (ui/calendar/capture/post.ts, which core may not import); it supplies event details only, never people, reminders or a repeat.
//
// NIP-52, checked against the NIP's text (nostr-protocol/nips 52.md, read 2026-12-01): kind 31922 `start` is an inclusive ISO date and `end` an EXCLUSIVE ISO date ("if omitted,
// the calendar event ends on the same date as `start`"); kind 31923 `start` is an inclusive and `end` an exclusive Unix timestamp in seconds, with `start_tzid` and `end_tzid`
// (the end's defaults to the start's) as IANA zone names. Fathom's all-day end is INCLUSIVE, so one day is taken off.

export interface CommunityCaptureFields {
  summary: string;
  description: string;
  location: string;
  allDay: boolean;
  startDate: string;
  startTime?: string;
  zone?: string;
  hasEnd?: boolean;
  endDate?: string;
  endTime?: string;
  endZone?: string;
}

const SUMMARY_MAX = 200;
const DESCRIPTION_MAX = 10_000;
const LOCATION_MAX = 1000;

/** The wall time of an instant (seconds, as NIP-52 has them) in `zone`, or in the fallback zone when the hint is unknown, or in UTC when the instant is ambiguous in that zone. */
function wall(seconds: number, zone: string | undefined, fallback: string): { date: string; time: string; tz: string } {
  const instant = seconds * 1000; // the calendar functions take milliseconds
  const minute = Math.floor(instant / 60_000) * 60_000;
  for (const tz of [zone, fallback]) {
    if (!tz) continue;
    try {
      const value = instantToWall(instant, tz);
      // A repeated hour (clocks going back) cannot say which instant it means; UTC always can. Wall times hold whole minutes, so compare at the minute.
      if (wallToInstant(value) === minute) return value;
      return instantToWall(instant, 'UTC');
    } catch {
      /* an unknown zone name: try the next */
    }
  }
  return instantToWall(instant, 'UTC');
}

/** The review's starting details for a community event, or undefined when its time cannot be shown (outside the supported years). `fallbackZone` is the device's zone. */
export function communityCaptureFields(event: CommunityEvent, fallbackZone: string): CommunityCaptureFields | undefined {
  const base = {
    summary: lineText(event.title).slice(0, SUMMARY_MAX),
    description: blockText(event.description).slice(0, DESCRIPTION_MAX),
    location: lineText(event.location ?? '').slice(0, LOCATION_MAX),
  };
  try {
    if (event.allDay) {
      const last = event.endDate === undefined ? undefined : addDays(event.endDate, -1);
      return last !== undefined && last > event.startDate
        ? { ...base, allDay: true, startDate: event.startDate, hasEnd: true, endDate: last }
        : { ...base, allDay: true, startDate: event.startDate };
    }
    const start = wall(event.startSeconds, event.startZone, fallbackZone);
    const fields: CommunityCaptureFields = { ...base, allDay: false, startDate: start.date, startTime: start.time, zone: start.tz };
    if (event.endSeconds !== undefined) {
      const end = wall(event.endSeconds, event.endZone ?? event.startZone, fallbackZone);
      Object.assign(fields, { hasEnd: true, endDate: end.date, endTime: end.time, endZone: end.tz });
    }
    return fields;
  } catch {
    return undefined;
  }
}
