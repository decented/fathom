import { describe, expect, it } from 'vitest';
import { harness } from '../../../../../test/fixtures/share-harness';
import type { ProfileSession } from '../../../app/runtime';
import { blankCalendarForm } from '../form';
import { readIcs } from './import-ics';
import { matchingEvents, updateFields } from './review';
import { repeatOffer } from './repeat-offer';

describe('looking for duplicates of an imported event (spec 09 §12)', () => {
  it('works for an all-day event whose file named a zone this device does not know', () => {
    const h = harness();
    const session = { snapshot: h.snap, fathom: () => ({ person: h.mum }), profile: { id: 'p' } } as unknown as ProfileSession;
    const [draft] = readIcs(['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'SUMMARY:Club', 'DTSTART;TZID=GMT Standard Time:20270105T090000', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'), 'Europe/Paris');
    // The guardian switches it to all day, which hides the zone box, still blank.
    const form = { ...blankCalendarForm('2026-12-01', 'Europe/Paris'), ...draft, allDay: true };
    expect(form.zone).toBe('');
    expect(matchingEvents(session, h.mum, form)).toEqual([]);
  });
});

describe('updating a saved event instead of adding one (spec 09 §12)', () => {
  const form = { ...blankCalendarForm('2027-01-05', 'Europe/London'), summary: 'Swim', startTime: '19:00' };
  const offer = repeatOffer({ frequency: 'WEEKLY', days: ['TU'] });
  const weekly = { frequency: 'WEEKLY', interval: '1', days: ['TU'], repeatEnd: 'never' };

  it('takes along a repeat the form has, and asks again about one not answered', () => {
    expect(updateFields({ ...form, ...offer }, { repeatOffer: offer }, 'repeat', false)).toMatchObject(weekly);
    const unanswered = updateFields(form, { repeatOffer: offer }, null, false);
    expect(unanswered.repeatOffer).toEqual(offer);
    expect(unanswered.frequency).toBeUndefined();
    expect(updateFields(form, { repeatOffer: offer }, 'once', false).repeatOffer).toBeUndefined();
    expect(updateFields(form, { repeatUnread: true }, null, false).repeatUnread).toBe(true);
  });

  it('gives a series no repeat, question or note', () => {
    expect(Object.keys(updateFields({ ...form, ...offer }, { repeatOffer: offer, repeatUnread: true }, 'repeat', true))).toEqual(['summary', 'startDate', 'startTime', 'zone', 'allDay']);
  });
});
