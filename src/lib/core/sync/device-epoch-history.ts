import { equalBytes, toHex } from '../bytes';
import type { KeyLookup } from '../events/seal';
import { firstEpoch } from '../keys/ring-metadata';
import { parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import type { OpeningScope } from '../opening';
import type { EpochKeyPrimitives, EpochProtectedReads } from './device-epoch-state';

export { captureEpochHistory, EPOCH_HISTORY_MAX_OCCURRENCES } from '../keys/epoch-history';
import type { EpochHistoryFrontier } from '../keys/epoch-history';
export type { EpochHistoryFrontier } from '../keys/epoch-history';

export const EPOCH_HISTORY_MAX_DERIVED = 8192;

/** Authenticated old names supply private read knowledge, never a current root or write epoch. */
export async function historicalEpochKnowledge(args: {
  frontier: EpochHistoryFrontier;
  reads: EpochProtectedReads; scope: OpeningScope; keyPrimitives: EpochKeyPrimitives; known: KeyLookup;
}): Promise<KeyLookup> {
  const { reads, scope, frontier: { current, history } } = args;
  const roots = new Map<string, Uint8Array | null>(), raw = new Map<string, Uint8Array | null>(), derived = new Map<string, Uint8Array>();
  const byTier = new Map<string, Map<string, Map<string, Uint8Array>>>();
  // Spec 04 §6: roots here or not that share the 8 hex of an epoch id. Keys that differ are a conflict only where one root alone is meant.
  const alike = new Map<string, Set<string>>(), several = (tier: string, fp: string): boolean => (alike.get(`${tier}:${fp.slice(0, 8)}`)?.size ?? 0) > 1;
  scope.defer(() => {
    for (const values of [roots, raw, derived]) { for (const bytes of values.values()) bytes?.fill(0); values.clear(); }
    byTier.clear(); history.clear(); current.clear();
  });
  const keep = (bytes: Uint8Array | null): void => { if (bytes) scope.defer(() => { bytes.fill(0); }); reads.check(); };
  for (const { tier, fp } of history.values()) { const name = `${tier}:${fp.slice(0, 8)}`, fps = alike.get(name); if (fps) fps.add(fp); else alike.set(name, new Set([fp])); }
  for (const value of history.values()) {
    reads.check();
    const rootName = args.keyPrimitives.rootKeyName(value.vault, value.fp);
    if (!roots.has(rootName)) {
      const bytes = await reads.get(rootName); keep(bytes);
      if (bytes && rootFingerprint(toHex(bytes)) !== value.fp) reads.reject('invalid-local-state');
      roots.set(rootName, bytes);
    }
    const root = roots.get(rootName);
    if (root) {
      let prefixes = byTier.get(value.tier); if (!prefixes) byTier.set(value.tier, prefixes = new Map());
      const prefix = value.fp.slice(0, 8);
      let matching = prefixes.get(prefix); if (!matching) prefixes.set(prefix, matching = new Map());
      matching.set(value.fp, root);
    }
    const epoch = firstEpoch(value.fp), name = args.keyPrimitives.epochKeyName(value.tier, epoch);
    if (!raw.has(name)) { const bytes = await reads.get(name); keep(bytes); raw.set(name, bytes); }
  }
  const one = (tier: string, epoch: string): Uint8Array | null => {
    reads.check();
    if (!current.has(tier)) return null;
    const parsed = parseEpochId(epoch); if (!parsed) return null;
    const name = args.keyPrimitives.epochKeyName(tier, epoch), cached = derived.get(name);
    if (cached) return cached.slice();
    let result: Uint8Array | null = raw.get(name)?.slice() ?? null;
    try {
      for (const root of byTier.get(tier)?.get(parsed.fp8)?.values() ?? []) {
        const key = tierKey(toHex(root), epoch, tier);
        try {
          if (result && !equalBytes(result, key) && !several(tier, parsed.fp8)) reads.reject('key-conflict');
          if (!result) result = key.slice();
        } finally { key.fill(0); }
      }
      if (!result) return null;
      if (derived.size >= EPOCH_HISTORY_MAX_DERIVED) reads.reject('scope-too-large');
      derived.set(name, result); result = null;
      return derived.get(name)!.slice();
    } finally { result?.fill(0); }
  };
  const keyFor: KeyLookup = Object.assign(one, {
    all(tier: string, epoch: string) {
      const parsed = parseEpochId(epoch), first = one(tier, epoch), keys = first ? [{ root: 'sent', key: first }] : [];
      if (parsed && current.has(tier)) for (const [fp, root] of byTier.get(tier)?.get(parsed.fp8) ?? []) {
        const key = tierKey(toHex(root), epoch, tier), same = keys.find((x) => equalBytes(x.key, key));
        if (same) { key.fill(0); same.root = fp; } else keys.push({ root: fp, key });
      }
      return { keys, lacks: !parsed || (alike.get(`${tier}:${parsed.fp8}`)?.size ?? 0) > (byTier.get(tier)?.get(parsed.fp8)?.size ?? 0), several: parsed !== null && several(tier, parsed.fp8) };
    },
  });
  for (const value of history.values()) {
    const epoch = firstEpoch(value.fp);
    let historical: Uint8Array | null = null, known: Uint8Array | null = null;
    try {
      historical = keyFor(value.tier, epoch); known = args.known(value.tier, epoch);
      if (historical && known && !equalBytes(historical, known) && !several(value.tier, value.fp)) reads.reject('key-conflict');
    }
    finally { historical?.fill(0); known?.fill(0); }
  }
  reads.check(); return keyFor;
}
