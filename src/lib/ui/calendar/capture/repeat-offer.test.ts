import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import { blankCalendarForm } from '../form';
import { fieldsAndOffer, repeatOffer, repeatOfferWords } from './repeat-offer';
import RepeatOffer from './RepeatOffer.svelte';

const thursday = repeatOffer({ frequency: 'WEEKLY', days: ['TH'] });

it('says the whole repeat in words, its end always, and the year of a last date also in that year', () => {
  expect(repeatOfferWords(thursday)).toBe('every Thursday, with no end date');
  expect(repeatOfferWords(repeatOffer({ frequency: 'WEEKLY', days: ['TU'], repeatEnd: 'until', untilDate: '2027-01-12' }))).toBe('every Tuesday until 12 January 2027');
  expect(repeatOfferWords(repeatOffer({ frequency: 'WEEKLY', days: ['TU'], repeatEnd: 'until', untilDate: `${new Date().getFullYear()}-06-05` }))).toContain(String(new Date().getFullYear()));
  expect(repeatOfferWords(repeatOffer({ frequency: 'WEEKLY', days: ['MO', 'TU', 'TH'], repeatEnd: 'count', count: '12' }))).toBe('every Monday, Tuesday and Thursday, 12 times');
  expect(repeatOfferWords(repeatOffer({ frequency: 'WEEKLY', interval: '2', days: ['FR'] }))).toBe('every 2 weeks on Friday, with no end date');
  expect(repeatOfferWords(repeatOffer({ frequency: 'MONTHLY', interval: '3' }))).toBe('every 3 months, with no end date');
});

it('sets exactly what it said: whatever was in the repeat fields before goes', () => {
  const form = { ...blankCalendarForm('2026-12-03', 'Europe/London'), interval: '3', days: ['MO' as const], repeatEnd: 'count' as const, count: '4' };
  expect({ ...form, ...thursday }).toMatchObject({ startDate: '2026-12-03', frequency: 'WEEKLY', interval: '1', days: ['TH'], repeatEnd: 'never' });
});

it('takes a repeat that a model read out of the event’s fields and offers it, and one that happens once is no repeat', () => {
  const read = { summary: 'Chess', startDate: '2027-01-07', frequency: 'WEEKLY' as const, interval: '1', days: ['TH' as const] };
  expect(fieldsAndOffer(read)).toEqual({ summary: 'Chess', startDate: '2027-01-07', repeatOffer: thursday });
  expect(fieldsAndOffer({ ...read, repeatEnd: 'count', count: '1' })).toEqual({ summary: 'Chess', startDate: '2027-01-07' });
  expect(fieldsAndOffer({ summary: 'Chess', repeatUnread: true })).toEqual({ summary: 'Chess', repeatUnread: true });
});

it('offers nothing a model read from a text that leaves the repeat in doubt, and says so instead', () => {
  const read = { summary: 'Chess', startDate: '2027-01-07', frequency: 'WEEKLY' as const, days: ['TH' as const] };
  expect(fieldsAndOffer(read, true)).toEqual({ summary: 'Chess', startDate: '2027-01-07', repeatUnread: true });
  expect(fieldsAndOffer({ summary: 'Chess' }, true)).toEqual({ summary: 'Chess', repeatUnread: true });
});

it('shows the offer as a named group with two plain buttons, neither of which saves, and the post’s text beside it', () => {
  const { body } = render(RepeatOffer, { props: { offer: thursday, repeats: false, post: 'Chess <b>every Thursday</b>', onrepeat: () => {} } });
  // The line is on the page before its words are, so that a screen reader says them (the words themselves: calendar-capture.spec.ts).
  expect(body).toMatch(/role="group" aria-labelledby="repeat-offer"[^>]*>\s*<p id="repeat-offer" role="status"/);
  expect([...body.matchAll(/<button type="button"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual(['Repeat it', 'Just this once']);
  expect(body).toMatch(/<details[\s\S]*Chess &lt;b>every Thursday/);
  // Set by hand already: there is nothing left to offer and no empty group, but the post can still be opened.
  const set = render(RepeatOffer, { props: { offer: thursday, repeats: true, post: 'Chess every Thursday', onrepeat: () => {} } }).body;
  expect(set).not.toContain('<button');
  expect(set).not.toMatch(/role="group"|aria-labelledby|class="offer/);
  expect(set).toMatch(/<p id="repeat-offer"[^>]* hidden/);
  expect(set).toMatch(/<details[\s\S]*Chess every Thursday/);
});
