import { HEX64 } from '../bytes';
import { isPlainObject } from '../facts/content';
import type { FamilyRecord } from '../family/record';
import { parseVaultConfig, tierNameOf } from './ring-metadata';
import { parseEpochId } from './vault';

/** Metadata-only cancellation/bounds checks; this frontier grants no key or ordinary durable credit. */
export interface EpochHistoryGuard {
  check(): void;
  reject(reason: 'scope-too-large' | 'invalid-local-state'): never;
}

export const EPOCH_HISTORY_MAX_OCCURRENCES = 16384;
interface Mapping { owner: string; vault: string; tier: string; name: string; fp: string }
export interface EpochHistoryFrontier { current: Map<string, Mapping>; history: Map<string, Mapping> }

/** Own a bounded metadata frontier before dispatching any protected read. */
export function captureEpochHistory(record: FamilyRecord, records: readonly FamilyRecord[], reads: EpochHistoryGuard, vaultConfigs?: ReadonlyMap<string, unknown>): EpochHistoryFrontier {
  let occurrences = 0;
  const tick = (): void => { reads.check(); if (++occurrences > EPOCH_HISTORY_MAX_OCCURRENCES) reads.reject('scope-too-large'); };
  const mappings = (source: FamilyRecord): Map<string, Mapping> => {
    tick();
    if (source.familyId !== record.familyId) reads.reject('invalid-local-state');
    const found = new Map<string, Mapping>(), repeated = new Set<string>(), vaults = new Map<string, number>();
    for (const entry of source.vaults) { tick(); vaults.set(entry.vaultId, (vaults.get(entry.vaultId) ?? 0) + 1); }
    for (const entry of source.vaults) for (const name in entry.tiers) {
      if (!Object.hasOwn(entry.tiers, name)) continue;
      tick();
      const tier = entry.tiers[name]!;
      if (found.has(tier)) repeated.add(tier);
      found.set(tier, { owner: entry.pubkey, vault: entry.vaultId, tier, name, fp: entry.rootFp });
    }
    for (const [tier, value] of found) if (repeated.has(tier) || vaults.get(value.vault) !== 1) found.delete(tier);
    return found;
  };
  const count = records.length;
  if (count > EPOCH_HISTORY_MAX_OCCURRENCES) reads.reject('scope-too-large');
  const current = mappings(record), history = new Map<string, Mapping>();
  for (let index = 0; index < count; index++) for (const value of mappings(records[index]!).values()) {
    const place = current.get(value.tier);
    if (place && place.owner === value.owner && place.vault === value.vault && tierNameOf(place.name) === tierNameOf(value.name)) {
      history.set(`${value.vault}:${value.fp}:${value.tier}`, value);
    }
  }
  if (records.length !== count) reads.reject('invalid-local-state');
  if (vaultConfigs) {
    const vaults = new Map<string, Mapping[]>();
    for (const place of current.values()) {
      let places = vaults.get(place.vault); if (!places) vaults.set(place.vault, places = []); places.push(place);
    }
    for (const [vault, places] of vaults) {
      reads.check(); const raw = vaultConfigs.get(vault); reads.check();
      // Bound only declarations the canonical tolerant parser visits, before its arrays are allocated.
      if (!isPlainObject(raw) || raw.vault !== vault || !isPlainObject(raw.tiers)) continue;
      tick();
      if (isPlainObject(raw.roots)) for (const fp in raw.roots) if (Object.hasOwn(raw.roots, fp)) tick();
      const tiers = new Set<string>();
      for (const place of places) {
        tick(); tiers.add(place.tier);
        if (!Object.hasOwn(raw.tiers, place.tier)) continue;
        const value: unknown = raw.tiers[place.tier];
        if (!isPlainObject(value) || !Array.isArray(value.epochs)) continue;
        const length = value.epochs.length;
        for (let index = 0; index < length; index++) tick();
        if (value.epochs.length !== length) reads.reject('invalid-local-state');
      }
      const config = parseVaultConfig(raw, vault, tiers, { HEX64, isPlainObject, parseEpochId }); reads.check();
      for (const fp of config?.roots ?? []) for (const place of places) {
        tick(); history.set(`${vault}:${fp}:${place.tier}`, { ...place, fp });
      }
    }
  }
  reads.check(); return { current, history };
}

