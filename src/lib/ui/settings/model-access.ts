import { childPolicy, childSelection, ageYears, selectedModels } from '../../ai/child-policy';
import { todayLocal } from '../log/browser';
import type { ProfileSession } from '../../app/runtime';
import { itemKey, type Snapshot, type SaveRequest } from '../../core';
import { SYSTEM_OCR, endpointScope, validService, type Service } from '../../core/facts/connection';
import {
  permitted,
  presetFor,
  childWhy,
  presetEndpoint,
  presets,
  verifiedEndpoint,
  resolveChoice,
  type Account,
  type Choice,
  type ModelFeature,
  type Selection,
  type Withheld,
} from '../../ai/models';
import { settingsItem } from './requests';
import { t } from '../t';

function legacyService(fields: Readonly<Record<string, unknown>>): Service | null {
  if (typeof fields.base_url !== 'string' || typeof fields.preset !== 'string') return null;
  const endpoint = fields.base_url.replace(/\/$/, '');
  const scope = endpointScope(endpoint);
  if (!scope || (fields.local === true && scope === 'cloud')) return null;
  const preset = presets.find((p) => presetEndpoint(p) === endpoint);
  if (fields.preset !== 'custom' && (!preset || fields.preset !== preset.id)) return null;
  const kind = fields.local === true ? scope : 'cloud';
  const service: Service = { kind, endpoint, provider: kind === 'device' ? 'llama-cpp' : (preset?.id ?? 'custom') };
  if (typeof fields.api_key === 'string' && fields.api_key) service.token = fields.api_key;
  try {
    verifiedEndpoint(service);
    return service;
  } catch {
    return null;
  }
}

function legacyAccount(snapshot: Snapshot, factIds: readonly string[], fields: Readonly<Record<string, unknown>>) {
  // Older clients could edit the URL independently of its secret. Require a new
  // connection if an edit touched routing, even if the URL later changed back.
  if (
    fields.api_key &&
    factIds.slice(1).some((id) => {
      const set = snapshot.ledger.facts.get(id)?.content.set;
      return set && ['base_url', 'preset', 'local'].some((field) => field in set);
    })
  )
    return null;
  return legacyService(fields);
}

export function modelSettings(snap: Snapshot | null, owner: string, feature: ModelFeature = 'event_read') {
  const accounts: Account[] = [];
  const family = !!snap?.ledger.record.children.length;
  const guardian = !!snap?.ledger.record.guardians.some((g) => g.pubkey === owner);
  let selection: Selection | null = null;
  const legacy: string[] = [];
  const child = snap && feature !== 'event_read' ? childPolicy(snap,owner) : null;
  if (snap && (guardian || child?.enabled)) {
    for (const item of snap.model.items.values()) {
      const state = item.result.state;
      if (item.type !== 'connection' || item.vaultOwner !== owner || !state || state.tombstoned) continue;
      const label = state.fields.label;
      const service = state.fields.service ?? legacyAccount(snap, state.factIds, state.fields);
      if (typeof label !== 'string') continue;
      if (validService(service)) {
        accounts.push({ id: item.item, label, service, revision: state.factIds.at(-1)! });
      } else legacy.push(label);
    }
    const item = settingsItem(snap, owner);
    const value =
      item && snap.model.items.get(itemKey(owner, item, 'settings'))?.result.state?.fields[`model_${feature}`];
    selection = child ? childSelection(snap,owner,feature) : selectedModels(value);
  }
  return { accounts, selection, guardian, family, legacy, child };
}
export function selectionRequest(
  snap: Snapshot,
  owner: string,
  value: Selection | null,
  feature: ModelFeature = 'event_read',
): SaveRequest {
  const item = settingsItem(snap, owner);
  if (!item) throw new Error('Profile settings unavailable');
  return {
    vaultOwner: owner,
    tierName: 'private',
    content: { type: 'settings', op: 'edit', item, set: { [`model_${feature}`]: value } },
  };
}

export function resolveCurrent(session: ProfileSession, ref: Choice, slot: keyof Selection, feature: ModelFeature = 'event_read') {
  if (session.closed) return;
  const { accounts, selection, family, guardian, child } = modelSettings(session.snapshot(), session.profile.person, feature);
  const current = selection?.[slot];
  if (!current || refKey(current) !== refKey(ref)) return;
  if (child && (!child.enabled || !childRoute(ref,child.member.birth))) return;
  return resolveChoice(ref, accounts, family, guardian || !!child);
}
/** Recheck the serving route at dispatch, including fallback and restored choices. */
export function childRoute(ref: Choice, birth: string, date = todayLocal()) {
  return childWithheld(ref, birth, date) === null;
}
/** Why a child's choice is withheld, or null. Unknown age counts as 0, the strictest. */
export function childWithheld(ref: Pick<Choice, 'kind' | 'provider' | 'via'>, birth: string, date = todayLocal()) {
  if (ref.kind !== 'cloud') return null;
  return childWhy(ref.provider, ref.via, ageYears(birth, date) ?? 0);
}

/** One plain sentence per reason, naming the providers it covers (spec 12 §3). */
export function withheldSentences(rows: readonly { reason: Withheld; name: string }[]): string[] {
  const order: Withheld[] = ['family', 'conditional', 'under13', 'familyRoute', 'childRoute', 'custom'];
  return order.flatMap((reason) => {
    // Two data values, a data-retention condition and a bar, lead to one Fathom rule: no hosted service of that kind for under-13s.
    const found = rows.filter((r) => r.reason === reason || (reason === 'under13' && r.reason === 'needsZdr'));
    const names = [...new Set(found.map((r) => r.name))].join(', ');
    if (!found.length) return [];
    switch (reason) {
      case 'family': return [t('models.whyFamily', { names })];
      case 'conditional': return [t('models.whyConditional', { names })];
      case 'needsZdr':
      case 'under13': return [t('models.whyUnder13', { names })];
      case 'familyRoute': return [t('models.whyFamilyRoute')];
      case 'childRoute': return [t('models.whyChildRoute')];
      case 'custom': return [t('models.whyCustom')];
    }
  });
}

export function refKey(r: Choice) {
  return JSON.stringify([r.connection, r.provider, r.kind, r.endpoint, r.model, r.via]);
}
export function destination(ref: Pick<Choice, 'kind' | 'provider' | 'endpoint' | 'via'>) {
  const host = ref.endpoint;
  if (ref.kind === 'device' && ref.provider === SYSTEM_OCR) return t('models.systemLocation');
  if (ref.kind === 'device') return t('models.whereDevice', { host });
  if (ref.kind === 'lan') return t('models.whereLan', { host });
  const provider = presetFor(ref.provider)?.name ?? t('models.custom');
  if (ref.via === 'auto') return t('models.whereAuto', { provider, host });
  if (ref.via !== 'direct') return t('models.wherePinned', { provider, host, route: ref.via });
  return t('models.whereCloud', { provider, host });
}
export function describe(ref: Choice, accounts: Account[]) {
  const label = accounts.find((a) => a.id === ref.connection)?.label;
  return [label, ref.model, destination(ref)].filter(Boolean).join(' · ');
}

async function markerName(ref: Choice, input?: 'text'|'audio') {
  const sum = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(refKey(ref)+(input ? '/'+input : '')));
  return Array.from(new Uint8Array(sum), (b) => b.toString(16).padStart(2, '0')).join('');
}
/** Readiness belongs to the local device. Backups keep the reference and route, never a promise that the model is installed. */
export async function checkedHere(session: ProfileSession, ref: Choice, account: Account, mark = false, input?: 'text'|'audio') {
  return session.modelReady(await markerName(ref,input), account.revision, mark);
}
export function mayConnect(session: ProfileSession, service: Service) {
  const state = modelSettings(session.snapshot(), session.profile.person);
  return !session.closed && permitted(service, state.family, state.guardian);
}
