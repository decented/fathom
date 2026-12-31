import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { TodoRow } from '$lib/views';

// R9-05: a to-do whose row moves to another list group (the minute clock passes its deadline) is drawn by a new component; the form being typed in is
// picked up again from the plan actions rather than lost. Drawn by the server renderer (the repository has no DOM test environment).
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: {} } }));
const { default: TodoItem } = await import('./TodoItem.svelte');
const { PlanActions } = await import('./actions.svelte');

const row: TodoRow = {
  id: '1'.repeat(32), owner: 'aa'.repeat(32), title: 'Buy glue', notes: null, projectId: null, deadline: { kind: 'none' }, group: 'overdue', done: false, doneAt: null, doneCites: [],
  addedBy: null, l: 'a', factId: 'b'.repeat(64), confirmation: 'confirmed' as TodoRow['confirmation'], can: { edit: true, delete: true, tick: true } as TodoRow['can'],
};
const shown = { item: row.id, readers: [], facts: [] };
const props = (actions: InstanceType<typeof PlanActions>) => ({ row, actions, clock: { nowSec: 1_700_000_000, tz: 'UTC' }, projects: [], readOnly: false });

describe('a to-do edit form survives its row moving to another group', () => {
  it('a row with no form in progress is drawn as a row', () => {
    const html = render(TodoItem, { props: props(new PlanActions()) }).body;
    expect(html).not.toContain('<form');
  });
  it('a row whose form is in progress is drawn with it, as typed', () => {
    const actions = new PlanActions();
    actions.itemForms.set(row.id, { title: 'Buy glue and tape', notes: 'two rolls', projectId: '', kind: 'none', date: '', time: '', tz: undefined, opened: { title: 'Buy glue', notes: '', projectId: '', deadline: { kind: 'none' }, shown } });
    const html = render(TodoItem, { props: props(actions) }).body;
    expect(html).toContain('<form');
    expect(html).toContain('Buy glue and tape');
    expect(html).toContain('two rolls');
  });
});

// Review V-ui (959108a): the core tells snapshot subscribers inside `saveMany`, before the save resolves, so a deadline edit that moves the row draws it anew
// in another group while the save is still out. The form must already be gone from `itemForms` when it is written, or the new row opens as still editing; a failed save
// keeps it.
describe('saving a to-do form', () => {
  const form = { title: 'Buy glue and tape', notes: '', projectId: '', kind: 'none' as const, date: '', time: '', tz: undefined, opened: { title: 'Buy glue', notes: '', projectId: '', deadline: { kind: 'none' as const }, shown } };
  const values = { title: 'Buy glue and tape', notes: '', projectId: '', deadline: { kind: 'none' as const } };
  it('takes the form out before the save resolves, so a row drawn anew during the save opens as a row', async () => {
    const actions = new PlanActions();
    actions.itemForms.set(row.id, form);
    let drawnDuringSave: string | undefined;
    vi.spyOn(actions, 'editTodo').mockImplementation(async (_owner, _id, _values, _base, writing) => {
      // Until it is written the form is there: a question may stay open meanwhile (spec 08 §4).
      expect(actions.itemForms.has(row.id)).toBe(true);
      writing!();
      drawnDuringSave = render(TodoItem, { props: props(actions) }).body;
      return true;
    });
    expect(await actions.saveTodoForm(row.owner, row.id, values, form.opened)).toBe(true);
    expect(drawnDuringSave).not.toContain('<form');
    expect(actions.itemForms.has(row.id)).toBe(false);
  });
  it('puts the form back when the save fails', async () => {
    const actions = new PlanActions();
    actions.itemForms.set(row.id, form);
    vi.spyOn(actions, 'editTodo').mockResolvedValue(false);
    expect(await actions.saveTodoForm(row.owner, row.id, values, form.opened)).toBe(false);
    expect(actions.itemForms.get(row.id)).toEqual(form);
  });
});
