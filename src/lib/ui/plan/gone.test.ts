import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import type { HabitRow, TodoRow } from '$lib/views';
import { editPortfolioRequests } from '../timeline/portfolio-requests';
import { editHabitRequest, habitStatusRequest } from './habit-requests';

// Saving a project, to-do, habit or portfolio that was deleted on another device is refused with a message, and the form stays with what was typed
// (07 §6 states the same for entries). A to-do or habit is edited in its row, which goes with the item, so the open form is drawn on its own.
const s = scenario();
s.standardFamily();
const mum = s.fx.people.mum.pubkey;
s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'create', set: { title: 'Buy glue', owner: mum, deadline: { kind: 'none' } } });
s.fact('mumPhone', 'mum', 'private', { type: 'habit', item: itemId(2), op: 'create', set: { title: 'Push-ups', owner: mum, per_week: 7, status: 'active' } });
s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(3), op: 'create', set: { title: 'Shed', owner: mum, deadline: { kind: 'none' }, status: 'active' } });
s.fact('mumPhone', 'mum', 'private', { type: 'portfolio', item: itemId(4), op: 'create', set: { title: 'Autumn', date_from: '2023-09-01', date_to: '2023-10-31', items: [itemId(9)] } });
const live = snapshotOf(s);
for (const [i, type] of ['todo', 'habit', 'project', 'portfolio'].entries()) s.fact('mumPhone', 'mum', 'private', { type, item: itemId(i + 1), op: 'tombstone' } as never);
const deleted = snapshotOf(s);

const state = vi.hoisted(() => ({ snap: null as unknown, saved: [] as unknown[] }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  snap: { profile: null, session: { fathom: () => ({ snapshot: () => state.snap, saveMany: async (r: unknown) => { state.saved.push(r); return { ok: true }; } }) } },
  weekStart: 1,
} }));
const { PlanActions } = await import('./actions.svelte');
const { default: GoneForms } = await import('./GoneForms.svelte');

const todoValues = { title: 'Buy glue and tape', notes: '', projectId: '', deadline: { kind: 'none' as const } };
const projectValues = { title: 'Big shed', description: 'long words', deadline: { kind: 'none' as const } };
const habitValues = { title: 'Sit-ups', perWeek: 7, minutes: 15, start: '' };
const portfolioValues = { title: 'Winter', dateFrom: '2023-09-01', dateTo: '2023-10-31', items: [itemId(9)], overall: '', itemNotes: {}, includePhotos: {} };
type Actions = InstanceType<typeof PlanActions>;
const saves: [string, (a: Actions) => Promise<boolean>][] = [
  ['to-do', (a) => a.editTodo(mum, itemId(1), todoValues)],
  ['habit', (a) => a.editing(mum, itemId(2), 'habit', (snap) => [editHabitRequest(snap, mum, itemId(2), habitValues)])],
  ['stopping a habit', (a) => a.editing(mum, itemId(2), 'habit', (snap) => [habitStatusRequest(snap, mum, itemId(2), 'archived')])],
  ['project', (a) => a.editProject(mum, itemId(3), projectValues, false)],
  ['portfolio', (a) => a.editing(mum, itemId(4), 'portfolio', (snap) => editPortfolioRequests(snap, mum, itemId(4), portfolioValues, mum))],
];

describe('saving something deleted on another device', () => {
  it.each(saves)('%s: refused with a plain message, nothing written', async (_, save) => {
    const actions = new PlanActions();
    state.snap = deleted;
    state.saved = [];
    expect(await save(actions)).toBe(false);
    expect(actions.error).toBe('This was deleted on another device, so your changes could not be saved. What you wrote is still here.');
    expect(state.saved).toEqual([]);
  });
  it('nothing changed in something still there is success', async () => {
    const actions = new PlanActions();
    state.snap = live;
    expect(await actions.editTodo(mum, itemId(1), { ...todoValues, title: 'Buy glue' })).toBe(true);
    expect(actions.error).toBeNull();
  });
});

const todoRow = { id: itemId(1), owner: mum, title: 'Buy glue', notes: null, projectId: null, deadline: { kind: 'none' }, done: false, addedBy: null, can: { edit: true, delete: true, tick: true } } as unknown as TodoRow;
const habitRow = { id: itemId(2), owner: mum, title: 'Push-ups', perWeek: 7, minutes: null, start: null, status: 'active', days: [], doneToday: false, addedBy: null, can: { edit: true, delete: true, tick: true } } as unknown as HabitRow;
function typed(): Actions {
  const actions = new PlanActions();
  actions.itemForms.set(todoRow.id, { row: todoRow, title: 'Buy glue and tape', notes: '', projectId: '', kind: 'none', date: '', time: '', tz: undefined, opened: { ...todoValues, title: 'Buy glue', shown: { item: todoRow.id, readers: [], facts: [] } } });
  actions.habitForms.set(habitRow.id, { row: habitRow, title: 'Sit-ups', perWeek: 7, minutes: 15, start: '', opened: { ...habitValues, title: 'Push-ups' } });
  return actions;
}
const draw = (actions: Actions, snap: unknown): string => render(GoneForms, { props: { snap: snap as never, actions, clock: { nowSec: 1_700_000_000, tz: 'UTC' }, projects: [], readOnly: false } }).body;

describe('the screens use the check', () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
  it('habit save and stop, and the portfolio builder', () => {
    expect(source('./HabitCard.svelte').match(/actions\.editing\(row\.owner, row\.id, 'habit'/g)).toHaveLength(2);
    expect(source('../timeline/PortfolioBuilder.svelte')).toContain("actions.editing(owner, id, 'portfolio'");
  });
});

describe('a form whose row has gone', () => {
  it('is drawn on its own, as typed', () => {
    const html = draw(typed(), deleted);
    expect(html).toContain('Buy glue and tape');
    expect(html).toContain('Sit-ups');
    expect(html.match(/<form/g)).toHaveLength(2);
  });
  it('is not drawn a second time while its row is still there', () => {
    expect(draw(typed(), live)).not.toContain('<form');
  });
  it('goes when it is closed', () => {
    const actions = typed();
    actions.closeForm(todoRow.id);
    actions.closeForm(habitRow.id);
    expect(draw(actions, deleted)).not.toContain('<form');
  });
  it.each(['./PlanScreen.svelte', './ProjectView.svelte', './TodoView.svelte', '../today/TodayScreen.svelte', './HabitsScreen.svelte'])('%s draws it', (file) => {
    expect(readFileSync(new URL(file, import.meta.url), 'utf8')).toContain('<GoneForms ');
  });
});
