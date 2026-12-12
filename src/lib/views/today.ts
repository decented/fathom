import type { Snapshot } from '../core';
import type { Occurrence } from '../core/calendar';
import { liveOf, perSnapshotArgs } from './shared';
import { entryForm, entryTitle, logStream } from './entries';
import { type ProjectRow, projects } from './projects';
import { localParts, type Clock } from './time';
import { type TodoRow, todos } from './todos';

// The Today screen (spec 15 §2 "Today"): to-dos due or overdue, active projects, and whether anything is logged today.
// Today's calendar events join in M3 and the sync state is `syncPanel`. Pure; the clock is a parameter.

export interface TodayView {
  /** Today's wall date in the clock's zone. */
  date: string;
  overdue: TodoRow[];
  dueToday: TodoRow[];
  /** Active projects in the 08 §2 order. */
  activeProjects: ProjectRow[];
  /** Entries dated today (spec 07 §4: the entry's `date`), so the screen can say whether the person has logged yet. */
  loggedToday: number;
  /** Marks on the day ruler use the instant of writing, independent of the chosen entry date. */
  writtenToday: number[];
  latestEntry: { id: string; line: string; createdAt: number } | null;
  /** The signed time of the person's earliest entry (display hint, spec 03 §6), or null with none: the export reminder counts its first week from it (spec 15 §2, 05 §9). */
  firstEntryAt: number | null;
}

const build = perSnapshotArgs(function today(snap: Snapshot, person: string, nowSec: number, tz: string, viewer: string): TodayView {
  const clock = { nowSec, tz };
  const date = localParts(nowSec, tz).date;
  const list = todos(snap, person, clock, viewer);
  const groups = logStream(snap, { person }, viewer);
  const entries = groups.find((g) => g.date === date)?.entries.length ?? 0;
  const created = groups.flatMap((g) => g.entries.map((e) => e.createdAt));
  const latest = groups[0]?.entries[0];
  const fields = latest && liveOf(snap, person, latest.id, 'entry')?.fields;
  const form = fields && entryForm(key => fields[key]);
  const line = form ? entryTitle({ ...form, title: null }) || latest?.title || '' : '';
  return {
    date,
    writtenToday: created.filter((time) => Math.abs(nowSec - time) < 2 * 86400 && localParts(time, tz).date === date),
    latestEntry: latest ? { id: latest.id, line, createdAt: latest.createdAt } : null,
    overdue: list.overdue,
    dueToday: list.today,
    activeProjects: projects(snap, person, viewer, tz).filter((p) => p.status === 'active'),
    loggedToday: entries,
    firstEntryAt: created.length === 0 ? null : Math.min(...created),
  };
});

/** Memoised per snapshot and inputs: the same call again returns the same object. */
export const today = (snap: Snapshot, person: string, clock: Clock, viewer: string): TodayView => build(snap, person, clock.nowSec, clock.tz, viewer);

/** Rows already passed the signed-in viewer's calendar access check. Participants describe whose day they belong to. */
export function dayPlan<T extends { occurrence: Pick<Occurrence, 'participants' | 'endInstant'> }>(rows: readonly T[], person: string, nowSec: number) {
  const events = rows.filter(({ occurrence }) => !occurrence.participants?.length || occurrence.participants.includes(person));
  const stillToCome: T[] = [];
  const soFar: T[] = [];
  for (const event of events) {
    const end = event.occurrence.endInstant;
    if (end !== undefined && end <= nowSec * 1000) soFar.push(event);
    else stillToCome.push(event);
  }
  return { events, stillToCome, soFar };
}
