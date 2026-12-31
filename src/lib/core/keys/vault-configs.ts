import type { FamilyRecord } from '../family/record';
import type { Snapshot } from '../pipeline/rebuild';
import { countedFields } from './root-notes';
import { itemKey } from '../model/context';

/**
 * The folded `vault.config` facts by vault id, for the key ring (spec 06 §6, 04 §5). A config counts only for a vault the
 * current record names for the same owner; with several for one vault the one under the vault's own id wins, else the first by item key (deterministic).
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
    if (typeof vault !== 'string' || out.has(vault) && key !== itemKey(it.vaultOwner, vault, 'vault.config')) continue;
    if (!record.vaults.some((v) => v.vaultId === vault && v.pubkey === it.vaultOwner)) continue;
    out.set(vault, it);
  }
  return out;
}

/** Canonical fields view of the exact selected items, with only the root notes that count (`countedFields`, spec 04 §6). */
export function foldedConfigs(snap: Pick<Snapshot, 'records' | 'model' | 'ledger'>): Map<string, unknown> {
  const vaults = snap.records.at(-1)?.vaults ?? [];
  return new Map([...foldedConfigItems(snap)].map(([vault, item]) => [vault, countedFields(snap, vaults.find((v) => v.vaultId === vault)!, item.result.state!.fields, item.item)]));
}

/** Whether an accepted version of a configuration names a root that the folded one doesn't. What that comes to is for `lost-root`, which is loaded only then. */
export function rootsLeftOut(snap: Pick<Snapshot, 'ledger'>, configs: ReadonlyMap<string, unknown>): boolean {
  for (const { content: c } of snap.ledger.facts.values()) if (c.type === 'vault.config') {
    const has = (configs.get(c.item) as { roots?: object } | undefined)?.roots ?? {};
    for (const fp of Object.keys(c.set?.['roots'] ?? {})) if (!Object.hasOwn(has, fp)) return true;
  }
  return false;
}

export const configsKey = (m: ReadonlyMap<string, unknown>): string => JSON.stringify([...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
