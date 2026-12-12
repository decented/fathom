import { instantToWall } from '../core/calendar/wall-time';
import type { Snapshot } from '../core';

// Spec 09 B.4: the runtime's cheap checks for the private-calendar-publish task, kept out of the publisher's own chunk, which loads only when this profile holds a share.

/** How many live `cal.share` items this person's vault holds (any state). */
export function heldShareCount(snap: Snapshot | null, person: string): number {
  if (!snap) return 0;
  let n = 0;
  for (const m of snap.model.items.values()) if (m.vaultOwner === person && m.type === 'cal.share' && m.result.state && !m.result.state.tombstoned) n++;
  return n;
}

/** A mark that moves when anything a share publishes from could have changed: a share, a named calendar, an event or an override in this person's vault. Empty when
 * the person holds no share, so a profile that shares nothing asks for no round. */
export function calendarShareMark(snap: Snapshot | null, person: string): string {
  if (!snap || heldShareCount(snap, person) === 0) return '';
  const parts: string[] = [snap.ledger.record.eventId];
  for (const m of snap.model.items.values()) {
    if (m.vaultOwner !== person || (m.type !== 'cal.share' && m.type !== 'cal.calendar' && m.type !== 'cal.event' && m.type !== 'cal.override')) continue;
    parts.push(`${m.key}=${m.result.state?.factIds.join(',') ?? ''}`);
  }
  return parts.sort().join('|');
}

/** Today's date where this device is (age-out, M-6). */
export function localToday(nowSec: number): string {
  return instantToWall(nowSec * 1000, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC').date;
}
