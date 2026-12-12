import type { Fathom, KeyStore } from '../core';
import { childLocksName } from './key-names';

// Child root locks that an earlier build kept in the sealed KeyStore (`childlocks:<vault id>`, a stopgap from before core could store them): moved into the
// database through the core call `storeChildRootLocks` (spec 04 §3, 05 §9), so the export carries them and a forgotten-lock re-key keeps them. The stopgap value
// is deleted only once core holds the locks.

/**
 * For each child the accepted record lists a vault for that still has a stopgap value in `keyStore`: stores the child's root locks in the database and deletes
 * the value. A guardian's full profile only (core refuses any other person). Returns how many vaults were moved. A repeat is harmless (core stores the locks
 * once per child).
 */
export async function migrateChildLocks(fathom: Fathom, keyStore: KeyStore): Promise<number> {
  const rec = fathom.snapshot()?.records.at(-1);
  if (!rec || !fathom.writable) return 0;
  let moved = 0;
  for (const v of rec.vaults) {
    if (!rec.children.some((c) => c.pubkey === v.pubkey)) continue;
    const name = childLocksName(v.vaultId);
    const kept = await keyStore.get(name);
    if (kept === null) continue;
    kept.fill(0); // ciphertext, but nothing here needs it: core rebuilds the locks from the root this device holds
    const r = await fathom.storeChildRootLocks({ vaultId: v.vaultId, child: v.pubkey });
    if (!r.ok) continue; // not a guardian here, or no root held: the value stays where it is
    await keyStore.delete(name);
    moved++;
  }
  return moved;
}
