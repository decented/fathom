import { calendarAccess } from '../../../app/audience-access';
import type { ProfileSession } from '../../../app/runtime';
import { cryptoRng, newId, type SaveRequest, type Snapshot } from '../../../core';
import { instantToWall, isCalendarDate, wallToInstant } from '../../../core/calendar';
import { calendarView, type CalendarEventRow } from '../../../views/calendar';
import { processFile } from '../../../platform/browser/media';
import { logPlatform, todayLocal } from '../../log/browser';
import { deviceClock } from '../../plan/browser';
import { newEntryRequests } from '../../log/requests';
import type { CalendarForm } from '../form';
import type { CaptureFields, PostFields } from './post';
import type { RepeatAnswer, RepeatOffer } from './repeat-offer';

export interface CaptureReview {
  fields: CaptureFields;
  /** A repeat the post seems to state: the editor asks about it above Save, and sets it only when the person says so. */
  repeatOffer?: RepeatOffer;
  /** The post mentions a repeat or a length that could not be read for certain: the editor says so beside the repeat. */
  repeatUnread?: boolean;
  /** The text it was read from, to check either against; none for a photo, which the review shows. */
  post?: string;
  check(form: CalendarForm): boolean;
  /** The `source` key of the followed calendar's event this review copies (spec C.2), when it is a copy: the editor puts it in the fact that creates or edits the event, so a calendar shared by link never publishes the copy. */
  source?: string;
  original(snap: Snapshot, viewer: string, id: string): Promise<SaveRequest | undefined>;
  /** Called once the event is saved, with the family event it became (a copy of a community event keeps a device-local link to its source here). A failure here never undoes the save. */
  saved?(owner: string, event: string): Promise<void>;
}

/**
 * What the review of an update to a saved event starts with: what the form has, its repeat too, and a question or note about one that still stands.
 * A saved series is changed one date at a time, which has no repeat of its own, so nothing about one is taken along.
 */
export function updateFields(form: CalendarForm, asked: Pick<CaptureReview, 'repeatOffer' | 'repeatUnread'>, answer: RepeatAnswer, series: boolean): PostFields {
  const fields: CaptureFields = {
    summary: form.summary,
    startDate: form.startDate,
    startTime: form.startTime,
    zone: form.zone,
    allDay: form.allDay,
    ...(form.location ? { location: form.location } : {}),
    ...(form.description ? { description: form.description } : {}),
    ...(form.hasEnd ? { hasEnd: true, endDate: form.endDate, endTime: form.endTime, endZone: form.endZone } : {}),
  };
  if (series) return fields;
  const { frequency, interval, days, repeatEnd, untilDate, count } = form;
  return {
    ...fields,
    ...(frequency === 'none' ? {} : { frequency, interval, days: [...days], repeatEnd, untilDate, count }),
    ...(asked.repeatOffer && answer !== 'once' ? { repeatOffer: asked.repeatOffer } : {}),
    ...(asked.repeatUnread ? { repeatUnread: true as const } : {}),
  };
}

function similar(a: string, b: string): boolean {
  const words = (s: string) =>
    new Set(
      s
        .toLocaleLowerCase('en-GB')
        .normalize('NFKC')
        .match(/[\p{L}\p{N}]+/gu) ?? [],
    );
  const left = words(a),
    right = words(b);
  return left.size > 0 && [...left].filter((word) => right.has(word)).length / Math.max(left.size, right.size) >= 0.66;
}

export function matchingEvents(session: ProfileSession, viewer: string, form: CalendarForm): CalendarEventRow[] {
  const snap = session.snapshot();
  if (!snap || !isCalendarDate(form.startDate) || !form.summary.trim()) return [];
  const start = form.allDay ? null : wallToInstant({ date: form.startDate, time: form.startTime, tz: form.zone });
  if (!form.allDay && start === null) return [];
  const end =
    start === null
      ? null
      : form.hasEnd
        ? wallToInstant({ date: form.endDate, time: form.endTime, tz: form.endZone })
        : start + 3_600_000;
  // An all-day draft has no zone of its own (its hidden box may be blank), so the day is looked at in the device's.
  const tz = form.allDay ? deviceClock().tz : form.zone;
  const date = start === null ? form.startDate : instantToWall(start, tz).date;
  const day = calendarView(
    snap,
    viewer,
    { view: 'day', date, tz, weekStartsOn: 1, filters: { types: ['event'] } },
    calendarAccess(snap, session.fathom(), session.profile.id),
  );
  return day.events.filter(
    (row) =>
      row.occurrence.status !== 'cancelled' &&
      similar(form.summary, row.summary) &&
      (row.allDay || start === null || (row.occurrence.startInstant! < end! && start < row.occurrence.endInstant!)),
  );
}

export async function privateOriginal(
  snap: Snapshot,
  viewer: string,
  event: string,
  source: string | File,
  title: string,
): Promise<SaveRequest> {
  if (!snap.ledger.record.guardians.some((g) => g.pubkey === viewer)) throw new Error('Guardian required');
  const photo =
    typeof source === 'string'
      ? null
      : await processFile(
          {
            name: source.name,
            mime: source.type,
            size: source.size,
            read: async () => new Uint8Array(await source.arrayBuffer()),
          },
          logPlatform().media,
        );
  const [entry] = newEntryRequests({
    snap,
    owner: viewer,
    id: newId(cryptoRng),
    sharedProjectLinked: false,
    newProjects: [],
    blobs: photo?.blobs ?? [],
    values: {
      date: todayLocal(),
      title: title.slice(0, 80),
      text: typeof source === 'string' ? source : '',
      media: photo ? [photo.ref] : [],
      projectIds: [],
      eventIds: [event],
    },
  });
  if (entry?.tierName !== 'private') throw new Error('Private source required');
  return entry;
}
