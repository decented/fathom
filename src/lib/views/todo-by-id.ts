// Kept apart from todos.ts: it needs the calendar's tier rule (readable), and todos.ts is in the first-page chunk; importing calendar.ts there put the
// whole calendar view into the initial JavaScript, over the 250 KB budget (spec 16 §9). Only lazy screens call todoById.
import type { Snapshot } from '../core';
import { readable } from './calendar';
import { liveOf } from './shared';
import { type Clock } from './time';
import { type TodoRow, todos } from './todos';

/** One to-do of an owner by id, open, done or long done (spec 08 §3); null if it does not exist or this viewer cannot read it. */
export function todoById(snap: Snapshot, owner: string, id: string, clock: Clock, viewer: string, weekStartsOn = 1): TodoRow | null {
  // The same tier rule as the calendar's deadlines: what this profile's tiers do not read behaves as missing, whatever the snapshot holds.
  const live = liveOf(snap, owner, id, 'todo');
  if (live === undefined || readable(snap, viewer, live) === null) return null;
  const l = todos(snap, owner, clock, viewer, weekStartsOn);
  return [l.overdue, l.today, l.week, l.later, l.none, l.done, l.history].flat().find((r) => r.id === id) ?? null;
}
