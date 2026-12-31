import type { Snapshot } from '../../core';
import { entryDetail } from '../../views';

// The routes are `/log/[entry]` and `/log/[entry]/edit` (spec 15 §7), so an entry's owner is found from its id: the person being viewed
// first, then everyone else the viewer can see. An explicit owner keeps links unambiguous across vaults.

export function entryOwner(snap: Snapshot, candidates: readonly (string | null)[], viewer: string, id: string, ownerHint?: string): string | null {
  if (ownerHint !== undefined) return entryDetail(snap, ownerHint, id, viewer) !== null ? ownerHint : null;
  for (const owner of new Set(candidates.filter((c): c is string => c !== null)))
    if (entryDetail(snap, owner, id, viewer) !== null) return owner;
  return null;
}

/** The owner of the entry on screen, and what it was found for. */
export interface FoundOwner {
  owner: string;
  id: string;
  viewer: string;
}

/**
 * The owner the entry's page works with. While the entry is being edited the owner found first is kept, so an entry deleted on another device does not close the editor
 * under the person: the words stay and Done says what happened (spec 07 §6). It is kept only for the same entry and person, and while a profile is open.
 * A page that only reads follows `found`.
 */
export function editingOwner(kept: FoundOwner | null, found: string | null, now: { id: string; viewer: string; edit: boolean; open: boolean }): FoundOwner | null {
  if (now.edit && now.open && kept !== null && kept.id === now.id && kept.viewer === now.viewer) return kept;
  return found === null ? null : { owner: found, id: now.id, viewer: now.viewer };
}

/** What makes the editor at `/log/new` a different one (spec 07 §2): the draft it resumes, how it starts, and the project it is linked to. */
export const newEntryKey = (query: URLSearchParams): string => JSON.stringify([query.get('draft'), query.has('guided'), query.has('voice'), query.get('project')]);
