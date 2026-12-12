import type { AuthorityContext, TierName } from '../facts/authority';
import type { FactType } from '../facts/types';
import { familyViewOf } from '../family/record';
import type { Ledger } from './ledger';

export function itemKey(vaultOwner: string, item: string, type: FactType): string {
  return `${vaultOwner}|${item}|${type}`;
}

/** Current accepted family and resolved bindings, independent of model folding. */
export function authorityContextOf(ledger: Ledger, vaultOwner: string, tierName: TierName): AuthorityContext {
  return { family: familyViewOf(ledger.record), vaultOwner, tierName, personOfDevice: (d) => ledger.devices.get(d)?.person ?? null };
}
