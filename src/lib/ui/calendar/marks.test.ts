import './detail-mocks';
import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import CalendarRowItem from './CalendarRowItem.svelte';

const MUM = 'aa'.repeat(32), SAM = 'bb'.repeat(32);
const event = (participants: object[]) => ({ kind: 'event', key: 'k', id: 'e'.repeat(32), recurrenceId: null, owner: MUM, summary: 'Camp', allDay: true, start: { date: '2026-12-22' }, date: '2026-12-22', endDate: '2026-12-22', participants });
const sam = { pubkey: SAM, name: 'Sam', colour: 'blue' };
const deadline = { kind: 'deadline', key: 'k', date: '2026-12-22', endDate: '2026-12-22', time: null, owner: SAM, id: 'd'.repeat(32), itemType: 'todo', summary: 'Form', hardness: 'hard', colour: 'blue', completed: false };
const draw = (row: object, more: object = {}): string => render(CalendarRowItem, { props: { row, ...more } as never }).body;

describe('the mark of a person on a calendar row', () => {
  it('carries their initial, so it does not rest on colour, and still names them', () => {
    const body = draw(event([sam]));
    expect(body).toMatch(/<text[^>]*>S<\/text>/);
    expect(body).toContain('>Sam</span>');
    expect(draw(deadline, { ownerName: 'Sam' })).toMatch(/<text[^>]*>S<\/text>/);
  });
  it('is left off Today when everything shown is the viewer’s own', async () => {
    const { onlyMine } = await import('./marks');
    expect(onlyMine([event([sam]), deadline] as never, SAM)).toBe(true);
    expect(onlyMine([event([sam, { ...sam, pubkey: MUM }])] as never, SAM)).toBe(false);
    expect(onlyMine([deadline] as never, MUM)).toBe(false);
    expect(draw(event([sam]), { unmarked: true })).not.toContain('<svg');
    const today = readFileSync(new URL('../today/TodayScreen.svelte', import.meta.url), 'utf8');
    expect(today.match(/<CalendarRowItem \{row\} \{unmarked\}/g)).toHaveLength(2);
  });
});
