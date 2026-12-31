import type { FactType } from '../facts/types';
import type { Snapshot } from '../pipeline/rebuild';
import { itemKey } from './context';
import { counts, droppedFacts, factsOf, shownFacts } from './dropped';
import type { LedgerFact } from './ledger';
import { MOVING_TYPES } from './present';

// What others are still given of an item that is private now (spec 05 §7, 06 §3 "Still shared"): a take-back ends only the shares its device knows of. Only what needs it loads this: the screens that say so and
// the save that ends it (ui/plan/stop-sharing.ts).

/**
 * Every fact of an item that is private now, in a tier others read, that counts and that no purge has named, in fold order. All of it sorts before the item's latest `create`, or is a change whose own `create` is
 * gone, since a later `create` there would be what the item shows. Empty on a device that doesn't read the owner's private tier: there the item isn't private, or isn't there.
 */
export function unendedFacts(snap: Snapshot, owner: string, item: string, type: FactType): readonly LedgerFact[] {
  if (!MOVING_TYPES.has(type) || shownFacts(snap, owner, item, type)[0]?.tierName !== 'private') return [];
  const dropped = droppedFacts(snap, owner, item, type);
  return factsOf(snap, itemKey(owner, item, type)).filter((f) => f.tierName !== 'private' && f.content.op !== 'tombstone' && !dropped.has(f.id) && counts(snap, f));
}

/**
 * The shares of a private item that nothing has ended, oldest first: every device that is set up for that tier's readers is still given the item as it stands there. It doesn't matter what they say: one that says
 * what the item says isn't in the list of what it left out. Each tells its tier, its time and whose device made it. A take-back whose purge hasn't come yet looks the same. Ending that one too loses nothing; the list may then hold
 * words that the person had replaced before.
 */
export const stillShared = (snap: Snapshot, owner: string, item: string, type: FactType): readonly LedgerFact[] => unendedFacts(snap, owner, item, type).filter((f) => f.content.op === 'create');
