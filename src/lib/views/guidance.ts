import type { Snapshot } from '../core';
import { bandFor, type TreeContext } from '../core/tree';
import { addDays, instantToWall, wallToInstant } from '../core/calendar';
import { calendarView, type CalendarAccess, type CalendarEventRow } from './calendar';
import { entryDetail, logStream } from './entries';
import { projects } from './projects';
import { deadlineKey } from './shared';
import { todos } from './todos';
import { type Clock, dateIn } from './time';

function eventEnd(row: CalendarEventRow, tz: string): number | null {
  if (!row.allDay) return row.occurrence.endInstant ?? null;
  // An inclusive DATE event ends at the following local midnight. That instant
  // belongs to the next day, when the next log can ask about the completed event.
  try { return wallToInstant({ date: addDays(row.end.date, 1), time: '00:00', tz }); }
  catch { return null; }
}

/** A guide sees only the active person's own context, even on a guardian's full profile (spec 08 §5, 11). */
export function guidanceContext(snap: Snapshot, person: string, clock: Clock, date = dateIn(clock.nowSec, clock.tz), access?: CalendarAccess): TreeContext {
  const child = snap.ledger.record.children.find((c) => c.pubkey === person);
  const band = bandFor(child?.birth ?? null, dateIn(clock.nowSec, clock.tz));
  const list = todos(snap, person, clock, person);
  const due = [...list.overdue, ...list.today].sort((a, b) => {
    const x = deadlineKey(a.deadline, clock.tz);
    const y = deadlineKey(b.deadline, clock.tz);
    return x < y ? -1 : x > y ? 1 : a.id.localeCompare(b.id);
  });
  const entries = logStream(snap, { person }, person).find((g) => g.date === date)?.entries ?? [];
  const asked = new Set(entries.flatMap((entry) => entryDetail(snap, person, entry.id, person)?.form.turns.flatMap((turn) => turn.node?.startsWith('calendar:') ? [turn.node] : []) ?? []));
  // Include yesterday's occupied day so a midnight-exclusive end is still
  // considered on today's end instant. Spanning events are expanded by the
  // calendar projection; actual instants avoid DST/cross-zone wall comparisons.
  let calendarEvents: CalendarEventRow[] = [];
  if (band !== 'b7') try {
    calendarEvents = calendarView(snap, person, { view: 'agenda', date, tz: clock.tz, range: { from: addDays(date, -1), to: addDays(date, 1) }, filters: { types: ['event'] } }, access).events;
  } catch {
    // An unavailable/over-limit calendar cannot prevent a person opening their
    // offline log. The calendar screen reports unavailable sources separately.
  }
  const eligible = calendarEvents.flatMap((row) => {
    const end = eventEnd(row, clock.tz);
    return end !== null && end <= clock.nowSec * 1000 && instantToWall(end, clock.tz).date === date && !asked.has(`calendar:${row.seriesId}`) ? [{ row, end }] : [];
  });
  eligible.sort((a, b) => a.end - b.end || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0));
  const seen = new Set<string>();
  const events = eligible.flatMap(({ row }) => {
    if (seen.has(row.seriesId)) return [];
    seen.add(row.seriesId);
    return [{ id: row.seriesId, eventId: row.id, title: row.summary }];
  });
  return {
    band,
    date,
    hasEntriesToday: entries.length > 0,
    events,
    todos: due.filter((t) => t.can.tick).map((t) => ({ id: t.id, title: t.title })),
    projects: projects(snap, person, person, clock.tz).filter((p) => p.status === 'active').map((p) => ({ id: p.id, title: p.title })),
  };
}
