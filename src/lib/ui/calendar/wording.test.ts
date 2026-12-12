import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { reminderKey } from './form';

// R9-11: counts and dates in the calendar rows read as words (spec 13 §5): no "1 journal entries", no raw ISO dates, and reminder offsets worded as the form words them.
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { profile: { role: 'adult' } }, setViewing: () => undefined } }));
const { default: CalendarRowItem } = await import('./CalendarRowItem.svelte');
const text = (row: object): string => render(CalendarRowItem, { props: { row: row as never } }).body.replace(/<[^>]*>/g, ' ');

describe('the calendar row', () => {
  it('a day with one log item has no plural to get wrong', () => {
    const body = text({ kind: 'log', key: 'k', date: '2026-10-20', endDate: '2026-10-20', owner: 'aa'.repeat(32), summary: 'Sam', colour: null, entryIds: ['e'], count: 1 });
    expect(body).toContain('Journal entries: 1');
    expect(body).not.toMatch(/1 journal entries/);
  });
  it('an event running to another day says the date in words, not as ISO text', () => {
    const body = text({ kind: 'event', key: 'k', id: 'e'.repeat(32), recurrenceId: null, owner: 'aa'.repeat(32), summary: 'Camp', allDay: true, start: { date: '2026-10-18' }, date: '2026-10-18', endDate: '2026-10-20', participants: [] });
    expect(body).toMatch(/Tuesday,? 20 October 2026/);
    expect(body).not.toContain('2026-10-20');
  });
});

describe('reminder offsets', () => {
  it('the ones the form offers use its words; any other is left to be read as minutes', () => {
    expect([0, 15, 60, 1440].map(reminderKey)).toEqual(['calendar.reminder.start', 'calendar.reminder.quarter', 'calendar.reminder.hour', 'calendar.reminder.day']);
    expect(reminderKey(7)).toBeNull();
  });
});

// Ruling 6: on another guardian's device the owner's audience config is unreadable, so the form says who reads the event instead of showing every child unticked.
const { default: CalendarFormFields } = await import('./CalendarFormFields.svelte');
const { blankCalendarForm } = await import('./form');
describe('the audience field for a guardian who does not own the event', () => {
  const props = { form: blankCalendarForm('2026-11-12', 'Europe/London'), people: [], children: [{ pubkey: 'bb'.repeat(32), name: 'Sam' }], audienceEditable: false };
  it('names the owner and does not offer the children as unticked choices', () => {
    const body = render(CalendarFormFields, { props: { ...props, audienceOwner: 'Rowan' } }).body;
    expect(body.replace(/<[^>]*>/g, ' ')).toContain('All guardians, and the children Rowan chose, can see this event. Only Rowan can change who sees it.');
    expect(body).not.toContain(`value="${'bb'.repeat(32)}"`);
  });
  it('the owner still chooses children', () => {
    expect(render(CalendarFormFields, { props }).body).toContain(`value="${'bb'.repeat(32)}"`);
  });
});
