import type { Snapshot } from '../../core';
import { eventNameMatches } from '../../app/calendar-name-check';
import type { CalendarAccess } from '../../views/calendar';
import { savedInShared, type ShareCapChange } from './share-caps';

// Private shared calendars, children's names (spec 09 B.7), on a save from the event editor: every save into a shared calendar, or move into one, from any guardian's device.
// It finds the shared calendar the save writes into and the event as it will be saved (with the series' kept overrides, or the occurrence's override), and returns the children's
// names its shared text names. A co-guardian's device needs only the calendar's `shared` flag and its events for this, as the caps do.

/** The children's names the saved event names, or an empty list when the save is into no shared calendar or names none. `id` is the event the save writes (the new half for "this and following"). */
export function shareNameWarning(snap: Snapshot, viewer: string, owner: string, id: string, change: ShareCapChange, access?: CalendarAccess): string[] {
  const found = savedInShared(snap, viewer, owner, id, change, access);
  // A copy of a followed calendar's event is never published, so it names no one to people with the link.
  return found && !found.copied ? eventNameMatches(snap, found.saved) : [];
}
