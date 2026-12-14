import type { Snapshot } from '../core';
import { type HabitRow, habits } from './habits';
import { type ProjectRow, projects } from './projects';
import { byL, liveItems, num, optStr, str } from './shared';
import { type Clock, localParts } from './time';
import { type TodoRow, todos } from './todos';

// A person's plan for today (spec 08 §8). A `plan.block` says what they mean to do; it never says it was done. A planned habit is done when its day is
// ticked (08 §7) and a planned to-do when it is ticked (08 §4); only project time and things of no other kind carry their own `done`. Pure.

export type PlanKind = 'habit' | 'todo' | 'project' | 'other';

/** How long a thing is drawn and counted for when nobody said (owner's ruling, 2026-12-14, for habits). */
export const DEFAULT_MINUTES: Readonly<Record<PlanKind, number>> = { habit: 15, todo: 30, project: 60, other: 30 };

export interface PlanBlock {
  id: string;
  kind: PlanKind;
  /** The habit, to-do or project it stands for; null for anything else. */
  refId: string | null;
  title: string;
  /** Wall time `HH:MM`, or null: some time today. */
  start: string | null;
  minutes: number;
  order: number;
  done: boolean;
}

export interface ReadyHabit {
  id: string;
  title: string;
  minutes: number;
  start: string | null;
  perWeek: number;
  doneThisWeek: number;
  /** In today's plan and not done yet. */
  planned: boolean;
  doneToday: boolean;
  /** How many more this week after what is done and what is planned. */
  left: number;
  /** A habit counts once a day, so it goes into a day once. */
  canAdd: boolean;
}

export interface DayPlan {
  date: string;
  /** With a time, earliest first. */
  timed: PlanBlock[];
  /** Any time today, in the person's own order. */
  untimed: PlanBlock[];
  ready: {
    habits: ReadyHabit[];
    /** Open to-dos not in today's plan: due or overdue ones, then the rest. */
    due: TodoRow[];
    otherTodos: TodoRow[];
    /** Active projects. Time can be set aside for one as often as wanted. */
    projects: ProjectRow[];
  };
}

export const minuteOf = (time: string): number => {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
};
/** Minutes after midnight as `HH:MM`, held inside the day. */
export const timeOf = (minute: number): string => {
  const m = Math.min(1439, Math.max(0, Math.round(minute)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

export function dayPlan(snap: Snapshot, owner: string, clock: Clock, viewer: string, weekStartsOn = 1): DayPlan {
  const date = localParts(clock.nowSec, clock.tz).date;
  const habitList = habits(snap, owner, clock, viewer, weekStartsOn);
  const habitById = new Map<string, HabitRow>([...habitList.active, ...habitList.archived].map((h) => [h.id, h]));
  const todoList = todos(snap, owner, clock, viewer, weekStartsOn);
  const todoById = new Map<string, TodoRow>(Object.values(todoList).flat().map((r: TodoRow) => [r.id, r]));
  const projectRows = projects(snap, owner, viewer, clock.tz);
  const projectById = new Map(projectRows.map((p) => [p.id, p]));

  const blocks: PlanBlock[] = [];
  const habitsPlanned = new Set<string>();
  const todosPlanned = new Set<string>();
  const sorted = (liveItems(snap).get('plan.block') ?? [])
    .filter((b) => b.owner === owner && b.fields.date === date)
    .sort((a, b) => (num(a.fields.order) ?? 0) - (num(b.fields.order) ?? 0) || byL(a.first, b.first));
  for (const b of sorted) {
    const f = b.fields;
    const kind = str(f.kind) as PlanKind;
    const refId = kind === 'other' ? null : str(f.ref_id);
    let title = str(f.title);
    let done = f.done === true;
    let usual: number | null = null;
    if (kind === 'habit') {
      const habit = habitById.get(refId!);
      // Gone with what it stood for. Two devices that planned the same habit apart leave two blocks, which are one thing to do.
      if (!habit || habitsPlanned.has(habit.id)) continue;
      habitsPlanned.add(habit.id);
      title = habit.title;
      done = habit.doneToday;
      usual = habit.minutes;
    } else if (kind === 'todo') {
      const todo = todoById.get(refId!);
      if (!todo) continue;
      todosPlanned.add(todo.id);
      title = todo.title;
      done = todo.done;
    } else if (kind === 'project') {
      const project = projectById.get(refId!);
      if (!project) continue;
      title = title === '' ? project.title : title;
    } else if (kind !== 'other') continue;
    blocks.push({ id: b.id, kind, refId, title, start: optStr(f.start), minutes: num(f.minutes) ?? usual ?? DEFAULT_MINUTES[kind], order: num(f.order) ?? 0, done });
  }

  const ready: ReadyHabit[] = [];
  for (const h of habitList.active) {
    const planned = habitsPlanned.has(h.id) && !h.doneToday;
    const left = Math.max(0, h.perWeek - h.doneThisWeek - (planned ? 1 : 0));
    const canAdd = !habitsPlanned.has(h.id) && !h.doneToday && left > 0;
    // Every day: there until it is planned or done. So many a week: there while any are left, so the number can be seen going down.
    if (h.perWeek >= 7 ? !canAdd : left === 0) continue;
    ready.push({ id: h.id, title: h.title, minutes: h.minutes ?? DEFAULT_MINUTES.habit, start: h.start, perWeek: h.perWeek, doneThisWeek: h.doneThisWeek, planned, doneToday: h.doneToday, left, canAdd });
  }
  const open = (rows: readonly TodoRow[]): TodoRow[] => rows.filter((r) => !todosPlanned.has(r.id));
  return {
    date,
    timed: blocks.filter((b) => b.start !== null).sort((a, b) => minuteOf(a.start!) - minuteOf(b.start!)),
    untimed: blocks.filter((b) => b.start === null),
    ready: {
      habits: ready,
      due: open([...todoList.overdue, ...todoList.today]),
      otherTodos: open([...todoList.week, ...todoList.later, ...todoList.none]),
      projects: projectRows.filter((p) => p.status === 'active'),
    },
  };
}

export interface DayDone {
  /** What was done today, by name: habits ticked, to-dos ticked, and planned project time and other things marked done. */
  done: string[];
  /** In the plan and not marked done. Said plainly as "also planned", never as missed. */
  planned: string[];
}

/** What the day held, for writing about it (spec 07 §3, 08 §8). */
export function dayDone(snap: Snapshot, owner: string, clock: Clock, viewer: string): DayDone {
  const plan = dayPlan(snap, owner, clock, viewer);
  const ticked = todos(snap, owner, clock, viewer).done.filter((r) => r.doneAt !== null && localParts(r.doneAt, clock.tz).date === plan.date);
  const own = [...plan.timed, ...plan.untimed];
  const uniq = (xs: string[]): string[] => [...new Set(xs.filter((x) => x !== ''))];
  const done = uniq([
    ...habits(snap, owner, clock, viewer).active.filter((h) => h.doneToday).map((h) => h.title),
    ...ticked.map((r) => r.title),
    ...own.filter((b) => b.done && (b.kind === 'project' || b.kind === 'other')).map((b) => b.title),
  ]);
  return { done, planned: uniq(own.filter((b) => !b.done).map((b) => b.title)).filter((x) => !done.includes(x)) };
}

export interface Lane { lane: number; lanes: number }

/** Side-by-side places for things that overlap in time. `end` is exclusive. */
export function lanesOf(items: readonly { key: string; start: number; end: number }[]): Map<string, Lane> {
  const out = new Map<string, Lane>();
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end || (a.key < b.key ? -1 : 1));
  let group: { key: string; lane: number }[] = [];
  let ends: number[] = [];
  const close = (): void => {
    for (const g of group) out.set(g.key, { lane: g.lane, lanes: ends.length });
    group = [];
    ends = [];
  };
  for (const item of sorted) {
    if (ends.length > 0 && ends.every((end) => end <= item.start)) close();
    let lane = ends.findIndex((end) => end <= item.start);
    if (lane === -1) lane = ends.push(0) - 1;
    ends[lane] = item.end;
    group.push({ key: item.key, lane });
  }
  close();
  return out;
}
