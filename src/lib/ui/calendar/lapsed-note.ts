import type { CalendarEventDetail } from '../../views/calendar';
import { longDate } from '../log/format';
import { t } from '../t';

/** The event page's line about changes to single dates that no longer fit the event (spec 09 §5), or null. Only a guardian can do anything about one, so only a guardian is told. */
export function lapsedNote(detail: Pick<CalendarEventDetail, 'canEdit' | 'lapsed'>): string | null {
  if (!detail.canEdit || detail.lapsed.length === 0) return null;
  const dates = detail.lapsed.map((change) => longDate(change.recurrenceId)).join(', ');
  return t(detail.lapsed.length === 1 ? 'calendar.changeLapsed' : 'calendar.changesLapsed', { dates });
}
