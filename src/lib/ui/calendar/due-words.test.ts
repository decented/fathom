import { describe, expect, it } from 'vitest';
import { t } from '../t';

describe('the words for a deadline', () => {
  it('are Due and Aim for, on the calendar and in the reminder help', () => {
    expect(t('calendar.hardDeadline')).toBe('Due');
    expect(t('calendar.softDeadline')).toBe('Aim for');
    for (const id of ['reminders.deadlineHelp', 'reminders.childDeadlines'] as const) expect(t(id)).not.toMatch(/hard deadline|soft deadline/i);
  });
});
