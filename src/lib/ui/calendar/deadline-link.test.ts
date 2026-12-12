import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';

// A deadline on the calendar opens the item itself, not the plan list, and Back returns to the calendar the person was on.
vi.mock('../shell/shell.svelte', () => ({ shell: { setViewing: () => undefined } }));
const { default: CalendarRowItem } = await import('./CalendarRowItem.svelte');
const linkModule = await import('./navigation');
const fx = scenario().fx;
const owner = 'aa'.repeat(32);
const id = 'e'.repeat(32);
const deadline = (itemType: 'project' | 'todo') => ({
  kind: 'deadline', key: 'k', date: '2026-11-24', endDate: '2026-11-24', time: null, owner, id, itemType, summary: 'Hand in form', description: null,
  hardness: 'hard', deadline: { kind: 'hard', date: '2026-11-24' }, colour: null, completed: false,
});
const hrefOf = (body: string): string | undefined => /href="([^"]*)"/.exec(body)?.[1]?.replaceAll('&amp;', '&');
const draw = (row: object, back?: string, deadlineTo?: string): string => render(CalendarRowItem, { props: { row: row as never, ...(back ? { back } : {}), ...(deadlineTo ? { deadlineTo } : {}) } }).body;

describe('the calendar row of a deadline', () => {
  it('a to-do deadline opens that to-do', () => {
    expect(hrefOf(draw(deadline('todo')))).toBe(`/plan/todo/${id}?owner=${owner}`);
  });
  it('a project deadline still opens that project', () => {
    expect(hrefOf(draw(deadline('project')))).toBe(`/plan/project/${id}?owner=${owner}`);
  });
  it('goes where the calendar has checked it should (the Plan list for an item that is not there)', () => {
    expect(hrefOf(draw(deadline('todo'), undefined, '/plan'))).toBe('/plan');
  });
  it('remembers the calendar page it was drawn on', () => {
    const back = '/calendar?view=month&date=2026-11-24';
    expect(hrefOf(draw(deadline('todo'), back))).toBe(`/plan/todo/${id}?owner=${owner}&from=${encodeURIComponent(back)}`);
  });
});

// Spec 09: "if the item no longer exists or this profile cannot read it, the link opens the Plan list." The calendar checks the item against the
// same local data it draws the deadline from, when it builds the link; the item pages themselves never redirect (a shared project that has not synced yet must be waited for).
describe('the link of a deadline whose item is missing or unreadable', () => {
  const { deadlineLink } = linkModule;
  const mum = fx.people.mum.pubkey;
  const sam = fx.people.sam.pubkey;
  const clock = { nowSec: Date.UTC(2026, 10, 24, 12) / 1000, tz: 'UTC' };
  const back = '/calendar?view=week&date=2026-11-24';
  const row = (itemType: 'project' | 'todo', n: number, who = mum) => ({ itemType, owner: who, id: itemId(n) });
  const built = () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'create', set: { title: 'Form', owner: mum, status: 'active', deadline: { kind: 'hard', date: '2026-11-24' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'create', set: { title: 'Post it', owner: mum, deadline: { kind: 'hard', date: '2026-11-24' } } });
    return s;
  };

  it('goes to the item when it is present and readable', () => {
    const snap = snapshotOf(built());
    expect(deadlineLink(snap, mum, row('project', 1), clock, 1, back)).toBe(`/plan/project/${itemId(1)}?owner=${mum}&from=${encodeURIComponent(back)}`);
    expect(deadlineLink(snap, mum, row('todo', 2), clock, 1, back)).toBe(`/plan/todo/${itemId(2)}?owner=${mum}&from=${encodeURIComponent(back)}`);
  });
  it('goes to the Plan list when the project or to-do is not in the data', () => {
    const snap = snapshotOf(built());
    expect(deadlineLink(snap, mum, row('project', 9), clock, 1, back)).toBe('/plan');
    expect(deadlineLink(snap, mum, row('todo', 9), clock, 1, back)).toBe('/plan');
  });
  it('goes to the Plan list when it was deleted', () => {
    const s = built();
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(1), op: 'tombstone' });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tombstone' });
    const snap = snapshotOf(s);
    expect(deadlineLink(snap, mum, row('project', 1), clock, 1, back)).toBe('/plan');
    expect(deadlineLink(snap, mum, row('todo', 2), clock, 1, back)).toBe('/plan');
  });
  it("goes to the Plan list when this profile's tiers do not read it (a guardian's private item, for another viewer)", () => {
    const snap = snapshotOf(built());
    expect(deadlineLink(snap, sam, row('project', 1), clock, 1, back)).toBe('/plan');
    expect(deadlineLink(snap, sam, row('todo', 2), clock, 1, back)).toBe('/plan');
  });
});
