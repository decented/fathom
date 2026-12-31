import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { t } from '../t';
import { blankCalendarForm, type CalendarForm } from './form';
import { formFault } from './form-check';
import CalendarFormFields from './CalendarFormFields.svelte';

const form = (change: Partial<CalendarForm> = {}): CalendarForm => ({ ...blankCalendarForm('2026-12-22', 'Europe/London'), summary: 'Call', ...change });
const said = (change: Partial<CalendarForm>): [string, string] | null => {
  const fault = formFault(form(change));
  return fault && [fault.field, t(fault.message)];
};

describe('a mistake in the event form', () => {
  it('nothing is wrong with an ordinary event', () => expect(formFault(form())).toBeNull());
  it('each kind of fault has its own message and names its field', () => {
    expect(said({ summary: '  ' })).toEqual(['event-summary', 'Give the event a title.']);
    expect(said({ startDate: '' })).toEqual(['event-start-date', 'Add the start date.']);
    expect(said({ startTime: '' })).toEqual(['event-start-time', 'Add the start time.']);
    expect(said({ zone: 'Mars/Olympus' })).toEqual(['event-zone', 'Fathom doesn’t know that time zone. Try a city, such as Europe/London.']);
    expect(said({ startDate: '2027-03-28', startTime: '01:30' })).toEqual(['event-start-time', 'That time doesn’t happen on that day, because the clocks change.']);
    expect(said({ hasEnd: true, endDate: '' })).toEqual(['event-end-date', 'Add the end date.']);
    expect(said({ hasEnd: true, endTime: '' })).toEqual(['event-end-time', 'Add the end time.']);
    expect(said({ hasEnd: true, endZone: 'Nowhere' })).toEqual(['event-end-zone', 'Fathom doesn’t know that time zone. Try a city, such as Europe/London.']);
    expect(said({ hasEnd: true, endDate: '2026-12-21' })).toEqual(['event-end-date', 'The end is before the start.']);
    expect(said({ hasEnd: true, endTime: '08:00' })).toEqual(['event-end-time', 'The end is before the start.']);
    expect(said({ hasEnd: true, endTime: '09:00' })).toEqual(['event-end-time', 'The end is at the same time as the start.']);
    expect(said({ allDay: true, hasEnd: true, endDate: '2026-12-21' })).toEqual(['event-end-date', 'The end is before the start.']);
    expect(said({ frequency: 'DAILY', interval: '0' })).toEqual(['event-interval', 'Type how often it repeats, as a number from 1.']);
    expect(said({ frequency: 'WEEKLY', days: ['MO'] })).toEqual(['event-repeat-days', 'Tick the day of the week the event starts on.']);
    expect(said({ frequency: 'DAILY', repeatEnd: 'until', untilDate: '2026-12-01' })).toEqual(['event-until', 'The last date is before the start.']);
    expect(said({ frequency: 'DAILY', repeatEnd: 'count', count: 'x' })).toEqual(['event-count', 'Type how many times it happens, as a number from 1.']);
  });
  it('the repeat is not checked when changing one date', () => expect(formFault(form({ frequency: 'DAILY', interval: '0' }), true)).toBeNull());
  it('the faulty field is marked and tied to the message', () => {
    const body = render(CalendarFormFields, { props: { form: form({ zone: 'Nowhere' }), people: [], children: [], fault: { field: 'event-zone' } } as never }).body;
    const zone = /<input[^>]*id="event-zone"[^>]*>/.exec(body)?.[0] ?? '';
    expect(zone).toContain('aria-invalid="true"');
    expect(zone).toContain('aria-describedby="event-fault"');
    expect(/<input[^>]*id="event-summary"[^>]*>/.exec(body)?.[0]).not.toContain('aria-invalid');
  });
  it('the editor says it beside Save event and moves to the field', () => {
    const editor = readFileSync(new URL('./CalendarEditor.svelte', import.meta.url), 'utf8');
    expect(editor).toMatch(/id="event-fault"[\s\S]{0,200}<div class="actions"><button type="submit"/);
    expect(editor).toMatch(/getElementById\([^)]*field\)\?\.focus\(\)/);
  });
});
