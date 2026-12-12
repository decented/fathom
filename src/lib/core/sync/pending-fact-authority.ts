import { authorityFor } from '../facts/authority';
import { authorityContextOf, itemKey } from '../model/context';
import type { Snapshot } from '../pipeline/rebuild';

/** Positive authority for a fact still waiting for its create. This never changes
 * consensus folding. Existing authority rules must refuse creator-dependent
 * operations without state; notably, a child's to-do edit refuses null state. */
export function pendingFactAuthority(snapshot: Snapshot, id: string): boolean {
  const fact = snapshot.ledger.facts.get(id);
  if (!fact || fact.id !== id || snapshot.model.status.get(id)?.kind !== 'accepted') return false;
  const item = snapshot.model.items.get(itemKey(fact.vaultOwner, fact.content.item, fact.content.type));
  if (!item || item.vaultOwner !== fact.vaultOwner || item.item !== fact.content.item || item.type !== fact.content.type) return false;
  if (item.result.state?.tombstoned || snapshot.model.deleted.has(id) || item.result.ignored.includes(id) ||
    item.result.refused.some(value => value.id === id)) return false;
  if (!item.result.held.some(value => value.id === id && value.reason === 'no-create')) return false;
  // Null state deliberately grants no permission derived from an absent creator.
  return authorityFor(authorityContextOf(snapshot.ledger, fact.vaultOwner, fact.tierName))(
    { id, author: fact.author, content: fact.content }, fact.content.op, null,
  ).ok;
}
