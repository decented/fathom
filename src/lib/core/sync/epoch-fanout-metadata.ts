import { HEX32, HEX64 } from '../bytes';
import { captureBoundedJson, JSON_CAPTURE_MAX_BYTES, JSON_CAPTURE_MAX_NODES, JSON_CAPTURE_MAX_DEPTH } from '../facts/json-capture';
import { isPlainObject } from '../facts/content';
import type { VaultEntry } from '../family/record';
import { currentRootFp, firstEpoch, isAudienceTier, parseVaultConfig, type ParsedConfig } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';

export const EPOCH_FANOUT_CONFIG_MAX_BYTES = JSON_CAPTURE_MAX_BYTES;
export const EPOCH_FANOUT_CONFIG_MAX_NODES = JSON_CAPTURE_MAX_NODES;
export const EPOCH_FANOUT_CONFIG_MAX_DEPTH = JSON_CAPTURE_MAX_DEPTH;
export const EPOCH_FANOUT_METADATA_MAX_ENTRIES = 256;

export class EpochFanoutMetadataError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super(reason); }
}
function fail(reason: 'invalid-local-state' | 'scope-too-large'): never { throw new EpochFanoutMetadataError(reason); }

/** Compatibility name for the shared bounded owned JSON capture. */
export function captureEpochConfig(raw: unknown, check: () => void): unknown { return captureBoundedJson(raw, check, fail); }

function keys(value: Record<string, unknown>, check: () => void): string[] {
  const names: string[] = [];
  for (const name in value) if (Object.hasOwn(value, name)) {
    check(); if (names.length >= EPOCH_FANOUT_METADATA_MAX_ENTRIES) fail('scope-too-large'); names.push(name);
  }
  return names;
}

export interface SourceEpochMetadata {
  config: ParsedConfig | null;
  currentRoot: string;
  /** Explicit finite metadata promises, before indexes, capsules and accepted fact epochs are added. */
  epochs: readonly string[];
  roots: readonly string[];
  /** Devices a rotation of this tier answered (`removed` on its epochs, 04 §6, M4 task 10): never a recipient, whatever this device's ledger says yet. */
  removed: readonly string[];
}

/** Private sender admission; ordinary keyring loading deliberately remains tolerant. */
export function captureSourceEpochMetadata(entry: VaultEntry, raw: unknown, check: () => void, tierName = 'family'): SourceEpochMetadata {
  check();
  const tier = entry.tiers[tierName];
  if (!tier || !HEX32.test(tier) || !HEX32.test(entry.vaultId) || !HEX64.test(entry.rootFp)) fail('invalid-local-state');
  let config: ParsedConfig | null = null;
  const removed = new Set<string>();
  if (raw !== undefined) {
    const owned = captureEpochConfig(raw, check);
    if (!isPlainObject(owned) || owned.vault !== entry.vaultId || !isPlainObject(owned.tiers)) fail('invalid-local-state');
    keys(owned.tiers, check);
    if (Object.hasOwn(owned, 'roots')) {
      if (!isPlainObject(owned.roots)) fail('invalid-local-state');
      const names = keys(owned.roots, check);
      for (const fp of names) {
        const info = owned.roots[fp];
        if (!HEX64.test(fp) || !isPlainObject(info)
          || Object.hasOwn(info, 'current') && typeof info.current !== 'boolean'
          || Object.hasOwn(info, 'n') && (!Number.isSafeInteger(info.n) || (info.n as number) < 1)
          || info.current === true && !Number.isSafeInteger(info.n)) fail('invalid-local-state');
      }
    }
    if (Object.hasOwn(owned.tiers, tier)) {
      const value = owned.tiers[tier];
      // An audience's entry must name itself (U10): only its registration writes one, with the record's label.
      if (!isPlainObject(value) || (Object.hasOwn(value, 'name') ? value.name !== tierName : isAudienceTier(tierName))) fail('invalid-local-state');
      if (Object.hasOwn(value, 'epochs')) {
        if (!Array.isArray(value.epochs)) fail('invalid-local-state');
        if (value.epochs.length > EPOCH_FANOUT_METADATA_MAX_ENTRIES) fail('scope-too-large');
        for (let index = 0; index < value.epochs.length; index++) {
          const epoch: unknown = value.epochs[index];
          if (!isPlainObject(epoch) || typeof epoch.id !== 'string' || typeof epoch.root_fp !== 'string' || !HEX64.test(epoch.root_fp)
            || parseEpochId(epoch.id)?.fp8 !== epoch.root_fp.slice(0, 8)) fail('invalid-local-state');
          if (Object.hasOwn(epoch, 'removed')) {
            const listed = epoch.removed;
            if (!Array.isArray(listed) || listed.length > EPOCH_FANOUT_METADATA_MAX_ENTRIES || !listed.every((device: unknown) => typeof device === 'string' && HEX64.test(device))) fail('invalid-local-state');
            for (const device of listed as string[]) { if (!removed.has(device) && removed.size >= EPOCH_FANOUT_METADATA_MAX_ENTRIES) fail('scope-too-large'); removed.add(device); }
          }
        }
      }
    }
    config = parseVaultConfig(owned, entry.vaultId, new Set([tier]), { HEX64, isPlainObject, parseEpochId });
    if (!config) fail('invalid-local-state');
  }
  const currentRoot = currentRootFp(entry, config), roots = new Set([entry.rootFp, currentRoot, ...(config?.roots ?? [])]), epochs = new Set<string>();
  const addEpoch = (epoch: string): void => {
    if (!epochs.has(epoch) && epochs.size >= EPOCH_FANOUT_METADATA_MAX_ENTRIES) fail('scope-too-large'); epochs.add(epoch);
  };
  for (const root of roots) addEpoch(firstEpoch(root));
  for (const value of config?.epochs.get(tier) ?? []) addEpoch(value.id);
  check();
  return { config, currentRoot, roots: [...roots].sort(), removed: [...removed].sort(), epochs: [...epochs].sort((a, b) => parseEpochId(a)!.n - parseEpochId(b)!.n || (a < b ? -1 : a > b ? 1 : 0)) };
}
