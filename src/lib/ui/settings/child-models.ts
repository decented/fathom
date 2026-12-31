import { cryptoRng, newId, type SaveManyResult, type SaveRequest, type Snapshot } from '../../core';
import { isPlainObject } from '../../core/facts/content';
import type { Service } from '../../core/facts/connection';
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

/** A child whose vault holds copies of one of the guardian's connections, and the requests that bring that vault in step with a change to it. */
export interface CopyChange {
  child: string;
  name: string;
  requests: SaveRequest[];
}

const sameService = (a: unknown, b: Service) =>
  isPlainObject(a) && (['kind', 'provider', 'endpoint', 'token'] as const).every((k) => a[k] === b[k]);
const usedBy = (value: unknown, ids: ReadonlySet<string>) => {
  const chosen = selectedModels(value);
  return !!chosen && (ids.has(chosen.primary.connection) || (!!chosen.fallback && ids.has(chosen.fallback.connection)));
};

/**
 * The live copies of a guardian's connection in each child's vault: those `model_sources` names, and one no source names that carries the same account (two devices
 * assigning at once can overwrite each other's `model_sources`, and a copy left behind would still hold the key).
 */
function copiesOf(snap: Snapshot, guardian: string, connection: string) {
  const account = modelSettings(snap, guardian).accounts.find((a) => a.id === connection);
  return snap.ledger.record.children.flatMap((child) => {
    const items = [...snap.model.items.values()].flatMap((it) => {
      const state = it.result.state;
      return it.vaultOwner === child.pubkey && state && !state.tombstoned ? [{ id: it.item, type: it.type, fields: state.fields }] : [];
    });
    const policies = items.filter((it) => it.type === 'child.policy');
    const sources = new Map(
      policies.flatMap((p) => (isPlainObject(p.fields.model_sources) ? Object.entries(p.fields.model_sources) : [])),
    );
    const copies = items.filter(
      (it) =>
        it.type === 'connection' &&
        (sources.has(it.id) ? sources.get(it.id) === connection : !!account && sameService(it.fields.service, account.service)),
    );
    return copies.length ? [{ child, policies, copies, ids: new Set(copies.map((c) => c.id)) }] : [];
  });
}

/** Removing a connection removes its copies, and turns off each feature that used one: one edit of the child's policy, then the tombstones. */
export function copyRemovals(snap: Snapshot, guardian: string, connection: string): CopyChange[] {
  return copiesOf(snap, guardian, connection).map(({ child, policies, ids }) => {
    const requests: SaveRequest[] = [];
    for (const { id, fields } of policies) {
      const off = childFeatures.filter((f) => usedBy(fields['model_' + f], ids));
      const sources = isPlainObject(fields.model_sources) ? fields.model_sources : {};
      const kept = Object.entries(sources).filter(([copy]) => !ids.has(copy));
      if (!off.length && kept.length === Object.keys(sources).length) continue;
      const on = childFeatures.some((f) => !off.includes(f) && selectedModels(fields['model_' + f]));
      const set = {
        ai_enabled: fields.ai_enabled === true && on,
        ...Object.fromEntries(off.map((f) => ['model_' + f, null])),
        model_sources: Object.fromEntries(kept),
      };
      requests.push({ vaultOwner: child.pubkey, tierName: 'own', content: { type: 'child.policy', op: 'edit', item: id, set } });
    }
    for (const item of ids)
      requests.push({ vaultOwner: child.pubkey, tierName: 'own', content: { type: 'connection', op: 'tombstone', item } });
    return { child: child.pubkey, name: child.name, requests };
  });
}

/** Changing a connection's name or account gives each copy the same. A copy that already has them is left alone. */
export function copyUpdates(
  snap: Snapshot,
  guardian: string,
  connection: string,
  set: { label: string; service: Service },
): CopyChange[] {
  return copiesOf(snap, guardian, connection).flatMap(({ child, copies }) => {
    const requests = copies
      .filter((c) => c.fields.label !== set.label || !sameService(c.fields.service, set.service))
      .map((c): SaveRequest => ({ vaultOwner: child.pubkey, tierName: 'own', content: { type: 'connection', op: 'edit', item: c.id, set } }));
    return requests.length ? [{ child: child.pubkey, name: child.name, requests }] : [];
  });
}

/**
 * Saves the guardian's own change with the children's in one write, which takes all of them or none. A child whose vault cannot be written is left out and returned in
 * `missed`, to be named: it never holds back the guardian's own change.
 */
export async function saveWithCopies(
  own: SaveRequest,
  changes: readonly CopyChange[],
  writable: (child: string) => boolean,
  save: (requests: readonly SaveRequest[]) => Promise<SaveManyResult>,
): Promise<{ ok: boolean; missed: { child: string; name: string }[] }> {
  const named = (list: readonly CopyChange[]) => list.map(({ child, name }) => ({ child, name }));
  const reached = changes.filter((c) => writable(c.child));
  const result = await save([own, ...reached.flatMap((c) => c.requests)]);
  if (result.ok) return { ok: true, missed: named(changes.filter((c) => !reached.includes(c))) };
  // Something changed since the guardian looked: they look again. Any other refusal may be a child's part, so the guardian's own change goes alone.
  const stale = result.reason === 'refused' && result.detail?.startsWith('stale-') === true;
  if (!stale && reached.length > 0 && (await save([own])).ok) return { ok: true, missed: named(changes) };
  return { ok: false, missed: [] };
}
