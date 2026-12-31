import type { MessageId } from '../t';
import { dayWords } from './day-words';
import type { CalendarForm } from './form';

/** The line at the top of a change to a repeating event, saying which dates it changes. `original` is the form as the event stands, null for a new event. */
export function editingLine(scope: 'series' | 'occurrence' | 'following', original: (Pick<CalendarForm, 'summary' | 'frequency'> & { startDate?: string }) | null, recurrenceId: string | null): { id: MessageId; params: Record<string, string> } | null {
  // One date that was moved is named by where it is now.
  const date = (scope === 'occurrence' && original?.startDate) || recurrenceId;
  if (scope !== 'series') return date ? { id: scope === 'occurrence' ? 'calendar.changingOne' : 'calendar.changingFollowing', params: { date: dayWords(date) } } : null;
  return original && original.frequency !== 'none' ? { id: 'calendar.changingAll', params: { title: original.summary } } : null;
}
