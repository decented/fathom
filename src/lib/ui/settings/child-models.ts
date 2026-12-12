import { cryptoRng, newId, type SaveRequest, type Snapshot } from '../../core';
import { isPlainObject } from '../../core/facts/content';
import { itemKey } from '../../core/model/context';
import type { Choice, ModelFeature, Selection, Account } from '../../ai/models';
import { childPolicy, selectedModels } from '../../ai/child-policy';
import { childRoute, modelSettings, refKey } from './model-access';

export const childFeatures = ['log_turn', 'entry_wrap', 'transcribe'] as const;

/** The guardian's account is copied into the child's encrypted own tier only for an explicit assignment. */
export function childAssignment(
  snap: Snapshot,
  guardian: string,
  child: string,
  feature: ModelFeature,
  selection: Selection | null,
  account?: Account,
) {
  const policy = childPolicy(snap, child);
  if (!policy || feature === 'event_read' || !snap.ledger.record.guardians.some((g) => g.pubkey === guardian))
    throw new Error('No permission');
  const refs = selection ? [selection.primary, ...(selection.fallback ? [selection.fallback] : [])] : [];
  if (refs.some((ref) => !childRoute(ref, policy.member.birth))) throw new Error('Restricted route');
  const before = Object.fromEntries(childFeatures.map((f) => [f, selectedModels(policy.fields['model_' + f])]));
  const sources = Object.fromEntries(
    Object.entries(isPlainObject(policy.fields.model_sources) ? policy.fields.model_sources : {}).filter(
      (pair): pair is [string, string] => typeof pair[1] === 'string',
    ),
  );
  let next = selection;
  const requests: SaveRequest[] = [];
  if (account) {
    const actual = modelSettings(snap, guardian).accounts.find(
      (a) => a.id === account.id && a.revision === account.revision,
    );
    if (
      !actual ||
      !refs.some(
        (r) =>
          r.connection === actual.id &&
          r.provider === actual.service.provider &&
          r.endpoint === actual.service.endpoint &&
          r.kind === actual.service.kind,
      )
    )
      throw new Error('Connection changed');
    const prior = Object.entries(sources).find(([, source]) => source === actual.id)?.[0];
    const existing = prior && snap.model.items.get(itemKey(child, prior, 'connection'))?.result.state;
    const copy = existing && !existing.tombstoned ? existing : null;
    const id = prior && copy ? prior : newId(cryptoRng);
    sources[id] = actual.id;
    if (next) {
      const remap = (r: Choice) => (r.connection === actual.id ? { ...r, connection: id } : r);
      next = { primary: remap(next.primary), ...(next.fallback ? { fallback: remap(next.fallback) } : {}) };
      if (next.fallback && refKey(next.primary) === refKey(next.fallback))
        throw new Error('Choose a different fallback');
    }
    requests.push({
      vaultOwner: child,
      tierName: 'own',
      content: {
        type: 'connection',
        op: copy ? 'edit' : 'create',
        item: id,
        set: { label: actual.label, service: actual.service },
      },
    });
  }
  const after = { ...before, [feature]: next };
  const used = new Set(
    Object.values(after).flatMap((s) =>
      s ? [s.primary.connection, ...(s.fallback ? [s.fallback.connection] : [])] : [],
    ),
  );
  requests.push({
    vaultOwner: child,
    tierName: 'own',
    content: {
      type: 'child.policy',
      op: policy.state ? 'edit' : 'create',
      item: policy.id,
      set: {
        ai_enabled: used.size > 0,
        ['model_' + feature]: next,
        model_sources: Object.fromEntries(Object.entries(sources).filter(([id]) => used.has(id))),
        ...(!policy.state ? { budget_tokens: 50_000, share_name: false, share_age: 'band' } : {}),
      },
    },
  });
  const old = new Set(
    Object.values(before).flatMap((s) =>
      s ? [s.primary.connection, ...(s.fallback ? [s.fallback.connection] : [])] : [],
    ),
  );
  for (const id of old) {
    if (used.has(id)) continue;
    const copy = snap.model.items.get(itemKey(child, id, 'connection'))?.result.state;
    if (copy && !copy.tombstoned)
      requests.push({ vaultOwner: child, tierName: 'own', content: { type: 'connection', op: 'tombstone', item: id } });
  }
  return requests;
}
