import { calendarAccess } from '../../../app/audience-access';
import type { ProfileSession } from '../../../app/runtime';
import { cryptoRng, newId, type SaveRequest, type Snapshot } from '../../../core';
import { instantToWall, isCalendarDate, wallToInstant } from '../../../core/calendar';
import { calendarView, type CalendarEventRow } from '../../../views/calendar';
import { processFile } from '../../../platform/browser/media';
import { logPlatform, todayLocal } from '../../log/browser';
import { newEntryRequests } from '../../log/requests';
import type { CalendarForm } from '../form';
import type { CaptureFields } from './post';

export interface CaptureReview {
  fields: CaptureFields;
  check(form: CalendarForm): boolean;
  /** The `source` key of the followed calendar's event this review copies (spec C.2), when it is a copy: the editor puts it in the fact that creates or edits the event, so a calendar shared by link never publishes the copy. */
  source?: string;
  original(snap: Snapshot, viewer: string, id: string): Promise<SaveRequest | undefined>;
  /** Called once the event is saved, with the family event it became (a copy of a community event keeps a device-local link to its source here). A failure here never undoes the save. */
  saved?(owner: string, event: string): Promise<void>;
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
  const date = start === null ? form.startDate : instantToWall(start, form.zone).date;
  const day = calendarView(
    snap,
    viewer,
    { view: 'day', date, tz: form.zone, weekStartsOn: 1, filters: { types: ['event'] } },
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
