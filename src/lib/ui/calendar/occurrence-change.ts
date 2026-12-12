import { addDays, expandEvent, instantToWall, type CalendarEvent, type Occurrence } from '../../core/calendar';
import { clockLabel, weekdayName } from '../log/format';
import { t } from '../t';

/** Compare the visible occurrence with what the unedited series scheduled on its original date. */
export function occurrenceChange(series: CalendarEvent, occurrence: Occurrence, tz: string): string | null {
  const patch = series.overrides?.find(item => item.recurrenceId === occurrence.recurrenceId);
  if (!patch || (!patch.start && !patch.end)) return null;
  const usual = expandEvent({ ...series, overrides: [] }, {
    from: occurrence.recurrenceId, to: addDays(occurrence.recurrenceId, 1),
  }).find(item => item.recurrenceId === occurrence.recurrenceId);
  if (!usual) return null;
  if (occurrence.startInstant === undefined) return null;
  const day = weekdayName(instantToWall(occurrence.startInstant, tz).date);
  for (const field of ['startInstant', 'endInstant'] as const) {
    const before = usual[field], after = occurrence[field];
    if (before === undefined || after === undefined || before === after) continue;
    const original = instantToWall(before, tz).time, changed = instantToWall(after, tz).time;
    if (original === changed) continue;
    const words = { day, time: clockLabel(changed), usual: clockLabel(original) };
    return field === 'startInstant' ? t('calendar.changedStart', words) : t('calendar.changedFinish', words);
  }
  return null;
}
