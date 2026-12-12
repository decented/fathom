import type { FamilyRecord } from '../family/record';
import type { Snapshot } from '../pipeline/rebuild';

/**
 * The folded `vault.config` facts by vault id, for the key ring (spec 06 §6, 04 §5). A config counts only for a vault the
 * current record names for the same owner; with several for one vault the first by item key wins (deterministic).
 */
/** The selector reads only these fields; history views carry no ledger or authority claims. */
export interface ConfigItemView {
  readonly type: string; readonly vaultOwner: string;
  readonly result: { readonly state: { readonly fields: Readonly<Record<string, unknown>>; readonly tombstoned: boolean } | null };
}
export function foldedConfigItems<T extends ConfigItemView>(snap: { readonly records: readonly FamilyRecord[]; readonly model: { readonly items: ReadonlyMap<string, T> } }): Map<string, T> {
  const record = snap.records[snap.records.length - 1];
  const out = new Map<string, T>();
  if (!record) return out;
  for (const key of [...snap.model.items.keys()].sort()) {
    const it = snap.model.items.get(key)!;
    if (it.type !== 'vault.config') continue;
    const st = it.result.state;
    if (!st || st.tombstoned) continue;
    const vault = st.fields['vault'];
    if (typeof vault !== 'string' || out.has(vault)) continue;
    if (!record.vaults.some((v) => v.vaultId === vault && v.pubkey === it.vaultOwner)) continue;
    out.set(vault, it);
  }
  return out;
}

/** Canonical fields view of the exact selected items. */
export function foldedConfigs(snap: Pick<Snapshot, 'records' | 'model'>): Map<string, unknown> {
  return new Map([...foldedConfigItems(snap)].map(([vault, item]) => [vault, item.result.state!.fields]));
}

export const configsKey = (m: ReadonlyMap<string, unknown>): string => JSON.stringify([...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
