import { itemKey, type Snapshot } from '../../core';
import { pcalCapRefusal, type PcalSource } from '../../core/calendar/pcal-publish';
import type { CalendarEvent, EventOverride } from '../../core/calendar/types';
import { calendarSources, type CalendarAccess } from '../../views/calendar';
import type { CalendarValues } from './requests';

// Private shared calendars (spec 09 B.3, M-5): the caps, checked on every save into a shared calendar, from any guardian's device. A co-guardian's device sees the
// calendar's `shared` flag and its events, never the share itself, and that is all the check needs.

export type ShareCapMessage = 'calendar.share.tooLong' | 'calendar.share.full';

/** The event as it will be after the save: the values with the series' existing overrides, or the series with this occurrence's override in place. */
export function savedEvent(change: ShareCapChange, current: CalendarEvent | null): CalendarEvent | null {
  if ('occurrence' in change) {
    if (!current) return null;
    const occurrence = change.occurrence;
    return { ...current, overrides: [...(current.overrides ?? []).filter((o) => o.recurrenceId !== occurrence.recurrenceId), occurrence] };
  }
  const values = change.values, kept = current?.overrides ?? [];
  return {
    eventId: 'saved', summary: values.summary.trim(), start: values.start, status: values.status,
    ...(values.end ? { end: values.end } : {}), ...(values.rrule !== '' ? { rrule: values.rrule } : {}),
    ...(values.location !== '' ? { location: values.location } : {}), ...(values.description !== '' ? { description: values.description } : {}),
    ...(kept.length ? { overrides: kept } : {}),
  };
}

/** What a save changes: the form's values, or one occurrence's override. */
export type ShareCapChange = { values: CalendarValues } | { occurrence: EventOverride };
/** The shared calendar a save writes into, or null (the event stays in, or goes to, a calendar that is not shared). `id` is the event the save writes; `values.calendar` absent keeps the event's own. */
export function sharedCalendarOf(snap: Snapshot, owner: string, id: string, change: ShareCapChange): string | null {
  const existing = snap.model.items.get(itemKey(owner, id, 'cal.event'))?.result.state;
  const chosen = 'values' in change ? change.values.calendar : undefined;
  const calendar = chosen !== undefined ? chosen : typeof existing?.fields.calendar === 'string' ? existing.fields.calendar : '';
  if (!calendar) return null;
  const state = snap.model.items.get(itemKey(owner, calendar, 'cal.calendar'))?.result.state;
  return !state || state.tombstoned || state.fields.shared !== true ? null : calendar;
}

/** The event as the save will leave it, with the calendar's other events (and the event as it was, when it was already in): what the caps and the name check judge. Null when the save is into no shared calendar, or the event is unknown.
 * `copied`: the saved event is a copy of a followed calendar's event, which is never published, so neither check applies to it. */
export function savedInShared(snap: Snapshot, viewer: string, owner: string, id: string, change: ShareCapChange, access?: CalendarAccess): { calendar: string; saved: CalendarEvent; copied: boolean; sources: PcalSource[]; previous: PcalSource | null } | null {
  const calendar = sharedCalendarOf(snap, owner, id, change);
  if (!calendar) return null;
  const sources: PcalSource[] = [];
  let current: CalendarEvent | null = null, wasIn = false, copied = false;
  for (const s of calendarSources(snap, viewer, access)) {
    if (s.owner !== owner) continue;
    if (s.id === id) { current = s.event; wasIn = s.calendar?.id === calendar; copied = s.copied; continue; }
    if (s.calendar?.id === calendar) sources.push({ item: s.id, event: s.event, ...(s.copied ? { copied: true } : {}) });
  }
  // A copy made by this very save carries `source` in the values (a new event has no state to read it from).
  if ('values' in change && change.values.source !== undefined) copied = true;
  const saved = savedEvent(change, current);
  return saved ? { calendar, saved, copied, sources, previous: wasIn && current ? { item: id, event: current, ...(copied ? { copied: true } : {}) } : null } : null;
}

/**
 * The words for a save that would break a shared calendar's caps, or null. `id` is the event the save writes (for "this and following", the new half); `values.calendar`
 * absent keeps the event's own calendar. For one occurrence, the change is its override, in the series as it stands.
 */
export function shareCapRefusal(snap: Snapshot, viewer: string, owner: string, id: string, change: ShareCapChange, today: string, access?: CalendarAccess): ShareCapMessage | null {
  const found = savedInShared(snap, viewer, owner, id, change, access);
  if (!found) return null;
  // m3: a calendar already over the caps (a co-guardian's concurrent saves) refuses only a save that raises the count or the total.
  const refusal = pcalCapRefusal([...found.sources, { item: id, event: found.saved, ...(found.copied ? { copied: true } : {}) }], id, today, found.previous);
  return refusal === 'too-long' ? 'calendar.share.tooLong' : refusal === 'full' ? 'calendar.share.full' : null;
}

/** The editor's line under the calendar field (spec 09, the session's rule): the event is a copy of a followed calendar's event and the chosen calendar is shared by link.
 * Saving or moving it there is allowed (it is the family's view), but it is never published. `id` is the event being edited; a new event is never a copy. */
export function copyNotShared(snap: Snapshot, owner: string, id: string | null, chosenShared: boolean): boolean {
  if (!id || !chosenShared) return false;
  const state = snap.model.items.get(itemKey(owner, id, 'cal.event'))?.result.state;
  return !!state && !state.tombstoned && typeof state.fields.source === 'string';
}
