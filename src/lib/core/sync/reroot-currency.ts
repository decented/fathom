import { HEX64 } from '../bytes';
import { isPlainObject } from '../facts/content';
import type { FamilyRecord } from '../family/record';
import { currentRootFp, parseVaultConfig } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';
import type { RerootRole } from './reroot-publication-evidence';

/**
 * Whether a re-root wrap's root is still the one to publish (spec 04 §6, 06 §5 (c), §6 successor notes), from the accepted record and folded vault configs:
 *  - `current`: the vault's current root (the record's `root_fp`, or the successor the config names);
 *  - `superseded`: never again — it was named (by the record, or in the config) and a later successor replaced it, or, for a root hello, the record already names it;
 *  - `unknown`: not decidable now: the vault is not in the record, the config still marks this root current beside another tied one, or nothing names the root yet
 *    (a re-root stores its locks and deliveries before its config names the root, 04 §6, so such a wrap is not superseded; the re-root proof treats it as current
 *    when it is this device's own re-root of a root it holds, so the locks go out before anything names the root).
 */
export function rerootRootCurrency(record: Pick<FamilyRecord, 'vaults'>, configs: ReadonlyMap<string, unknown>, vaultId: string, rootFp: string, role: RerootRole): 'current' | 'superseded' | 'unknown' {
  const entry = record.vaults.find(value => value.vaultId === vaultId);
  if (!entry) return 'unknown';
  // A hello asks the managing guardian to list its root; once the record does, it has done its work.
  if (role === 'root-hello' && rootFp === entry.rootFp) return 'superseded';
  const cfg = parseVaultConfig(configs.get(vaultId), vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId });
  if (rootFp === currentRootFp(entry, cfg)) return 'current';
  if (cfg?.currentRoots.some(value => value.fp === rootFp)) return 'unknown';
  // Named once (the record's root, or listed in the config) and no longer current: a successor replaced it, and a re-root never names an old root again.
  return rootFp === entry.rootFp || cfg?.roots.includes(rootFp) ? 'superseded' : 'unknown';
}
