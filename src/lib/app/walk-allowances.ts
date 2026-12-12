import { allowanceSet, type WalkAllowance } from '../core/calendar';
import type { CopyLink } from './communities';

// What the walks of a followed calendar's series may cost in an app run (core recurrence's `walkAllowance`). The organiser, outside the family, can make every series of a
// calendar ask for a walk of up to `EXPAND_REACH` candidates (about 10,000 conversions each, 256 entries a calendar) on the first draw after each start; one allowance per
// follow bounds that to about a second of work a calendar. It is spent by the follow's private-calendar layer and by the family's copies of its events together, since a copy
// carries the organiser's rule. The copy's fact names no follow (its `source` is a hash), and adds nothing for it; the guardian's device knows it from its copy links. A copy no link
// names (on a child's device, or before the links are read) is walked under the allowance of its bucket instead (views/calendar.ts `copyWalkAllowance`).

/** Zone conversions the walks of one followed calendar's series (and its copies) may spend in an app run. */
export const FOLLOW_WALK_ALLOWANCE = 50_000;
/** At most this many follows have an allowance of their own in a run (a profile follows at most 20 calendars); any more share one overflow allowance, and none is dropped to make room (a dropped follow would start again with a full allowance). */
export const ALLOWANCES_MAX = 256;
const allowances = allowanceSet(FOLLOW_WALK_ALLOWANCE, ALLOWANCES_MAX);
/** The walk allowance of a follow for this app run: one budget, shared by every draw of its calendar until the app restarts. */
export function followWalkAllowance(follow: string): WalkAllowance {
  return allowances.get(follow);
}

// Which follow each copy came from, per profile (the links are the profile's own: a read for another profile must not empty this one's), and who is told when a profile's links change.
const copyFollows = new Map<string, ReadonlyMap<string, string>>();
const listeners = new Set<() => void>();
const copyKey = (owner: string, item: string): string => `${owner}:${item}`;
const sameLinks = (a: ReadonlyMap<string, string> | undefined, b: ReadonlyMap<string, string>): boolean => (a?.size ?? 0) === b.size && [...b].every(([key, follow]) => a?.get(key) === follow);
/** Remember which follow each of a profile's copies came from, from its saved copy links (replacing what was remembered for that profile): called whenever the links are read or written. The listeners are told only when they changed. */
export function rememberCopyFollows(profile: string, copies: readonly Pick<CopyLink, 'owner' | 'event' | 'follow'>[]): void {
  const next = new Map(copies.map((c) => [copyKey(c.owner, c.event), c.follow] as const));
  if (sameLinks(copyFollows.get(profile), next)) return;
  if (next.size === 0) copyFollows.delete(profile); else copyFollows.set(profile, next);
  for (const listener of [...listeners]) listener();
}
/** Be told when any profile's copy links changed (the screens and reminders draw again: a copy cut under its bucket's allowance may be told in full under its follow's). Returns the stop. */
export function subscribeCopyFollows(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** The allowance of the follow a copy (family item `owner`, `id`) of this profile came from, or undefined when its link is not known on this device (the views then use its bucket's allowance). */
export function copyFollowAllowance(profile: string, copy: { owner: string; id: string }): WalkAllowance | undefined {
  const follow = copyFollows.get(profile)?.get(copyKey(copy.owner, copy.id));
  return follow === undefined ? undefined : followWalkAllowance(follow);
}
