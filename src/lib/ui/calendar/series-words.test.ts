import './detail-mocks';
import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { t } from '../t';
import { lesson, seen } from './detail-harness';
import CalendarDetail from './CalendarDetail.svelte';

beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-22T12:00:00Z')); });
afterAll(() => vi.useRealTimers());
const page = (): string => render(CalendarDetail, { props: { owner: 'aa'.repeat(32), eventId: 'e'.repeat(32) } }).body;
const buttons = (body: string): string[] => [...body.matchAll(/<(?:a class="button[^>]*|button[^>]*)>([^<]*)</g)].map((m) => m[1]!.trim());

describe('the buttons on a repeating event', () => {
  it('say what each one does when a date is open', () => {
    Object.assign(seen, { event: lesson(), role: 'guardian', url: 'http://localhost/calendar/event?occurrence=2026-12-29' });
    expect(buttons(page())).toEqual(['Change this one', 'Change this and later ones', 'Change them all', 'Cancel this one']);
  });
  it('an event that happens once is still edited or cancelled', () => {
    Object.assign(seen, { event: lesson({ rrule: undefined }), role: 'guardian', url: 'http://localhost/calendar/event' });
    expect(buttons(page())).toEqual(['Edit event', 'Cancel event']);
  });
  it('the question offers Keep it and Cancel this one, with the date in words', () => {
    const source = readFileSync(new URL('./CalendarDetail.svelte', import.meta.url), 'utf8');
    expect(source).toMatch(/cancelLabel=\{confirming === 'occurrence' \? t\('calendar\.keepIt'\) : undefined\}/);
    expect(source).toMatch(/t\('calendar\.cancelOccurrenceConfirm', \{ date: dayWords\(/);
  });
});

describe('the line at the top of a change to a repeating event', () => {
  it('says which dates are being changed', async () => {
    const { editingLine } = await import('./editing-line');
    const said = (...args: Parameters<typeof editingLine>) => { const line = editingLine(...args); return line && t(line.id as never, line.params as never); };
    const repeating = { summary: 'Swimming lesson', frequency: 'WEEKLY' as const };
    expect(said('series', repeating, null)).toBe('You are changing every Swimming lesson.');
    expect(said('occurrence', repeating, '2026-12-29')).toBe('You are changing only Tuesday 29 December.');
    expect(said('following', repeating, '2026-12-29')).toBe('You are changing Tuesday 29 December and every one after it.');
    expect(said('series', { summary: 'Call', frequency: 'none' }, null)).toBeNull();
    expect(said('series', null, null)).toBeNull();
  });
  it('is what the editor shows', () => {
    const editor = readFileSync(new URL('./CalendarEditor.svelte', import.meta.url), 'utf8');
    expect(editor).toMatch(/editingLine\(scope, editing \? original : null, recurrenceId \?\? null\)/);
  });
});
