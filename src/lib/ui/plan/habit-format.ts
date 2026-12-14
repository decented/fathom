import type { HabitRow, HabitRun } from '$lib/views';
import { t } from '../t';

// How a habit is described (spec 08 §7). A run is only ever shown as something gained: nothing is said about a run that ended or a day missed.

/** "Every day", "Once a week" or "3 days a week". */
export function frequencyText(perWeek: number): string {
  if (perWeek >= 7) return t('habits.everyDay');
  return perWeek === 1 ? t('habits.onceAWeek') : t('habits.daysAWeek', { count: perWeek });
}

/** The run still going, once it is at least two long; null before that. */
export function streakText(run: HabitRun): string | null {
  if (run.count < 2) return null;
  return run.unit === 'day' ? t('habits.streakDays', { count: run.count }) : t('habits.streakWeeks', { count: run.count });
}

/** The longest run, when it is longer than the one still going. */
export function bestText(row: Pick<HabitRow, 'best' | 'streak'>): string | null {
  if (row.best.count < 2 || row.best.count <= row.streak.count) return null;
  return row.best.unit === 'day' ? t('habits.bestDays', { count: row.best.count }) : t('habits.bestWeeks', { count: row.best.count });
}

export const totalText = (days: number): string => (days === 1 ? t('habits.totalOne') : t('habits.total', { count: days }));
