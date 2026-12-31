import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { HabitRow, TodoRow } from '$lib/views';

// Spec 03 §3: a change not yet confirmed shows quietly, as a small hollow mark with the words as its name. In words beside a to-do it reads as if
// somebody still has to approve the to-do. The entry page and the timeline, where proof is the subject, keep the words.
vi.mock('../shell/shell.svelte', () => ({ shell: { weekStart: 1, snap: {} } }));
const { default: TodoItem } = await import('./TodoItem.svelte');
const { default: HabitCard } = await import('./HabitCard.svelte');
const { PlanActions } = await import('./actions.svelte');

const clock = { nowSec: 1_700_000_000, tz: 'UTC' };
const shared = { id: '1'.repeat(32), owner: 'aa'.repeat(32), title: 'Fill the bird feeder', addedBy: null, l: 'a', factId: 'b'.repeat(64), can: { edit: true, delete: true, tick: true } };
const todo = (confirmation: string) => ({ ...shared, notes: null, projectId: null, deadline: { kind: 'none' }, group: 'none', done: false, doneAt: null, doneCites: [], confirmation }) as unknown as TodoRow;
const habit = (confirmation: string) => ({ ...shared, perWeek: 7, minutes: null, start: null, status: 'active', days: [], doneToday: false, doneThisWeek: 0, streak: { count: 0, unit: 'days' }, best: 0, confirmation }) as unknown as HabitRow;
const drawTodo = (c: string) => render(TodoItem, { props: { row: todo(c), actions: new PlanActions(), clock, projects: [], readOnly: false } }).body;
const drawHabit = (c: string) => render(HabitCard, { props: { row: habit(c), actions: new PlanActions(), clock, readOnly: false } }).body;

describe.each([['a to-do', drawTodo], ['a habit', drawHabit]] as const)('%s not yet confirmed', (_name, draw) => {
  it('has a mark named "Not yet confirmed", and no words on the row', () => {
    const html = draw('not-yet-confirmed');
    expect(html).toMatch(/<span class="unconfirmed-mark[^"]*" role="img" aria-label="Not yet confirmed" title="Not yet confirmed"><\/span>/);
    expect(html).not.toContain('>Not yet confirmed<');
  });
  it('has none once confirmed', () => expect(draw('confirmed')).not.toContain('unconfirmed-mark'));
});

describe('the other places', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  it('a project is marked the same way', () => {
    expect(read('./ProjectView.svelte')).toContain('<span class="unconfirmed-mark" role="img" aria-label={t(\'sync.notConfirmed\')}');
    expect(read('./ProjectView.svelte')).not.toContain('<span>{t(\'sync.notConfirmed\')}</span>');
  });
  it('the mark is hollow, in the colour of the text around it', () => expect(read('./plan.css')).toMatch(/\.unconfirmed-mark \{[^}]*border: 2px solid currentColor;[^}]*border-radius: 50%;/));
});
