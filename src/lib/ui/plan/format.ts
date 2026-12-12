import { deadlineIn } from '../../views/time';
import type { Deadline } from '../../views';
import { longDate } from '../log/format';
import { t } from '../t';

// Wording for the Plan screens (spec 08 §1: overdue is shown as overdue, never with shaming language).

/** "Due Tuesday 14 October 2026" or "... at 10:30"; empty for no deadline. */
export function deadlineText(d: Deadline, tz: string): string {
  if (d.kind === 'none') return '';
  const local = deadlineIn(d, tz);
  const date = longDate(local.date);
  return local.time !== undefined ? t('plan.dueAt', { date, time: local.time }) : t('plan.due', { date });
}
