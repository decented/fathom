import { untrack } from 'svelte';
import { cryptoRng, type FactType, newId, type SaveRequest, type Snapshot } from '../../core';
import type { HabitRow, TodoRow } from '$lib/views';
import { saveErrorMessage } from '../log/errors';
import { saveShown } from '../share/ask';
import type { Shown } from '../share/widening';
import { shell } from '../shell/shell.svelte';
import { t } from '../t';
import type { DeadlineKind } from './forms';
import { habitStatusRequest } from './habit-requests';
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
  tierOf,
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

/** What the status line under a list says for a while: a to-do ticked or a habit stopped, which can be undone, or something deleted. */
export type Notice = TickedTodo & { kind?: 'stopped' | 'deleted' };

// A notice for the screen that comes next, when the one that acted is left.
let left: Notice | null = null;
export function leaveNotice(notice: Notice): void {
  left = notice;
}
export function takeNotice(): Notice | null {
  const notice = left;
  left = null;
  return notice;
}

/** The thing a form is editing was deleted on another device: the save is refused, so the form stays with what was typed. */
class Gone extends Error {}

/** A habit edit form as typed so far, with its row and the values it opened with. */
export interface HabitForm {
  row: HabitRow;
  title: string;
  perWeek: number;
  minutes: number;
  start: string;
  opened: { title: string; perWeek: number; minutes: number; start: string };
}

/** A to-do edit form as typed so far, with the values it opened with (R9-01). */
export interface TodoForm {
  /** The row it was opened on, to draw the form from should the to-do be deleted elsewhere. */
  row?: TodoRow;
  title: string;
  notes: string;
  projectId: string;
  kind: DeadlineKind;
  date: string;
  time: string;
  tz: string | undefined;
  /** With who could read the to-do then (08 §4 "The question"). */
  opened: TodoValues & { shown: Shown };
}

export class PlanActions {
  /**
   * The to-do edit forms in progress, by to-do id. A row that moves to another group (the minute clock passes its deadline, a sync changes it) is
   * drawn by a new component, which picks its form up from here instead of losing what was typed (R9-05).
   */
  readonly itemForms = new Map<string, TodoForm>();
  /** The habit edit forms in progress, by habit id, kept for the same reason. */
  readonly habitForms = new Map<string, HabitForm>();
  /** Counts the times a form was put back or closed, which the maps themselves do not tell. */
  formsVersion = $state(0);
  /** The last save's problem, as a message; cleared by the next action. */
  error = $state<string | null>(null);
  /** What was just done, while its ten seconds last. */
  toast = $state<Notice | null>(null);
  /** How many to-do edit forms are open. Each shows `error` itself, so the list's own alert stays quiet while any is (one alert, not two). */
  itemEdits = $state(0);
  private timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Builds the requests from the newest snapshot and writes them in one commit. True when they were saved (or there was nothing to save). When they would give what somebody wrote to people who can't read it yet, the
   * one question comes first (08 §4), and false without an error means that it wasn't shared and the form stays as it was. `keep` asks for the same save without new readers. `shown`: what the form showed of its item.
   * `writing` is told just before anything is written.
   */
  async run(build: (snap: Snapshot, keep: boolean) => (SaveRequest | null)[], shown?: Shown, writing?: () => void): Promise<boolean> {
    this.error = null;
    try {
      const fathom = shell.snap.session?.fathom();
      if (!fathom || fathom.snapshot() === null) {
        this.error = t('errors.saveFailed');
        return false;
      }
      const saved = await saveShown(fathom, (snap, keep) => build(snap, keep).filter((r): r is SaveRequest => r !== null), { shown, ...(writing ? { writing } : {}) });
      if (saved === 'nothing' || saved === 'back') return saved === 'nothing';
      if (!saved.result.ok) {
        this.error = saveErrorMessage(saved.result, saved.requests);
        return false;
      }
      return true;
    } catch (e) {
      this.error = t(e instanceof Gone ? 'editor.deletedElsewhere' : 'errors.saveFailed');
      return false;
    }
  }

  /** As `run`, for a save from a form that edits something: refused when it is no longer there, rather than saving nothing and calling it done. */
  editing(owner: string, id: string, type: FactType, build: (snap: Snapshot, keep: boolean) => (SaveRequest | null)[], shown?: Shown, writing?: () => void): Promise<boolean> {
    return this.run((snap, keep) => {
      if (tierOf(snap, owner, id, type) === null) throw new Gone();
      return build(snap, keep);
    }, shown, writing);
  }

  /** A form's Cancel. */
  closeForm(id: string): void {
    this.itemForms.delete(id);
    this.habitForms.delete(id);
    this.error = null;
    this.formsVersion += 1;
  }

  /** Ticks (`on`) or unticks a to-do. A tick starts the undo toast. */
  async tick(todo: TickedTodo, on: boolean): Promise<boolean> {
    const ok = await this.run((snap) => [tickRequest(snap, todo.owner, todo.id, on ? 'tick' : 'untick')]);
    if (!ok) return false;
    this.clearToast();
    if (on) this.show(todo);
    return true;
  }

  /** Puts `notice` in the status line for ten seconds. */
  show(notice: Notice): void {
    this.clearToast();
    this.toast = notice;
    this.timer = setTimeout(() => this.clearToast(), UNDO_MS);
  }

  /** The toast's Undo: an `untick` fact (spec 08 §5), or the stopped habit started again (08 §7). */
  async undo(): Promise<void> {
    const todo = this.toast;
    if (todo === null || todo.kind === 'deleted') return;
    this.clearToast();
    if (todo.kind === 'stopped') await this.run((snap) => [habitStatusRequest(snap, todo.owner, todo.id, 'active')]);
    else await this.tick(todo, false);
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

  /** `readers`: the people the form said will read it. */
  addTodo(owner: string, values: TodoValues, readers?: readonly string[]): Promise<boolean> {
    const id = newId(cryptoRng);
    return this.run((snap) => [newTodoRequest(snap, owner, id, values)], readers && { item: id, readers });
  }

  /** `base`: the values the form opened with, so a change made elsewhere meanwhile is not put back (R9-01). "Keep it private" saves a new link to a shared project and leaves the to-do private. */
  editTodo(owner: string, id: string, values: TodoValues, base?: TodoValues & { shown: Shown }, writing?: () => void): Promise<boolean> {
    return this.editing(owner, id, 'todo', (snap, keepPrivate) => editTodoRequests({ snap, owner, id, values, ...(base ? { base } : {}), keepPrivate, rng: cryptoRng }), base?.shown, writing);
  }

  /**
   * Saves a to-do edit form in progress (`itemForms`), with the values it opened with. The form is taken out as it is written: the core tells snapshot
   * subscribers inside `saveMany`, before it resolves, so a deadline edit that moves the row draws it anew in another group meanwhile, and that row must
   * open as a row, not as a form (review V-ui). A failed save puts the form back, and while a question is open it stays, so that a row drawn anew then still has it.
   */
  async saveTodoForm(owner: string, id: string, values: TodoValues, opened?: TodoForm['opened']): Promise<boolean> {
    const form = this.itemForms.get(id), ok = await this.editTodo(owner, id, values, opened, () => this.itemForms.delete(id));
    if (ok) this.itemForms.delete(id);
    else if (form !== undefined && !this.itemForms.has(id)) this.itemForms.set(id, form);
    this.formsVersion += 1;
    return ok;
  }

  deleteTodo(owner: string, id: string): Promise<boolean> {
    return this.run((snap) => [deleteItemRequest(snap, owner, id, 'todo')]);
  }

  /** Creates a project; resolves its id, or null when the save failed. `readers`: the people the form said can read it. */
  async createProject(owner: string, values: ProjectValues, shared: boolean, readers?: readonly string[]): Promise<string | null> {
    const id = newId(cryptoRng);
    return (await this.run((snap) => [newProjectRequest(snap, owner, id, values, shared)], readers && { item: id, readers })) ? id : null;
  }

  /** `base`: the values the form opened with (R9-01), as for `editTodo`. */
  editProject(owner: string, id: string, values: ProjectValues, shared: boolean, base?: ProjectValues & { shared: boolean; shown: Shown }): Promise<boolean> {
    return this.editing(owner, id, 'project', (snap) => editProjectRequests({ snap, owner, id, values, shared, ...(base ? { base } : {}), rng: cryptoRng }), base?.shown);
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
