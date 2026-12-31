import { currentEpochOf } from '../../app/tier-rotation';
import type { Fathom, Snapshot } from '../../core';

/** Whether this device holds the key it would write the child's `own` tier with (it may hold only an older one, which still reads). */
export function canWriteOwn(access: Pick<Fathom, 'canReadEpoch'>, snap: Snapshot, child: string): boolean {
  const vault = snap.ledger.record.vaults.find((v) => v.pubkey === child);
  const tier = vault?.tiers['own'];
  return !!vault && tier !== undefined && access.canReadEpoch(tier, currentEpochOf(snap, vault, tier));
}
