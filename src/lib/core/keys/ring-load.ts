import type { TierName } from '../facts/authority';
import type { VaultEntry } from '../family/record';
import { currentRootFp, currentWriteEpoch, firstEpoch, highestEpochNumber, parseVaultConfig, tierNameOf, type ParsedConfig } from './ring-metadata';
import type { KeyLookup, KeysAlike } from '../events/seal';
import type { KeyStore } from '../ports';
import type { Ledger } from '../model/ledger';
import { broughtBy, type EpochBringers, epochBringersName, NO_BRINGERS, readBringers } from './epoch-bringers';
import { EPOCH_MESSAGE_MAX_EPOCHS, EpochSetError, epochSetName, parseEpochSet } from './epoch-set';
import { type OwnKeys, ownKeysName, readOwnKeys } from './epoch-own';
import { tierStanding } from './epoch-standing';
import { rootsApart, rootsOnlyRead } from './roots-read';
import type { OpeningScope } from '../opening';
import type { KeyRing, KeyRingLoadArgs } from './keyring';

type ReadKeys = Pick<KeyStore, 'get'>;
/** The most further roots sharing one epoch id's 8 hex that are tried to open a fact (spec 04 §6 "Roots that are alike"). */
const ALIKE_MAX = 256;
export type RingPrimitives = Pick<typeof import('../bytes'), 'equalBytes' | 'fromHex' | 'HEX32' | 'HEX64' | 'toHex'>
  & Pick<typeof import('./vault'), 'parseEpochId' | 'tierKey'>
  & Pick<typeof import('../facts/content'), 'isPlainObject'>
  & { sha256: typeof import('@noble/hashes/sha2.js')['sha256'] }
  & {
  rootKeyName(vaultId: string, fp: string): string;
  /** The held-root index name; absent for loaders that must see only roots the record or config names (device-setup proofs). */
  rootsIndexName?(vaultId: string): string;
  epochKeyName(tierId: string, epoch: string): string;
  epochIndexName(tierId: string): string;
}

// spec 04 §5 delivered-epoch index: read defensively; anything but a JSON list of well-formed epoch ids is no index.
async function readEpochIndex(keyStore: ReadKeys, tierId: string, scope: OpeningScope, indexName: string, parseEpochId: RingPrimitives['parseEpochId']): Promise<string[]> {
  let raw: Uint8Array | null = null;
  try {
    raw = await keyStore.get(indexName);
    if (!raw) return [];
    const list: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (!Array.isArray(list)) return [];
    return [...new Set(list.filter((x): x is string => typeof x === 'string' && parseEpochId(x) !== null))];
  } catch {
    scope?.check();
    return [];
  } finally {
    raw?.fill(0);
  }
}

// The vault's held-root index (keyring.ts `storeRoot`), read defensively: anything but a JSON list of 64-hex fingerprints is no index here (strict readers stay in root-store).
async function readRootsIndexTolerant(keyStore: ReadKeys, name: string, HEX64: RegExp, scope: OpeningScope): Promise<string[]> {
  let raw: Uint8Array | null = null;
  try {
    raw = await keyStore.get(name);
    if (!raw) return [];
    const list: unknown = JSON.parse(new TextDecoder().decode(raw));
    return Array.isArray(list) ? [...new Set(list.filter((x): x is string => typeof x === 'string' && HEX64.test(x)))] : [];
  } catch {
    scope.check();
    return [];
  } finally {
    raw?.fill(0);
  }
}

/** A stored 32-byte key; the array is the ring's to keep and to zero (`KeyStore.get` returns a fresh array). */
async function getKey32(keyStore: ReadKeys, name: string, scope?: OpeningScope): Promise<Uint8Array | null> {
  try {
    const v = await keyStore.get(name);
    if (v?.length === 32) return v;
    v?.fill(0);
    return null;
  } catch {
    scope?.check();
    return null;
  }
}

/**
 * Build a key ring from the device's `KeyStore`, the current family record and the folded `vault.config` facts
 * (map vault id -> config; may be empty in M1c, then the first epoch is `epochId(1, root)`).
 * `KeyStore` cannot list names, so the ring preloads only what the record and configs name: roots by fingerprint
 * (record, then config roots) and epoch keys by (tier, epoch) (config epochs, the first epoch, then the
 * `epochs:<tierId>` index that `storeEpochKey` keeps for devices that cannot read `vault.config`).
 * A tier id that appears twice in the record (two vaults, or two names) is ambiguous and unusable (spec 01 §3).
 */
export async function loadRing(args: KeyRingLoadArgs, scope: OpeningScope, primitives: RingPrimitives): Promise<KeyRing> {
  const { record } = args;
  const { rootKeyName, rootsIndexName, epochKeyName, epochIndexName, sha256, equalBytes, fromHex, HEX32, HEX64, toHex, parseEpochId, tierKey } = primitives;
  const keyStore: ReadKeys = {
    get: name => scope.acquire(() => { const get = args.keyStore.get; scope.check(); return get.call(args.keyStore, name); }, bytes => { bytes?.fill(0); }),
  };
  const tiers = new Map<string, { vaultId: string; vaultOwner: string; tierName: TierName; entry: VaultEntry }>();
  const roots = new Map<string, Map<string, Uint8Array>>(); // vault id -> full fp -> root bytes
  const epochKeys = new Map<string, Uint8Array>(); // `${tierId}:${epochId}`
  const epochIndex = new Map<string, string[]>(); // tier id -> indexed epoch ids
  const configs = new Map<string, ParsedConfig>();
  const ownKept = new Map<string, OwnKeys>(); // tier id -> keys kept for this device's own facts
  const lone = new Map<string, Map<string, Uint8Array>>(); // vault id -> kept roots that nothing names any more and that read nobody else's facts
  const brought = new Map<string, EpochBringers>(); // tier id -> who brought its keys, for a tier whose current root isn't held
  const named = new Map<string, ReadonlySet<string>>(); // vault id -> full fps the record or the vault's config names; any other held root came only from the held-root index
  const chained = new Map<string, ReadonlySet<string>>(); // vault id -> full fps that a version of the record names
  const readOnly = new Set<string>(); // vault ids whose current root is here only to be read with
  const reported = new Set<string>();
  // spec 04 §5 C2: an unnamed root that shares an epoch's prefix is skipped for that epoch, and the skip is reported (the hook is the caller's log; a failing hook changes nothing).
  const skip = (vaultId: string, tierId: string, epoch: string, rootFp: string): void => {
    const id = `${tierId}:${epoch}:${rootFp}`;
    if (reported.has(id)) return;
    reported.add(id);
    try { args.onRootSkipped?.({ vaultId, tierId, epoch, rootFp }); } catch { /* a log hook cannot change which key is used */ }
  };
  // Every root a vault names that shares an epoch id's prefix, by full fingerprint, here or not.
  const namedFor = (vaultId: string, fp8: string): string[] => [...(named.get(vaultId) ?? [])].filter((fp) => fp.startsWith(fp8));

  // spec 01 §3: a tier id must name one tier. Seen twice, it is dropped everywhere (tierIndex, keyFor, writeTier).
  const seenTierIds = new Set<string>();
  const duplicateTierIds = new Set<string>();
  for (const entry of record.vaults) {
    for (const tierId of Object.values(entry.tiers)) (seenTierIds.has(tierId) ? duplicateTierIds : seenTierIds).add(tierId);
  }

  for (const entry of record.vaults) {
    const tierIds = new Set<string>();
    for (const [name, tierId] of Object.entries(entry.tiers)) {
      if (duplicateTierIds.has(tierId)) continue;
      tiers.set(tierId, { vaultId: entry.vaultId, vaultOwner: entry.pubkey, tierName: tierNameOf(name), entry });
      tierIds.add(tierId);
    }
    const cfg = parseVaultConfig(args.vaultConfigs.get(entry.vaultId), entry.vaultId, tierIds, primitives);
    if (cfg) configs.set(entry.vaultId, cfg);

    const held = new Map<string, Uint8Array>();
    // spec 04 §6: once a vault is re-rooted (`root_n` above 1) the record names the new root, while the device's binding, the config that maps the old epochs
    // to the old root and everything before are sealed under old epochs. So for such a vault the roots this device keeps (its `roots:<vaultId>` index) are tried
    // too, each only if its bytes hash to its name. They read; only the record's or a successor note's root is written under.
    const keptRoots = (): Promise<string[]> => (rootsIndexName === undefined ? Promise.resolve([]) : readRootsIndexTolerant(keyStore, rootsIndexName(entry.vaultId), HEX64, scope).then(async (listed) => [...new Set([...listed, ...await rootsApart(keyStore, entry.vaultId)])])), indexed = entry.rootN <= 1 ? null : await keptRoots();
    const lost = args.lostRoots?.get(entry.vaultId) ?? [];
    for (const fp of new Set([entry.rootFp, ...(cfg?.roots ?? []), ...lost, ...(indexed ?? [])])) {
      const bytes = await getKey32(keyStore, rootKeyName(entry.vaultId, fp), scope);
      // Trust the name only if the bytes really hash to it.
      if (bytes && equalBytes(sha256(bytes), fromHex(fp, 32))) held.set(fp, bytes);
      else bytes?.fill(0);
    }
    roots.set(entry.vaultId, held);
    // Named: the head record's root, the config's roots, and any root an accepted record version names by full fingerprint for this vault (an earlier root, once re-rooted).
    const chainRoots = args.records.flatMap((r) => r.vaults.filter((v) => v.vaultId === entry.vaultId && v.pubkey === entry.pubkey).map((v) => v.rootFp));
    chained.set(entry.vaultId, new Set([entry.rootFp, ...chainRoots]));
    named.set(entry.vaultId, new Set([entry.rootFp, ...(cfg?.roots ?? []), ...lost, ...chainRoots]));
    // spec 04 §5 (what this device wrote itself): a root only a removed device's config named is still in this device's index, and what this device wrote under it opens with nothing else.
    const apart = new Map<string, Uint8Array>();
    for (const fp of indexed ?? await keptRoots()) if (!held.has(fp)) {
      const bytes = await getKey32(keyStore, rootKeyName(entry.vaultId, fp), scope);
      if (bytes && equalBytes(sha256(bytes), fromHex(fp, 32))) apart.set(fp, bytes); else bytes?.fill(0);
    }
    if (apart.size > 0) lone.set(entry.vaultId, apart);

    const curFp = currentRootFp(entry, cfg);
    // spec 04 §6: a root that a removed device had sent opens what lies under it, and nothing new goes there. What the record itself names is every device's.
    if (curFp !== entry.rootFp && held.has(curFp) && (await rootsOnlyRead(keyStore, entry.vaultId)).has(curFp)) readOnly.add(entry.vaultId);
    for (const tierId of tierIds) {
      const indexed = await readEpochIndex(keyStore, tierId, scope, epochIndexName(tierId), parseEpochId);
      epochIndex.set(tierId, indexed);
      const names = new Set([firstEpoch(entry.rootFp), firstEpoch(curFp), ...(cfg?.epochs.get(tierId) ?? []).map((e) => e.id), ...indexed]);
      for (const ep of names) {
        const key = await getKey32(keyStore, epochKeyName(tierId, ep), scope);
        if (key) epochKeys.set(`${tierId}:${ep}`, key);
      }
      const raw = await keyStore.get(epochSetName(tierId));
      // spec 04 §6: without the current root, what is written goes under a key by who stands behind it.
      if (!held.has(curFp) && (raw !== null || [...names].some((ep) => epochKeys.has(`${tierId}:${ep}`)))) {
        const by = await keyStore.get(epochBringersName(tierId)); brought.set(tierId, readBringers(by)); by?.fill(0);
      }
      // Also where the root came after the keys did: what gave way before then still opens with nothing else.
      if (!held.has(curFp) || raw !== null) { const own = await keyStore.get(ownKeysName(tierId)); if (own !== null) ownKept.set(tierId, readOwnKeys(own)); own?.fill(0); }
      if (raw === null) continue;
      try {
        const set = parseEpochSet(raw, { familyId: record.familyId, recipientPerson: args.recipientPerson,
          vaultOwner: entry.pubkey, vaultId: entry.vaultId, tierId, tierClass: tiers.get(tierId)!.tierName }, primitives);
        for (const [epoch, hex] of Object.entries(set.epochs)) {
          const key = fromHex(hex, 32);
          scope.defer(() => { key.fill(0); });
          // A corresponding raw key may exist without an index after an older two-put failure.
          const legacy = await keyStore.get(epochKeyName(tierId, epoch));
          try { if (legacy !== null && (legacy.length !== 32 || !equalBytes(legacy, key))) throw new EpochSetError('conflict'); }
          finally { legacy?.fill(0); }
          const parsed = parseEpochId(epoch)!;
          // Every held root sharing the prefix is compared, not the first. The one root with that prefix that the vault names must agree (else conflict). Where it names several, the key can be any one's (04 §6);
          // a root nothing names is skipped for this epoch. Neither is a reason to refuse the whole ring.
          const owners = namedFor(entry.vaultId, parsed.fp8);
          for (const [fp, root] of held) if (fp.startsWith(parsed.fp8)) {
            const derived = tierKey(toHex(root), epoch, tierId);
            try {
              if (!equalBytes(derived, key)) {
                if (owners.length === 1 && owners[0] === fp) throw new EpochSetError('conflict');
                skip(entry.vaultId, tierId, epoch, fp);
              }
            } finally { derived.fill(0); }
          }
          const cacheKey = `${tierId}:${epoch}`;
          const previous = epochKeys.get(cacheKey);
          if (previous && !equalBytes(previous, key)) throw new EpochSetError('conflict');
          previous?.fill(0); epochKeys.set(cacheKey, key);
          if (!indexed.includes(epoch)) indexed.push(epoch);
        }
      } finally { raw.fill(0); }
    }
  }

  const derived = new Map<string, Uint8Array>();
  let closed = false;
  // The cached key is never handed out: callers get copies.
  const deriveCached = (tierId: string, epoch: string, fp: string, root: Uint8Array): Uint8Array => {
    const cacheKey = `${fp}:${tierId}:${epoch}`; // by the root's full fingerprint: an epoch id can stand for several
    const cached = derived.get(cacheKey);
    if (cached) return cached;
    // `deriveContentKey` takes the root as hex, so this string lives until it is collected; JS strings cannot be zeroed.
    const key = tierKey(toHex(root), epoch, tierId);
    derived.set(cacheKey, key);
    return key;
  };
  // spec 04 §6 "Which root serves an epoch". The one key for an epoch is a named root's that is here, by full fingerprint (the current one, else the lowest: never by which was named first), else a delivered
  // epoch key, else that of a root nothing names, for reading only, where neither a name nor another such root shares the prefix; one left out for that is reported. A name whose root isn't here counts for nothing else.
  const lookup = (tierId: string, epoch: string): { fp: string | null; key: Uint8Array } | null => {
    if (closed) return null;
    try {
      const t = tiers.get(tierId);
      const parsed = parseEpochId(epoch);
      if (!t || !parsed) return null;
      const held = roots.get(t.vaultId) ?? new Map<string, Uint8Array>(), owners = namedFor(t.vaultId, parsed.fp8), curFp = currentRootFp(t.entry, configs.get(t.vaultId));
      const fp = owners.filter((x) => held.has(x)).sort((a, b) => Number(b === curFp) - Number(a === curFp) || (a < b ? -1 : 1))[0];
      if (fp !== undefined) return { fp, key: deriveCached(tierId, epoch, fp, held.get(fp)!) };
      const delivered = epochKeys.get(`${tierId}:${epoch}`);
      if (delivered) return { fp: null, key: delivered };
      const unnamed = [...held].filter(([x]) => x.startsWith(parsed.fp8));
      if (owners.length === 0 && unnamed.length === 1) return { fp: unnamed[0]![0], key: deriveCached(tierId, epoch, ...unnamed[0]!) };
      for (const [x] of unnamed) skip(t.vaultId, tierId, epoch, x);
      return null;
    } catch {
      return null;
    }
  };
  // Every key an epoch id can stand for, to open with: the one above, then the roots the record names, then other named ones, so that no number of others pushes one out. Worked out once: nothing here changes until the ring is closed.
  const alike = new Map<string, KeysAlike>();
  const all = (tierId: string, epoch: string): KeysAlike => {
    const t = tiers.get(tierId), parsed = parseEpochId(epoch), name = `${tierId}:${epoch}`;
    if (closed || !t || !parsed) return { keys: [], lacks: false, several: false };
    let known = alike.get(name);
    if (!known) {
      const held = roots.get(t.vaultId) ?? new Map<string, Uint8Array>(), owners = new Set(namedFor(t.vaultId, parsed.fp8)), one = lookup(tierId, epoch), delivered = epochKeys.get(name), rank = (fp: string): number => Number(owners.has(fp)) + Number(chained.get(t.vaultId)?.has(fp));
      const keys = one ? [{ root: one.fp ?? 'sent', key: one.key }] : [];
      for (const fp of [...held.keys()].filter((x) => x.startsWith(parsed.fp8) && x !== one?.fp).sort((a, b) => rank(b) - rank(a) || (a < b ? -1 : 1)).slice(0, ALIKE_MAX)) {
        const key = deriveCached(tierId, epoch, fp, held.get(fp)!), same = keys.findIndex((x) => equalBytes(x.key, key));
        if (same < 0) keys.push({ root: fp, key }); else keys[same] = { root: fp, key };
      }
      // A key that was sent can be that of one of the roots that aren't here, as for every reader who gets keys alone. Else it is one of those here, or no root's with a name, and counts for nothing beside them.
      const missing = [...owners].filter((fp) => !held.has(fp)).length, sent = delivered !== undefined && missing > 0 && !keys.some((x) => x.root !== 'sent' && equalBytes(x.key, delivered));
      if (sent && !keys.some((x) => x.root === 'sent')) keys.push({ root: 'sent', key: delivered });
      alike.set(name, known = { keys, lacks: missing > Number(sent), several: owners.size > 1 });
    }
    return { keys: known.keys.map(({ root, key }) => ({ root, key: key.slice() })), lacks: known.lacks, several: known.several };
  };
  const keyFor: KeyLookup = Object.assign((tierId: string, epoch: string) => lookup(tierId, epoch)?.key.slice() ?? null, { all });

  /**
   * spec 04 §6: the epoch of the current root to write under where the root isn't held: the highest whose key is firm, else the highest that came with the set-up, else none. While nobody is known to
   * have brought any of the tier's keys (an earlier version stored them) the highest there is. Only numbers that count are looked at (04 §1).
   */
  const deliveredWriteEpoch = (tierId: string, curFp: string, ledger: Ledger | undefined): string | null => {
    const t = tiers.get(tierId)!, known = brought.get(tierId) ?? NO_BRINGERS, prefix = `${tierId}:`, own = curFp.slice(0, 8);
    let held = 0;
    const keys = [...epochKeys].flatMap(([name, bytes]) => {
      if (!name.startsWith(prefix)) return [];
      held++; const epoch = name.slice(prefix.length), parsed = parseEpochId(epoch);
      return parsed?.fp8 === own ? [{ epoch, n: parsed.n, bytes }] : [];
    }).sort((a, b) => b.n - a.n), top = highestEpochNumber(keys.map(({ n }) => n));
    const standing = ledger && tierStanding(ledger, { owner: t.vaultOwner, tierName: t.tierName, tierId }, known);
    const highest = (from: typeof keys) => (Object.keys(known.from).length === 0 ? from[0]
      : from.find(({ epoch, bytes }) => standing?.firm(epoch, toHex(bytes))) ?? from.find(({ epoch, bytes }) => broughtBy(known, epoch, toHex(bytes))?.setUp));
    const best = highest(keys.filter(({ n }) => n <= top));
    // A whole message's worth of keys or more: some that lead up to a higher one can be on their way or left out (04 §5), so nobody can tell here that it doesn't count, and nothing goes under the one before.
    if (held >= EPOCH_MESSAGE_MAX_EPOCHS && highest(keys) !== best) return null;
    // A config read here that lists a later one that counts is right about it: nothing goes under the one before.
    const listed = parseEpochId(currentWriteEpoch(tierId, curFp, configs.get(t.vaultId), [], parseEpochId))!.n;
    return best && listed <= best.n ? best.epoch : null;
  };

  const ring: KeyRing = {
    keyFor,
    tierIndex(tierId) {
      const t = tiers.get(tierId);
      return t ? { vaultOwner: t.vaultOwner, tierName: t.tierName } : null;
    },
    hasAnyReadableEpoch(tierId) {
      const tier = tiers.get(tierId);
      return !closed && tier !== undefined && ((roots.get(tier.vaultId)?.size ?? 0) > 0 || [...epochKeys.keys()].some((name) => name.startsWith(tierId + ':')));
    },
    hasDeliveredEpoch(tierId, epochId) {
      return !closed && tiers.has(tierId) && epochKeys.has(`${tierId}:${epochId}`);
    },
    ownKeys(tierId, epochId) {
      return closed ? [] : (ownKept.get(tierId) ?? []).filter(([epoch]) => epoch === epochId).map(([, key]) => fromHex(key, 32)).reverse();
    },
    ownRootKeys(tierId, epochId) {
      const t = tiers.get(tierId), parsed = parseEpochId(epochId); if (closed || !t || !parsed) return [];
      return [...lone.get(t.vaultId) ?? []].filter(([fp]) => fp.startsWith(parsed.fp8)).map(([fp, root]) => deriveCached(tierId, epochId, fp, root).slice());
    },
    hasAnyDeliveredEpoch(tierId) {
      if (closed || !tiers.has(tierId)) return false;
      for (const name of epochKeys.keys()) if (name.startsWith(tierId + ':')) return true;
      return false;
    },
    writeTier(vaultOwner, tierName, requestedTierId, ledger) {
      if (requestedTierId !== undefined && !HEX32.test(requestedTierId)) return null;
      const selected = requestedTierId === undefined ? undefined : tiers.get(requestedTierId);
      if (requestedTierId !== undefined && (!selected || selected.vaultOwner !== vaultOwner || selected.tierName !== tierName)) return null;
      const entry = selected?.entry ?? record.vaults.find((v) => v.pubkey === vaultOwner && Object.hasOwn(v.tiers, tierName));
      if (!entry) return null;
      const tierId = requestedTierId ?? entry.tiers[tierName]!;
      if (!tiers.has(tierId)) return null; // duplicate tier id
      const curFp = currentRootFp(entry, configs.get(entry.vaultId));
      if (!HEX64.test(curFp) || readOnly.has(entry.vaultId)) return null;
      // spec 04 §6, 06 §6: only the current root, found by its full fingerprint, or a delivered epoch key. Never a held root that merely shares the epoch id's prefix.
      const root = roots.get(entry.vaultId)?.get(curFp);
      const epoch = root ? currentWriteEpoch(tierId, curFp, configs.get(entry.vaultId), epochIndex.get(tierId) ?? [], parseEpochId) : deliveredWriteEpoch(tierId, curFp, ledger);
      if (epoch === null) return null;
      let key: Uint8Array | null = null;
      try {
        key = (root ? deriveCached(tierId, epoch, curFp, root) : epochKeys.get(`${tierId}:${epoch}`))?.slice() ?? null;
      } catch { key = null; }
      if (key && closed) { key.fill(0); key = null; } // a close during the derivation: the copy is not handed out, and not left behind
      return key ? { tierId, epochId: epoch, key } : null;
    },
    hasRoot(vaultId) {
      return (roots.get(vaultId)?.size ?? 0) > 0;
    },
    close() {
      closed = true;
      for (const m of [...roots.values(), ...lone.values()]) for (const b of m.values()) b.fill(0);
      for (const b of epochKeys.values()) b.fill(0);
      for (const b of derived.values()) b.fill(0);
      roots.clear();
      lone.clear();
      epochKeys.clear();
      ownKept.clear();
      derived.clear();
      alike.clear();
    },
    hasCurrentRoot(vaultId) {
      const entry = record.vaults.find((v) => v.vaultId === vaultId);
      return entry !== undefined && !readOnly.has(vaultId) && (roots.get(vaultId)?.has(currentRootFp(entry, configs.get(vaultId))) ?? false);
    },
  };
  scope.check();
  return ring;
}
