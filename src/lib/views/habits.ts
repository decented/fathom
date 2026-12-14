import type { Snapshot } from '../core';
import { canDelete, canEdit } from './authority';
import { type Confirmation, confirmationOf, liveItems, num, optStr, peopleOf, str } from './shared';
import { type Clock, dayNumber, endOfWeek, localParts } from './time';

// Habits (spec 08 §7). A habit is something a person means to do again and again: every day, or so many days a week. Each day it was done is a
// `habit.check` fact of its own, so the days are part of the signed record like anything else. Pure; the clock is a parameter.

export type HabitStatus = 'active' | 'archived';

/** A run of days (a habit done every day) or of weeks (a habit done so many days a week). */
export interface HabitRun {
  count: number;
  unit: 'day' | 'week';
}

export interface HabitRow {
  id: string;
  owner: string;
  title: string;
  /** How many days a week the person means to do it; 7 is every day. */
  perWeek: number;
  /** How long it usually takes, in minutes, and when it usually starts (`HH:MM`); null when the person set neither. */
  minutes: number | null;
  start: string | null;
  status: HabitStatus;
  doneToday: boolean;
  /** Days done in the calendar week that holds today. */
  doneThisWeek: number;
  /** The run that is still going: it reaches today or yesterday (this week or last week), so a day not yet done does not end it. */
  streak: HabitRun;
  /** The longest run there has been. */
  best: HabitRun;
  /** Every day it was done, oldest first, each once. */
  days: readonly string[];
  /** Set when a guardian wrote the create for someone else (as for a to-do, spec 08 §3). */
  addedBy: { pubkey: string; name: string } | null;
  l: string;
  factId: string;
  confirmation: Confirmation;
  can: { edit: boolean; delete: boolean; tick: boolean };
}

export interface HabitList {
  /** Habits in use, oldest first: the order they were made in stays put, so a row never jumps when it is ticked. */
  active: HabitRow[];
  /** Habits the person stopped; their days are kept. */
  archived: HabitRow[];
}

const dateOf = (dn: number): string => new Date(dn * 86_400_000).toISOString().slice(0, 10);

/** The first day (as a day number) of the calendar week that holds day `dn`. */
const weekStart = (dn: number, weekStartsOn: number): number => endOfWeek(dateOf(dn), weekStartsOn) - 6;

/** The longest run of whole numbers one apart in `sorted` (ascending, each once), and the run that ends at `last`; `step` is the gap between neighbours. */
function runs(sorted: readonly number[], step: number): { best: number; endingAt: (last: number) => number } {
  let best = 0;
  let run = 0;
  const lengthAt = new Map<number, number>();
  for (let i = 0; i < sorted.length; i++) {
    run = i > 0 && sorted[i]! - sorted[i - 1]! === step ? run + 1 : 1;
    lengthAt.set(sorted[i]!, run);
    if (run > best) best = run;
  }
  return { best, endingAt: (last) => lengthAt.get(last) ?? 0 };
}

/**
 * The runs of a habit (spec 08 §7). Every day: days in a row, counted to today, or to yesterday while today is still open. So many days a week: weeks
 * in a row that reached the number, counted to this week once it has, else to last week. The number is the habit's number now, applied to every week.
 */
export function habitRuns(days: readonly string[], perWeek: number, today: string, weekStartsOn = 1): { streak: HabitRun; best: HabitRun } {
  const dns = [...new Set(days.map(dayNumber))].filter((dn) => Number.isFinite(dn)).sort((a, b) => a - b);
  const todayDn = dayNumber(today);
  if (perWeek >= 7) {
    const r = runs(dns, 1);
    return { streak: { count: r.endingAt(todayDn) || r.endingAt(todayDn - 1), unit: 'day' }, best: { count: r.best, unit: 'day' } };
  }
  const perWeekCount = new Map<number, number>();
  for (const dn of dns) {
    const w = weekStart(dn, weekStartsOn);
    perWeekCount.set(w, (perWeekCount.get(w) ?? 0) + 1);
  }
  const met = [...perWeekCount].filter(([, n]) => n >= perWeek).map(([w]) => w).sort((a, b) => a - b);
  const r = runs(met, 7);
  const thisWeek = weekStart(todayDn, weekStartsOn);
  return { streak: { count: r.endingAt(thisWeek) || r.endingAt(thisWeek - 7), unit: 'week' }, best: { count: r.best, unit: 'week' } };
}

/** One person's habits (spec 08 §7), as `viewer` may see and change them. */
export function habits(snap: Snapshot, owner: string, clock: Clock, viewer: string, weekStartsOn = 1): HabitList {
  const today = localParts(clock.nowSec, clock.tz).date;
  const thisWeek = weekStart(dayNumber(today), weekStartsOn);
  const people = peopleOf(snap);
  const daysOf = new Map<string, Set<string>>();
  for (const check of liveItems(snap).get('habit.check') ?? []) {
    if (check.owner !== owner) continue;
    const habit = str(check.fields.habit_id);
    const date = str(check.fields.date);
    if (habit === '' || date === '') continue;
    const set = daysOf.get(habit);
    if (set) set.add(date);
    else daysOf.set(habit, new Set([date]));
  }
  const out: HabitList = { active: [], archived: [] };
  for (const live of liveItems(snap).get('habit') ?? []) {
    if (live.owner !== owner) continue;
    const perWeek = Math.min(7, Math.max(1, Math.trunc(num(live.fields.per_week) ?? 7)));
    const status: HabitStatus = live.fields.status === 'archived' ? 'archived' : 'active';
    const days = [...(daysOf.get(live.id) ?? [])].sort();
    // As for a to-do (spec 08 §3): the latest accepted create says whose habit it counts as.
    const state = live.item.result.state!;
    const create = [...state.factIds].reverse().map((id) => snap.ledger.facts.get(id)).find((f) => f?.content.op === 'create');
    const creator = create ? snap.model.devices.get(create.author)?.person : undefined;
    const by = creator !== undefined && creator !== live.owner ? people.get(creator) : undefined;
    const ref = { type: 'habit' as const, id: live.id, owner: live.owner };
    const row: HabitRow = {
      id: live.id,
      owner: live.owner,
      title: str(live.fields.title),
      perWeek,
      minutes: num(live.fields.minutes) ?? null,
      start: optStr(live.fields.start),
      status,
      doneToday: days.includes(today),
      doneThisWeek: days.filter((d) => weekStart(dayNumber(d), weekStartsOn) === thisWeek).length,
      ...habitRuns(days, perWeek, today, weekStartsOn),
      days,
      addedBy: by && by.role === 'guardian' ? { pubkey: creator!, name: by.name } : null,
      l: live.first.l,
      factId: live.first.id,
      confirmation: confirmationOf(live.last),
      // Spec 06 §4 habit.check row: only the person themselves says they did it. A stopped habit takes no new days.
      can: { edit: canEdit(snap, viewer, ref), delete: canDelete(snap, viewer, ref), tick: viewer === live.owner && status === 'active' },
    };
    out[status].push(row);
  }
  return out;
}

export interface HabitDay {
  date: string;
  done: boolean;
  /** After today: drawn empty and never offered. */
  ahead: boolean;
}

/** The last `count` days up to and including `today`, oldest first: the strip a person ticks. */
export function habitRecent(days: readonly string[], today: string, count = 7): HabitDay[] {
  const done = new Set(days);
  const end = dayNumber(today);
  return Array.from({ length: count }, (_, i) => {
    const date = dateOf(end - (count - 1 - i));
    return { date, done: done.has(date), ahead: false };
  });
}

/**
 * The matrix of days (spec 08 §7): `weeks` calendar weeks ending with the one that holds `today`, oldest first, each a column of seven days from
 * the week's first day.
 */
export function habitGrid(days: readonly string[], today: string, weeks = 16, weekStartsOn = 1): HabitDay[][] {
  const done = new Set(days);
  const todayDn = dayNumber(today);
  const first = weekStart(todayDn, weekStartsOn) - (weeks - 1) * 7;
  return Array.from({ length: weeks }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => {
      const dn = first + w * 7 + d;
      const date = dateOf(dn);
      return { date, done: done.has(date), ahead: dn > todayDn };
    }),
  );
}
