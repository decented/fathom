import { untrack } from 'svelte';
import { cryptoRng, newId, type SaveRequest, type Snapshot } from '../../core';
import { saveErrorMessage } from '../log/errors';
import { shell } from '../shell/shell.svelte';
import { t } from '../t';
import type { DeadlineKind } from './forms';
import {
  deleteItemRequest,
  editProjectRequests,
  editTodoRequests,
  newProjectRequest,
  newTodoRequest,
  type ProjectStatus,
  type ProjectValues,
  projectStatusRequest,
  tickRequest,
  type TodoValues,
} from './requests';

// What the Plan screens do (spec 08 §2-§4): every save is a user action, built from the newest snapshot at the moment of the click and
// written with `saveMany` (one commit, so a sharing move is all or nothing). A screen reads `error` and `toast`.

/** Spec 08 §5: a tick shows an undo for ten seconds. */
export const UNDO_MS = 10_000;

export interface TickedTodo {
  owner: string;
  id: string;
  title: string;
}

/** A to-do edit form as typed so far, with the values it opened with (R9-01). */
export interface TodoForm {
  title: string;
  notes: string;
  projectId: string;
  kind: DeadlineKind;
  date: string;
  time: string;
  tz: string | undefined;
  opened: TodoValues;
}

export class PlanActions {
  /**
   * The to-do edit forms in progress, by to-do id. A row that moves to another group (the minute clock passes its deadline, a sync changes it) is
   * drawn by a new component, which picks its form up from here instead of losing what was typed (R9-05).
   */
  readonly itemForms = new Map<string, TodoForm>();
  /** The last save's problem, as a message; cleared by the next action. */
  error = $state<string | null>(null);
  /** The to-do just ticked, while its ten seconds last. */
  toast = $state<TickedTodo | null>(null);
  /** How many to-do edit forms are open. Each shows `error` itself, so the list's own alert stays quiet while any is (one alert, not two). */
  itemEdits = $state(0);
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Builds the requests from the newest snapshot and writes them in one commit. True when they were saved (or there was nothing to save). */
  async run(build: (snap: Snapshot) => (SaveRequest | null)[]): Promise<boolean> {
    this.error = null;
    try {
      const fathom = shell.snap.session?.fathom();
      const snap = fathom?.snapshot() ?? null;
      if (!fathom || snap === null) {
        this.error = t('errors.saveFailed');
        return false;
      }
      const reqs = build(snap).filter((r): r is SaveRequest => r !== null);
      if (reqs.length === 0) return true;
      const r = await fathom.saveMany(reqs);
      if (!r.ok) {
        this.error = saveErrorMessage(r);
        return false;
      }
      return true;
    } catch {
      this.error = t('errors.saveFailed');
      return false;
    }
  }

  /** Ticks (`on`) or unticks a to-do. A tick starts the undo toast. */
  async tick(todo: TickedTodo, on: boolean): Promise<boolean> {
    const ok = await this.run((snap) => [tickRequest(snap, todo.owner, todo.id, on ? 'tick' : 'untick')]);
    if (!ok) return false;
    this.clearToast();
    if (on) {
      this.toast = todo;
      this.timer = setTimeout(() => this.clearToast(), UNDO_MS);
    }
    return true;
  }

  /** The toast's Undo: an `untick` fact (spec 08 §5). */
  async undo(): Promise<void> {
    const todo = this.toast;
    if (todo === null) return;
    this.clearToast();
    await this.tick(todo, false);
  }

  clearToast(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.toast = null;
  }

  /** A to-do edit form is open until the returned function is called. */
  beginItemEdit(): () => void {
    untrack(() => (this.itemEdits += 1));
    return () => untrack(() => (this.itemEdits -= 1));
  }

  dispose(): void {
    this.clearToast();
  }

  addTodo(owner: string, values: TodoValues): Promise<boolean> {
    const id = newId(cryptoRng);
    return this.run((snap) => [newTodoRequest(snap, owner, id, values)]);
  }

  /** `base`: the values the form opened with, so a change made elsewhere meanwhile is not put back (R9-01). */
  editTodo(owner: string, id: string, values: TodoValues, base?: TodoValues): Promise<boolean> {
    return this.run((snap) => editTodoRequests({ snap, owner, id, values, ...(base ? { base } : {}), rng: cryptoRng }));
  }

  /**
   * Saves a to-do edit form in progress (`itemForms`), with the values it opened with. The form is taken out before the save: the core tells snapshot
   * subscribers inside `saveMany`, before it resolves, so a deadline edit that moves the row draws it anew in another group meanwhile, and that row must
   * open as a row, not as a form (review V-ui). A failed save puts the form back.
   */
  async saveTodoForm(owner: string, id: string, values: TodoValues, opened?: TodoValues): Promise<boolean> {
    const form = this.itemForms.get(id);
    this.itemForms.delete(id);
    const ok = await this.editTodo(owner, id, values, opened);
    if (!ok && form !== undefined && !this.itemForms.has(id)) this.itemForms.set(id, form);
    return ok;
  }

  deleteTodo(owner: string, id: string): Promise<boolean> {
    return this.run((snap) => [deleteItemRequest(snap, owner, id, 'todo')]);
  }

  /** Creates a project; resolves its id, or null when the save failed. */
  async createProject(owner: string, values: ProjectValues, shared: boolean): Promise<string | null> {
    const id = newId(cryptoRng);
    return (await this.run((snap) => [newProjectRequest(snap, owner, id, values, shared)])) ? id : null;
  }

  /** `base`: the values the form opened with (R9-01), as for `editTodo`. */
  editProject(owner: string, id: string, values: ProjectValues, shared: boolean, base?: ProjectValues & { shared: boolean }): Promise<boolean> {
    return this.run((snap) => editProjectRequests({ snap, owner, id, values, shared, ...(base ? { base } : {}), rng: cryptoRng }));
  }

  setStatus(owner: string, id: string, status: ProjectStatus): Promise<boolean> {
    return this.run((snap) => [projectStatusRequest(snap, owner, id, status)]);
  }

  deleteProject(owner: string, id: string): Promise<boolean> {
    return this.run((snap) => [deleteItemRequest(snap, owner, id, 'project')]);
  }
}

/** Call while a component initialises: its tick timer is dropped when it goes. */
export function createPlanActions(): PlanActions {
  const actions = new PlanActions();
  $effect(() => () => actions.dispose());
  return actions;
}

/**
 * Marks an editor open while `active()` holds, so nothing replaces the page under it (spec 14 §7): a form with something typed in it is
 * not thrown away by a style change arriving from another tab. Released when the component goes. Call while a component initialises.
 */
export function holdEditingWhile(active: () => boolean): void {
  let end: (() => void) | null = null;
  $effect(() => {
    const on = active();
    untrack(() => {
      if (on && end === null) end = shell.beginEditing();
      else if (!on && end !== null) {
        end();
        end = null;
      }
    });
  });
  $effect(() => () => {
    end?.();
    end = null;
  });
}
