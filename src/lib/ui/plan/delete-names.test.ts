import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../t';
import { leaveNotice, PlanActions, takeNotice, UNDO_MS } from './actions.svelte';
import UndoToast from './UndoToast.svelte';

// Deleting says which thing is about to go, and that it went (WCAG 4.1.3).
vi.mock('../shell/shell.svelte', () => ({ shell: {} }));
const gone = { kind: 'deleted', owner: 'o', id: 'i', title: 'Buy glue' } as const;
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('deleting a to-do, a project or a habit', () => {
  it('names it in the question', () => {
    expect(t('plan.deleteTodoConfirm', { title: 'Buy glue' })).toBe('Delete "Buy glue"? It can\'t be brought back.');
    expect(t('entry.deleteProjectConfirm', { title: 'Garden' })).toContain('Delete "Garden"?');
    expect(read('./TodoItem.svelte')).toContain("t('plan.deleteTodoConfirm', { title: row.title })");
    expect(read('./ProjectView.svelte')).toContain("t('entry.deleteProjectConfirm', { title: p.title })");
    expect(t('habits.deleteConfirm', { title: 'Piano' })).toContain('Delete "Piano"?');
    expect(read('./HabitCard.svelte')).toContain("t('habits.deleteConfirm', { title: row.title })");
  });
  it('a deleted habit is named in the status region too, and only when the delete was kept', () => {
    expect(read('./HabitCard.svelte')).toMatch(/if \(await actions\.run\([^\n]*deleteHabitRequest[^\n]*\) actions\.show\(\{ kind: 'deleted', owner, id, title: name \}\);/);
  });
  it('says so in the status region, with nothing to undo, for a while', () => {
    vi.useFakeTimers();
    const actions = new PlanActions();
    actions.show(gone);
    const html = render(UndoToast, { props: { actions } }).body;
    expect(html).toContain('role="status"');
    expect(html).toContain('Deleted: Buy glue');
    expect(html).not.toContain('<button');
    vi.advanceTimersByTime(UNDO_MS);
    expect(actions.toast).toBeNull();
    vi.useRealTimers();
  });
  it('carries the word to the next screen once, for a page that is left', () => {
    leaveNotice(gone);
    expect(takeNotice()).toEqual(gone);
    expect(takeNotice()).toBeNull();
    expect(read('./ProjectView.svelte')).toContain("leaveNotice({ kind: 'deleted'");
  });
});
