import type { Snapshot } from '../../core';
import { projects } from '../../views';

// The route is `/plan/project/[id]` (spec 15 §7), so the owner is found from the id: the person being viewed first, then everyone else the
// viewer can see. An explicit owner keeps links unambiguous across vaults.

export function projectOwner(snap: Snapshot, candidates: readonly (string | null)[], viewer: string, id: string, ownerHint?: string): string | null {
  if (ownerHint !== undefined) return projects(snap, ownerHint, viewer).some((p) => p.id === id) ? ownerHint : null;
  for (const owner of new Set(candidates.filter((c): c is string => c !== null)))
    if (projects(snap, owner, viewer).some((p) => p.id === id)) return owner;
  return null;
}
