import { HEX64 } from '../bytes';
import type { TierName } from '../facts/authority';
import { isPlainObject } from '../facts/content';
import { captureEpochHistory } from '../keys/epoch-history';
import { currentRootFp, parseVaultConfig, tierNameOf } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';
import { foldedConfigItems, foldedConfigs } from '../keys/vault-configs';
import type { Snapshot } from '../pipeline/rebuild';
import { captureEpochConfig } from './epoch-fanout-metadata';

export class DeviceSetupRootPlanError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large' | 'not-member' | 'key-conflict') { super(reason); }
}
function fail(reason: DeviceSetupRootPlanError['reason']): never { throw new DeviceSetupRootPlanError(reason); }

export interface DeviceSetupRootVaultPlan {
  readonly vault: string;
  readonly owner: string;
  readonly tierName: TierName;
  readonly currentRoot: string;
  readonly roots: readonly string[];
  /** Only an ordinary candidate and atomic save may give these proposals durable effect. */
  readonly declaration: null | {
    readonly item: string | null;
    readonly set: Readonly<Record<string, unknown>>;
  };
}

function freezeJson(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
}

/** Metadata proposal only: no protected reads, source-binding proof, root disclosure or adoption. */
export function captureDeviceSetupRootPlan(snapshot: Snapshot, person: string, check: () => void,
  additionalHistory: readonly { readonly vault: string; readonly fp: string }[] = []): readonly DeviceSetupRootVaultPlan[] {
  return rootPlan(snapshot, person, check, true, additionalHistory);
}

/** Record-only seed frontier. Existing config possession cannot authenticate its own history. */
export function captureDeviceSetupRecordRootPlan(snapshot: Snapshot, person: string, check: () => void): readonly DeviceSetupRootVaultPlan[] {
  return rootPlan(snapshot, person, check, false, []);
}

function rootPlan(snapshot: Snapshot, person: string, check: () => void, includeConfigs: boolean,
  additionalHistory: readonly { readonly vault: string; readonly fp: string }[]): readonly DeviceSetupRootVaultPlan[] {
  check();
  const record = snapshot.ledger.record;
  if (!record.guardians.some(member => member.pubkey === person)) fail('not-member');
  if (snapshot.records.at(-1)?.eventId !== record.eventId) fail('invalid-local-state');
  const accepted = includeConfigs ? foldedConfigs(snapshot) : new Map<string, unknown>();
  const items = includeConfigs ? foldedConfigItems(snapshot) : new Map(), configs = new Map<string, unknown>();
  // Capture before the canonical tolerant projection walks any nested configuration value.
  for (const entry of record.vaults) {
    check();
    const child = record.children.find(member => member.pubkey === entry.pubkey);
    if (entry.pubkey !== person && !child?.links.some(link => link.guardian === person)) continue;
    const raw = accepted.get(entry.vaultId);
    if (raw !== undefined) configs.set(entry.vaultId, captureEpochConfig(raw, check));
  }
  // The shared private frontier skips ambiguous old mappings. Camera setup refuses applicable
  // ambiguity rather than claiming a complete transfer after omitting a signed historical promise.
  const applicable = record.vaults.filter(entry => entry.pubkey === person
    || record.children.find(member => member.pubkey === entry.pubkey)?.links.some(link => link.guardian === person));
  // Additional metadata has no authority here. Only a rooted proof may justify using this proposal.
  if (additionalHistory.length > 512) fail('scope-too-large');
  const extra = new Map<string, Set<string>>();
  for (const value of additionalHistory) {
    const { vault, fp } = value; check();
    if (typeof fp !== 'string' || !HEX64.test(fp) || !applicable.some(entry => entry.vaultId === vault)) fail('invalid-local-state');
    let roots = extra.get(vault); if (!roots) extra.set(vault, roots = new Set()); roots.add(fp);
  }
  let occurrences = 0;
  const tick = (): void => { check(); if (++occurrences > 16384) fail('scope-too-large'); };
  for (const historical of snapshot.records) {
    tick();
    const vaultCounts = new Map<string, number>(), tierCounts = new Map<string, number>();
    for (const old of historical.vaults) {
      tick(); vaultCounts.set(old.vaultId, (vaultCounts.get(old.vaultId) ?? 0) + 1);
      for (const tier of Object.values(old.tiers)) { tick(); tierCounts.set(tier, (tierCounts.get(tier) ?? 0) + 1); }
    }
    for (const old of historical.vaults) {
      tick();
      const entry = applicable.find(value => value.pubkey === old.pubkey && value.vaultId === old.vaultId);
      if (!entry) continue;
      for (const [name, tier] of Object.entries(old.tiers)) {
        tick();
        if (!Object.entries(entry.tiers).some(([currentName, currentTier]) => tier === currentTier && tierNameOf(name) === tierNameOf(currentName))) continue;
        if (vaultCounts.get(old.vaultId) !== 1 || tierCounts.get(tier) !== 1) fail('invalid-local-state');
      }
    }
  }
  const frontier = captureEpochHistory(record, snapshot.records, { check, reject: fail }, configs);
  const plans: DeviceSetupRootVaultPlan[] = [];
  let tuples = 0;
  try {
    for (const entry of record.vaults) {
      check();
      const child = record.children.find(member => member.pubkey === entry.pubkey);
      if (entry.pubkey !== person && !child?.links.some(link => link.guardian === person)) continue;
      if (plans.length >= 64) fail('scope-too-large');
      const tierIds = new Set(Object.values(entry.tiers));
      if (!tierIds.size || [...tierIds].some(tier => {
        const place = frontier.current.get(tier);
        return !place || place.owner !== entry.pubkey || place.vault !== entry.vaultId;
      })) fail('invalid-local-state');
      const owned = configs.get(entry.vaultId);
      if (owned !== undefined && (!isPlainObject(owned) || owned.vault !== entry.vaultId || !isPlainObject(owned.roots) || !isPlainObject(owned.tiers))) fail('invalid-local-state');
      const config = owned === undefined ? null : parseVaultConfig(owned, entry.vaultId, tierIds, { HEX64, isPlainObject, parseEpochId });
      if (owned !== undefined) {
        const fields = owned as Record<string, unknown>;
        for (const [fp, info] of Object.entries(fields.roots as Record<string, unknown>)) {
          check();
          if (!HEX64.test(fp) || !isPlainObject(info)
            || Object.hasOwn(info, 'current') && typeof info.current !== 'boolean'
            || Object.hasOwn(info, 'n') && (!Number.isSafeInteger(info.n) || (info.n as number) < 1)
            || info.current === true && !Number.isSafeInteger(info.n)) fail('invalid-local-state');
        }
        for (const [name, id] of Object.entries(entry.tiers)) {
          check();
          const value = (fields.tiers as Record<string, unknown>)[id];
          if (value === undefined) continue;
          if (!isPlainObject(value) || Object.hasOwn(value, 'name') && (typeof value.name !== 'string' || tierNameOf(value.name) !== tierNameOf(name))
            || Object.hasOwn(value, 'epochs') && !Array.isArray(value.epochs)) fail('invalid-local-state');
          for (const epoch of (value.epochs ?? []) as unknown[]) {
            check();
            if (!isPlainObject(epoch) || typeof epoch.id !== 'string' || typeof epoch.root_fp !== 'string'
              || !HEX64.test(epoch.root_fp) || parseEpochId(epoch.id)?.fp8 !== epoch.root_fp.slice(0, 8)) fail('invalid-local-state');
          }
        }
      }
      const roots = new Set([entry.rootFp, ...(config?.roots ?? []), ...(extra.get(entry.vaultId) ?? [])]);
      for (const place of frontier.history.values()) {
        check(); if (place.vault === entry.vaultId && place.owner === entry.pubkey) roots.add(place.fp);
      }
      if (roots.size > 256 || (tuples += roots.size) > 512) fail('scope-too-large');
      const prefixes = new Map<string, string>();
      for (const fp of roots) {
        check(); if (!HEX64.test(fp)) fail('invalid-local-state');
        const prefix = fp.slice(0, 8), prior = prefixes.get(prefix);
        if (prior !== undefined && prior !== fp) fail('key-conflict');
        prefixes.set(prefix, fp);
      }
      const missing = [...roots].filter(fp => fp !== entry.rootFp && !config?.roots.includes(fp)).sort();
      let declaration: DeviceSetupRootVaultPlan['declaration'] = null;
      if (missing.length) {
        const rootEntries: Record<string, unknown> = { ...(isPlainObject(owned) ? owned.roots as Record<string, unknown> : {}) };
        for (const fp of missing) rootEntries[fp] = {};
        const set = owned === undefined
          ? { vault: entry.vaultId, roots: rootEntries, tiers: Object.fromEntries(Object.entries(entry.tiers).map(([name, id]) => [id, { name: tierNameOf(name), epochs: [] }])) }
          : { roots: rootEntries };
        freezeJson(set);
        declaration = Object.freeze({ item: items.get(entry.vaultId)?.item ?? null, set });
      }
      plans.push(Object.freeze({ vault: entry.vaultId, owner: entry.pubkey, tierName: child ? 'keepers' : 'private',
        currentRoot: currentRootFp(entry, config), roots: Object.freeze([...roots].sort()), declaration }));
    }
    check(); return Object.freeze(plans);
  } finally { frontier.current.clear(); frontier.history.clear(); }
}
