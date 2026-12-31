import { describe, expect, it } from 'vitest';
import { t } from '../t';

describe('the question before the first event for a new set of readers', () => {
  it('is in plain words', () => {
    expect(t('calendar.audience.confirmTitle')).toBe('Share these events?');
    expect(t('calendar.audience.confirmBody', { members: 'Sam and Rowan' })).toBe('Sam and Rowan will be able to read them, and so will any other guardian.');
    expect(t('calendar.audience.confirmAction')).toBe('Continue');
  });
});
