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
