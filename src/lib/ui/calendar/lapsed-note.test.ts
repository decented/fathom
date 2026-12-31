import { describe, expect, it } from 'vitest';
import { longDate } from '../log/format';
import { lapsedNote } from './lapsed-note';

describe('the event page on a change that no longer applies', () => {
  const one = [{ recurrenceId: '2027-02-09', status: 'cancelled' as const }];
  it('tells a guardian which date, in words', () => {
    expect(lapsedNote({ canEdit: true, lapsed: one })).toBe(`A change to ${longDate('2027-02-09')} no longer applies, because the whole event was changed too.`);
    const two = lapsedNote({ canEdit: true, lapsed: [...one, { recurrenceId: '2027-02-16', summary: 'Gala' }] })!;
    expect(two).toContain(longDate('2027-02-09')); expect(two).toContain(longDate('2027-02-16'));
  });
  it('says nothing to a child, or when every change applies', () => {
    expect(lapsedNote({ canEdit: false, lapsed: one })).toBeNull();
    expect(lapsedNote({ canEdit: true, lapsed: [] })).toBeNull();
  });
});
