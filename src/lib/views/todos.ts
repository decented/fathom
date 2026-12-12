import type { Snapshot } from '../core';
import { type Can, canOf } from './authority';
import { type Clock, dayNumber, deadlineIn, endOfWeek, localParts } from './time';
import { byL, byLDesc, type Confirmation, confirmationOf, type Deadline, deadlineKey, deadlineOf, liveItems, optStr, peopleOf, projectDeleted, str } from './shared';

// To-dos (spec 08 §3). Pure; the clock is a parameter.

export type TodoGroup = 'overdue' | 'today' | 'week' | 'later' | 'none';

export interface TodoRow {
  id: string;
  owner: string;
  title: string;
  notes: string | null;
  /** The linked project, or null if none or it was deleted (spec 08 §2: the link is simply lost). */
  projectId: string | null;
  deadline: Deadline;
  /** The list group of an open to-do (spec 08 §3); null once done. */
  group: TodoGroup | null;
  done: boolean;
  /** The time of the tick that made it done: its `at` when a move re-issued it (spec 06 §4, 08 §4), else its signed `created_at`; the start of the 7-day window (spec 08 §3). */
  doneAt: number | null;
  /** The entries the last tick or untick cited (spec 06 §4). */
  doneCites: string[];
  /** Spec 08 §3 "Added by {guardian's name}": set when a guardian wrote the create for someone else's list. */
  addedBy: { pubkey: string; name: string } | null;
  /** `l` of the first create: "by creation" order within a group; ties break by `factId`, that fact's event id (spec 03 §6). */
  l: string;
  factId: string;
  confirmation: Confirmation;
  can: Can;
}

export interface TodoList {
  overdue: TodoRow[];
  today: TodoRow[];
  week: TodoRow[];
  later: TodoRow[];
  none: TodoRow[];
  /** Done within the last 7 days, newest tick first (spec 08 §3: the collapsed "Done" section). */
  done: TodoRow[];
  /** Done longer ago: out of the list but still stored and on the timeline (spec 08 §3). */
  history: TodoRow[];
}

export const DONE_VISIBLE_SEC = 7 * 86_400;

interface BaseRow extends Omit<TodoRow, 'group'> {
  doneL: string | null;
  doneFactId: string | null;
}

const baseMemo = new WeakMap<Snapshot, Map<string, readonly BaseRow[]>>();

/** Every to-do of the viewer's snapshot as rows (no clock needed), cached per snapshot and viewer. */
function baseRows(snap: Snapshot, viewer: string): readonly BaseRow[] {
  let per = baseMemo.get(snap);
  if (!per) baseMemo.set(snap, (per = new Map()));
  const have = per.get(viewer);
  if (have) return have;
  const people = peopleOf(snap);
  const rows: BaseRow[] = [];
  for (const live of liveItems(snap).get('todo') ?? []) {
    const state = live.item.result.state!;
    const tick = [...live.facts].reverse().find((f) => f.content.op === 'tick');
    const done = state.done && tick !== undefined;
    // Spec 08 §3: the latest accepted create decides ("Once a guardian has written a create ... it counts as a guardian's to-do").
    const latestCreate = [...state.factIds].reverse().map((id) => snap.ledger.facts.get(id)).find((f) => f?.content.op === 'create');
    const creator = latestCreate;
    const creatorPerson = creator ? snap.model.devices.get(creator.author)?.person : undefined;
    const by = creatorPerson !== undefined && creatorPerson !== live.owner ? people.get(creatorPerson) : undefined;
    rows.push({
      id: live.id,
      owner: live.owner,
      title: str(live.fields.title),
      notes: optStr(live.fields.notes),
      projectId: ((p) => (p !== null && projectDeleted(snap, live.owner, p) ? null : p))(optStr(live.fields.project_id)),
      deadline: deadlineOf(live.fields.deadline),
      done,
      doneAt: done ? (tick!.content.at ?? tick!.createdAt) : null,
      doneL: done ? tick!.l : null,
      doneFactId: done ? tick!.id : null,
      doneCites: [...state.doneCites],
      addedBy: by && by.role === 'guardian' ? { pubkey: creatorPerson!, name: by.name } : null,
      l: live.first.l,
      factId: live.first.id,
      confirmation: confirmationOf(live.last),
      can: canOf(snap, viewer, { type: 'todo', id: live.id, owner: live.owner }),
    });
  }
  per.set(viewer, rows);
  return rows;
}

const strip = ({ doneL: _l, doneFactId: _f, ...row }: BaseRow): Omit<TodoRow, 'group'> => row;

/** Spec 08 §1, §3: which list group an open to-do falls in. Weeks are calendar weeks starting `weekStartsOn` (default Monday). */
export function todoGroup(deadline: Deadline, clock: Clock, weekStartsOn = 1, now: NowContext = nowContext(clock, weekStartsOn)): TodoGroup {
  if (deadline.kind === 'none') return 'none';
  // Overdue is judged in the deadline's own zone when it names one: "by the end of that day" without a time (spec 08 §1).
  const there = deadline.tz ? now.in(deadline.tz) : now.here;
  if (deadline.date < there.date || (deadline.date === there.date && deadline.time !== undefined && deadline.time < there.time)) return 'overdue';
  const { date } = deadlineIn(deadline, clock.tz);
  if (date === now.here.date) return 'today';
  return dayNumber(date) <= now.weekEnd ? 'week' : 'later';
}

/** What "now" means for grouping, worked out once per call: today's date and time here, the week's last day, and other zones on demand. */
export interface NowContext {
  here: { date: string; time: string };
  weekEnd: number;
  in(tz: string): { date: string; time: string };
}

export function nowContext(clock: Clock, weekStartsOn = 1): NowContext {
  const here = localParts(clock.nowSec, clock.tz);
  const zones = new Map<string, { date: string; time: string }>();
  return {
    here,
    weekEnd: endOfWeek(here.date, weekStartsOn),
    in: (tz) => {
      let p = zones.get(tz);
      if (!p) zones.set(tz, (p = localParts(clock.nowSec, tz, clock.tz)));
      return p;
    },
  };
}

const byDeadlineThenCreation = (tz: string) => (a: TodoRow, b: TodoRow): number => {
  const ka = deadlineKey(a.deadline, tz);
  const kb = deadlineKey(b.deadline, tz);
  return ka === kb ? byL({ l: a.l, id: a.factId }, { l: b.l, id: b.factId }) : ka < kb ? -1 : 1;
};

/**
 * One person's to-do list (spec 08 §3): Overdue, Today, This week, Later, No deadline; within a group nearest deadline first,
 * then oldest creation first (by `l`). Done items stay under "Done" for 7 days from the tick, then fall to `history`.
 */
export function todos(snap: Snapshot, owner: string, clock: Clock, viewer: string, weekStartsOn = 1): TodoList {
  const out: TodoList = { overdue: [], today: [], week: [], later: [], none: [], done: [], history: [] };
  const doneRows: BaseRow[] = [];
  const now = nowContext(clock, weekStartsOn);
  for (const r of baseRows(snap, viewer)) {
    if (r.owner !== owner) continue;
    if (r.done) doneRows.push(r);
    else {
      const group = todoGroup(r.deadline, clock, weekStartsOn, now);
      out[group].push({ ...strip(r), group });
    }
  }
  for (const g of ['overdue', 'today', 'week', 'later', 'none'] as const) out[g].sort(byDeadlineThenCreation(clock.tz));
  doneRows.sort((a, b) => byLDesc({ l: a.doneL!, id: a.doneFactId! }, { l: b.doneL!, id: b.doneFactId! }));
  for (const r of doneRows) (clock.nowSec - r.doneAt! < DONE_VISIBLE_SEC ? out.done : out.history).push({ ...strip(r), group: null });
  return out;
}

/** The open to-dos linked to a project, nearest deadline first (spec 08 §2 project detail). */
export function openTodosOfProject(snap: Snapshot, owner: string, projectId: string, viewer: string, tz = 'UTC'): TodoRow[] {
  return baseRows(snap, viewer)
    .filter((r) => r.owner === owner && r.projectId === projectId && !r.done)
    .map((r): TodoRow => ({ ...strip(r), group: null }))
    .sort(byDeadlineThenCreation(tz));
}
