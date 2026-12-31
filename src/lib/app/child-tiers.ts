import { itemKey, type SaveRequest, type Snapshot } from '../core';
import type { SaveManyOptions } from '../core/session';

/**
 * Spec 01 §6 step 3, 06 §6: the new guardian joins the member lists of every child's `own` and `keepers` tiers in the child's `vault.config` (as a child added
 * later lists every guardian there, `finishChild`). One edit per child vault whose config lacks them, copying the tiers and their epochs as they are (no epoch
 * changes: the guardian reads them from the root they are locked). Saved by this device (a listed guardian's, `vault.config` authority, 06 §4). Nothing when every
 * list has them already, so a repeat saves nothing. `expected` names each config as read, so the save is refused (`stale-item`) if a change (a rotation's new
 * epoch or `removed` list) landed meanwhile, rather than writing the whole `tiers` field over it.
 */
export function childTierMembers(snap: Snapshot, guardian: string): { reqs: SaveRequest[]; expected: NonNullable<SaveManyOptions['expectedItems']>[number][] } {
  const record = snap.ledger.record, reqs: SaveRequest[] = [], expected: NonNullable<SaveManyOptions['expectedItems']>[number][] = [];
  for (const child of record.children) {
    const entry = record.vaults.find((v) => v.pubkey === child.pubkey);
    const state = entry ? snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state : undefined;
    const raw = state && !state.tombstoned ? state.fields['tiers'] : undefined;
    if (!entry || raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const tiers: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    let changed = false;
    for (const name of ['own', 'keepers']) {
      const tierId = entry.tiers[name], tier = tierId === undefined ? undefined : tiers[tierId];
      if (tier === null || typeof tier !== 'object' || Array.isArray(tier)) continue;
      const members = (tier as Record<string, unknown>)['members'];
      if (!Array.isArray(members) || members.includes(guardian)) continue;
      tiers[tierId!] = { ...(tier as Record<string, unknown>), members: [...members, guardian] };
      changed = true;
    }
    if (!changed) continue;
    reqs.push({ vaultOwner: entry.pubkey, tierName: 'keepers', content: { type: 'vault.config', item: entry.vaultId, op: 'edit', set: { tiers } } });
    expected.push({ vaultOwner: entry.pubkey, item: entry.vaultId, type: 'vault.config', factIds: state!.factIds });
  }
  return { reqs, expected };
}
