import { itemKey, type Snapshot } from '../core';
import { childNamesIn } from '../core/calendar/child-names';
import { pcalAgedOut } from '../core/calendar/pcal-publish';
import type { CalendarEvent } from '../core/calendar/types';
import { calendarSources, type CalendarAccess } from '../views/calendar';

// Private shared calendars, children's names (spec 09 B.7): the places that run the check on a snapshot. The matching itself is `childNamesIn` (core/calendar/child-names.ts).
// Share and rename are here; a save from the event editor is `ui/calendar/share-names.ts`, which finds the event as it will be saved. A match warns (Save anyway, Edit); it never blocks.

/** The family record's children's names: the only names the check can know. */
export const childNamesOf = (snap: Snapshot): string[] => snap.ledger.record.children.map((child) => child.name);

/** The parts of an event that an entry carries and a reader can see: the summary, location and description, and the same of each override (B.3). */
export function eventShareText(event: CalendarEvent): string[] {
  const parts = [event.summary, event.location ?? '', event.description ?? ''];
  for (const override of event.overrides ?? []) parts.push(override.summary ?? '', override.location ?? '', override.description ?? '');
  return parts.filter((part) => part !== '');
}

/** The children's names a calendar event's shared text names (each once). */
export const eventNameMatches = (snap: Snapshot, event: CalendarEvent): string[] => childNamesIn(eventShareText(event), childNamesOf(snap));

/** One place a name was found: the calendar's own name, or an event of it. */
export type NameHit = { kind: 'calendar'; text: string; names: string[] } | { kind: 'event'; item: string; text: string; names: string[] };

/** The children's names a calendar's name carries (for a rename of a shared calendar, and as the first part of the check at Share). */
export const calendarNameMatches = (snap: Snapshot, name: string): string[] => childNamesIn(name, childNamesOf(snap));

/** The check on rename of a shared calendar (B.7): the children's names the new name carries. A calendar that is not shared is not checked until it is shared. */
export function renameNameHits(snap: Snapshot, owner: string, calendarItem: string, newName: string): string[] {
  const state = snap.model.items.get(itemKey(owner, calendarItem, 'cal.calendar'))?.result.state;
  return state && !state.tombstoned && state.fields.shared === true ? calendarNameMatches(snap, newName.trim()) : [];
}

/**
 * The check at Share: the calendar's name and every live entry of it (the owner's own events in the calendar, minus those aged out, which the publisher withdraws, and
 * copies of followed calendars' events, which it never publishes), every match listed. Empty when nothing names a child.
 */
export function shareNameHits(snap: Snapshot, viewer: string, calendarItem: string, today: string, access?: CalendarAccess): NameHit[] {
  const hits: NameHit[] = [];
  const state = snap.model.items.get(itemKey(viewer, calendarItem, 'cal.calendar'))?.result.state;
  const name = typeof state?.fields.name === 'string' ? state.fields.name : '';
  const own = calendarNameMatches(snap, name);
  if (own.length > 0) hits.push({ kind: 'calendar', text: name, names: own });
  for (const source of calendarSources(snap, viewer, access)) {
    if (source.owner !== viewer || source.calendar?.id !== calendarItem || source.copied || pcalAgedOut(source.event, today)) continue;
    const names = eventNameMatches(snap, source.event);
    if (names.length > 0) hits.push({ kind: 'event', item: source.id, text: source.event.summary, names });
  }
  return hits;
}

/** Every distinct child's name across the hits, in the record's order. */
export function hitNames(snap: Snapshot, hits: readonly { names: readonly string[] }[]): string[] {
  const all = new Set(hits.flatMap((hit) => hit.names));
  return childNamesOf(snap).filter((name, index, list) => all.has(name) && list.indexOf(name) === index);
}
