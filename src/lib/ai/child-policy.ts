import type { Snapshot } from '../core/pipeline/rebuild';
import { itemKey } from '../core/model/context';
import { isPlainObject } from '../core/facts/content';
import { isChoice, type ModelFeature, type Selection } from './models';

/** A single guardian-authored policy in the child's own vault. Resolve ambiguity by withholding AI. */
export function childPolicy(snapshot: Snapshot, child: string) {
  const member = snapshot.ledger.record.children.find((c) => c.pubkey === child);
  const vault = snapshot.ledger.record.vaults.find((v) => v.pubkey === child);
  if (!member || !vault) return null;
  const rows = [...snapshot.model.items.values()].filter(
    (it) => it.type === 'child.policy' && it.vaultOwner === child && it.result.state && !it.result.state.tombstoned,
  );
  if (rows.length > 1) return null;
  const id = rows[0]?.item ?? vault.vaultId;
  const state = snapshot.model.items.get(itemKey(child, id, 'child.policy'))?.result.state;
  const fields = state?.fields ?? {};
  const budget =
    typeof fields.budget_tokens === 'number' && Number.isSafeInteger(fields.budget_tokens) && fields.budget_tokens >= 0
      ? fields.budget_tokens
      : 50_000;
  return { id, state, member, budget, enabled: fields.ai_enabled === true, fields };
}

export function selectedModels(raw: unknown): Selection | null {
  if (!isPlainObject(raw) || !isChoice(raw.primary)) return null;
  return { primary: raw.primary, ...(isChoice(raw.fallback) ? { fallback: raw.fallback } : {}) };
}

export function childSelection(snap: Snapshot, child: string, feature: ModelFeature) {
  const policy = childPolicy(snap, child);
  return policy?.enabled && feature !== 'event_read' ? selectedModels(policy.fields['model_' + feature]) : null;
}

/** Age is measured at this month. Unknown age uses the most restrictive child permissions. */
export function ageYears(birth: string, date: string): number | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(birth) || !/^\d{4}-\d\d-\d\d$/.test(date)) return null;
  const n = Number(date.slice(0, 4)) - Number(birth.slice(0, 4)) - Number(date.slice(5, 7) < birth.slice(5));
  return n < 0 ? null : n;
}
