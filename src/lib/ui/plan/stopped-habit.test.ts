import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { PlanActions } from './actions.svelte';
import UndoToast from './UndoToast.svelte';

// A stopped habit leaves its place: the status line says which, with Undo. The folded lists look like something to open.
vi.mock('../shell/shell.svelte', () => ({ shell: {} }));
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const stopped = { kind: 'stopped', owner: 'o', id: 'i', title: 'Push-ups' } as const;

describe('stopping a habit', () => {
  it('says so, with Undo, on the Habits page', () => {
    const actions = new PlanActions();
    actions.show(stopped);
    const html = render(UndoToast, { props: { actions } }).body;
    expect(html).toContain('Stopped: Push-ups');
    expect(html).toContain('Undo');
    actions.clearToast();
    expect(read('./HabitCard.svelte')).toContain("actions.show({ kind: 'stopped'");
    expect(read('./HabitsScreen.svelte')).toContain('<UndoToast {actions} />');
  });
  it('starts it again on Undo', async () => {
    const actions = new PlanActions();
    const run = vi.spyOn(actions, 'run').mockResolvedValue(true);
    const tick = vi.spyOn(actions, 'tick');
    actions.show(stopped);
    await actions.undo();
    expect(run).toHaveBeenCalledTimes(1);
    expect(tick).not.toHaveBeenCalled();
    expect(actions.toast).toBeNull();
  });
});

describe.each(['./TodoList.svelte', './HabitsScreen.svelte', '../today/DayTray.svelte'])('the folded list in %s', (file) => {
  it('keeps the browser’s arrow', () => {
    const summary = /\n  summary \{([^}]*)\}/.exec(read(file))![1]!;
    expect(summary).not.toContain('display: flex');
    expect(summary).toContain('align-content: center');
  });
});
