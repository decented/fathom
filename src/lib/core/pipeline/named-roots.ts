import { HEX64 } from '../bytes';
import { isPlainObject } from '../facts/content';
import type { TierName } from '../facts/authority';
import type { VaultEntry } from '../family/record';
import { currentRootFp, currentWriteEpoch, parseVaultConfig } from '../keys/ring-metadata';
import { countedFields, rootNotes } from '../keys/root-notes';
import { parseEpochId } from '../keys/vault';
import { itemKey } from '../model/context';
import type { Snapshot } from './rebuild';

// The roots a vault's record and configuration name, and the epochs under them (spec 04 §6): which is the newest, and where something goes while the current one isn't here.

/** The vault's accepted configuration, with only the root notes that count (04 §6). */
function countedConfig(snap: Snapshot, entry: VaultEntry): unknown {
  const state = snap.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))?.result.state;
  return state && !state.tombstoned ? countedFields(snap, entry, state.fields) : undefined;
}
const configOf = (snap: Snapshot, entry: VaultEntry) => parseVaultConfig(countedConfig(snap, entry), entry.vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId });
/** The vault's current root, by the one rule the key ring uses (`currentRootFp`, 06 §6): the record's, or the single successor note that counts (04 §6), marked `current` with a
 * higher `n` than the record's `root_n`; two different roots tied at the highest `n` are no usable successor, so the record's root stays. */
export const currentRootOf = (snap: Snapshot, entry: VaultEntry): string => currentRootFp(entry, configOf(snap, entry));
/** The newest epoch of a tier under one of the vault's roots, as the accepted config names it. */
export const newestEpochOf = (snap: Snapshot, entry: VaultEntry, tierId: string, rootFp: string): string => currentWriteEpoch(tierId, rootFp, configOf(snap, entry), [], parseEpochId);

/** Every root that a version of the record or an accepted configuration names for the vault, the one with the highest number first. */
export function rootsNamed(snap: Snapshot, entry: VaultEntry): string[] {
  const known = new Map<string, number>();
  for (const r of snap.records) for (const v of r.vaults) if (v.vaultId === entry.vaultId && v.pubkey === entry.pubkey) known.set(v.rootFp, v.rootN);
  for (const [fp, { n }] of rootNotes(snap, entry).first) known.set(fp, n);
  return [...known].sort((a, b) => b[1] - a[1]).map(([fp]) => fp);
}

/**
 * The newest epoch of the newest named root that is here, for a tier whose current one isn't (spec 02 §2 "A child's root nobody has"). `holds`: whether the root is here to be written under; `opens`: whether
 * the epoch's key is. A root that nothing names never is one of these: the other phones may not have it. Null without any.
 */
export async function newestHeldEpoch(snap: Snapshot, owner: string, tierName: TierName, holds: (vaultId: string, fp: string) => Promise<boolean>, opens: (epoch: string) => boolean): Promise<string | null> {
  const entry = snap.records.at(-1)?.vaults.find((v) => v.pubkey === owner), tierId = entry?.tiers[tierName];
  if (entry && tierId !== undefined) for (const fp of rootsNamed(snap, entry)) {
    const epoch = newestEpochOf(snap, entry, tierId, fp);
    if (await holds(entry.vaultId, fp) && opens(epoch)) return epoch;
  }
  return null;
}
