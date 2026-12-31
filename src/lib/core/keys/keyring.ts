import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromHex, HEX32, HEX64, toHex } from '../bytes';
import { isPlainObject } from '../facts/content';
import type { TierName } from '../facts/authority';
import type { FamilyRecord, VaultEntry } from '../family/record';
import type { KeyLookup } from '../events/seal';
import type { Ledger } from '../model/ledger';
import type { KeyStore, Rng } from '../ports';
import { newId, newRootApart, parseEpochId, rootFingerprint, tierKey } from './vault';
import { OpeningScope } from '../opening';

/** KeyStore name of a vault root (spec 04 §4, §9: root holders keep roots in `KeyStore`). Value: the 32 root bytes. */
export const rootKeyName = (vaultId: string, rootFp: string): string => `root:${vaultId}:${rootFp}`;
/** KeyStore name of a delivered epoch key (spec 04 §4 epoch keys). Value: the 32 key bytes. */
export const epochKeyName = (tierId: string, epoch: string): string => `epoch:${tierId}:${epoch}`;
/** KeyStore name of the delivered-epoch index of a tier (spec 04 §5): a JSON list of epoch ids, UTF-8. Children's devices cannot read `vault.config`, so this is how they know which epoch keys to preload. */
export const epochIndexName = (tierId: string): string => `epochs:${tierId}`;

/**
 * KeyStore name of a vault's root index (plan decision 3, spec 04 §4): a JSON list of the root fingerprints this device
 * holds for the vault, UTF-8. `KeyStore` cannot list names, so this is how a caller (key removal after a re-key, spec 15 §4)
 * finds every root `root:<vaultId>:<fp>` it must delete.
 */
export const rootsIndexName = (vaultId: string): string => `roots:${vaultId}`;

export interface KeyRing {
  /** Spec 04 §2 step 1, §5 C2: for an epoch, a held root the record or config names by full fingerprint, else a delivered epoch key, else an unnamed held root (reading only).
   * An epoch's 8-hex prefix never picks between roots: an unnamed root sharing a named root's prefix, or sharing it with another unnamed root, is skipped for that epoch (and reported). Of several named
   * ones that are held it is the current one, else the lowest; `all` gives every key the id can stand for, and opening tries each (spec 04 §6 "Roots that are alike"). A name whose root isn't held counts for nothing.
   * Null if none applies, or if the tier id is ambiguous in the record. Returns a copy. */
  keyFor: KeyLookup;
  /** Which vault owner and tier a tier id belongs to, from the current family record (spec 01 §3). */
  tierIndex(tierId: string): { vaultOwner: string; tierName: TierName } | null;
  /** Actual held validated maps only; exposes no key bytes or epoch identities. */
  hasAnyReadableEpoch(tierId: string): boolean;
  /** Explicit delivered keys only: guardian roots must not impersonate child audience delivery. */
  hasDeliveredEpoch(tierId: string, epochId: string): boolean;
  hasAnyDeliveredEpoch(tierId: string): boolean;
  /** Copies of the keys kept for this device's own facts under an epoch (04 §5), newest first. For nothing else. */
  ownKeys(tierId: string, epochId: string): Uint8Array[];
  /** Copies of the keys of kept roots nothing names any more, for the words of this device's own (04 §5). For nothing else. */
  ownRootKeys(tierId: string, epochId: string): Uint8Array[];
  /** The tier id, current write epoch and key for new facts (spec 04 §1, 06 §6); null unless the epoch belongs to the vault's CURRENT root and the device holds the key: derived from that root by its full fingerprint, else a delivered epoch key.
   * A held root that only shares the epoch id's prefix is never used. Returns a copy.
   * An explicit tierId must unambiguously belong to this owner and class; otherwise null, with no name fallback.
   * Omit tierId for the existing literal name selection.
   * Where the current root isn't held, `ledger` (what this device has accepted) decides which delivered key stands (04 §5 firm and soft keys, §6); without it only one from the set-up does, or any
   * while nobody is known to have brought one. */
  writeTier(vaultOwner: string, tierName: TierName, tierId?: string, ledger?: Ledger): { tierId: string; epochId: string; key: Uint8Array } | null;
  /** True if the device holds any root (current or old) for this vault. */
  hasRoot(vaultId: string): boolean;
  /** True if the device holds the vault's CURRENT root (the record's `root_fp`, or a successor note's; spec 06 §6), and not only to read with (04 §6). */
  hasCurrentRoot(vaultId: string): boolean;
  /**
   * Zeroes every key the ring holds (roots, delivered epoch keys, derived epoch keys) and drops the references (spec 15 §3
   * "switching clears memory", §4 locking drops keys from memory). Afterwards `keyFor` and `writeTier` give null and no
   * root is held. Idempotent. Copies handed out earlier belong to their callers.
   */
  close(): void;
}

/**
 * Store a delivered epoch key and record its epoch id in the tier's `epochs:<tierId>` index (spec 04 §5), so a
 * device that cannot read `vault.config` still preloads it in `loadKeyRing`. Call only for a delivery that passed
 * the acceptance checks (spec 06 §6). Throws on a malformed tier id, epoch id or key.
 * Strict index preflight precedes writes; a provider error or malformed index never becomes an empty history.
 * Key and index writes are separate: retry after a partial write to finish indexing. Serialize calls for the same tier.
 */
export async function storeEpochKey(keyStore: KeyStore, tierId: string, epochId: string, key: Uint8Array): Promise<void> {
  // Own before the lazy boundary: a caller may change its array while this module/read is pending.
  const owned = key instanceof Uint8Array && key.length === 32 ? new Uint8Array(key) : null;
  return import('./epoch-install')
    .then(({ installEpoch }) => installEpoch(keyStore, tierId, epochId, owned, parseEpochId, epochKeyName, epochIndexName))
    .finally(() => { owned?.fill(0); });
}

/** The stored `roots:<vaultId>` value is not a JSON list of 64-hex fingerprints; it is left as it is (plan decision 3). */
export class RootsIndexMalformed extends Error {
  constructor(vaultId: string) {
    super(`the roots index of vault ${vaultId} is malformed`);
    this.name = 'RootsIndexMalformed';
  }
}

// Actual internal primitives shared by cold initializers; no caller can replace this authority.
const keyPrimitives = { HEX32, HEX64, equalBytes, fromHex, toHex, rootFingerprint, newRootApart, RootsIndexMalformed, rootKeyName, rootsIndexName, sha256, newId, ensureRoot, epochKeyName, epochIndexName, isPlainObject, parseEpochId, tierKey };

/**
 * The fingerprints in a vault's `roots:<vaultId>` index (plan decision 3). Absent is an empty list. A `get` that fails
 * propagates, and a stored value that is not a JSON list of 64-hex strings throws `RootsIndexMalformed`: neither reads as
 * "none", because `storeRoot` would then write over fingerprints it could not see.
 */
export function readRootsIndex(keyStore: KeyStore, vaultId: string): Promise<string[]> {
  return import('./root-store').then(module => module.readRootsIndexOwned(keyStore, vaultId, keyPrimitives));
}

/**
 * Store a vault root under `root:<vaultId>:<fp>` and list its fingerprint in the vault's `roots:<vaultId>` index (plan
 * decision 3). Every place core stores a root goes through here. `KeyStore` has no transactions, so the two writes are not
 * atomic; the INDEX goes first, so a crash between them leaves an entry for a root that is not held (a harmless extra
 * delete) and never a held root nobody can find to remove. Callers use the index as the names to try, not as proof of holding.
 * A failed or malformed index read throws before anything is written, so an existing index is never overwritten.
 * Callers must not run it concurrently for the same vault: the index is read, then written back, so two overlapping calls
 * can lose one entry. Await each call before the next.
 */
export function storeRoot(keyStore: KeyStore, vaultId: string, root: string): Promise<void> {
  return import('./root-store').then(module => module.storeRootOwned(keyStore, vaultId, root, keyPrimitives));
}

export interface KeyRingLoadArgs {
  keyStore: KeyStore;
  record: FamilyRecord;
  vaultConfigs: ReadonlyMap<string, unknown>;
  /** By vault id, the roots that only a later configuration left out (spec 04 §6): they read as the named ones do, and nothing is written under them. */
  lostRoots?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Mandatory when a protected accepted epoch capsule exists. */
  recipientPerson?: string;
  signal?: AbortSignal;
  /** Required, so a caller cannot fall back to the head record alone. The accepted record chain, oldest first. A root that any of its versions names by full `root_fp` for a vault counts as named (spec 04 §5 C2), as the head record's and the config's do. */
  records: readonly FamilyRecord[];
  /** Called when a held root that neither the record nor the vault's config names is skipped for an epoch because its prefix collides (spec 04 §5 C2). The skip is the caller's to log. */
  onRootSkipped?: (skipped: { vaultId: string; tierId: string; epoch: string; rootFp: string }) => void;
}

/** Build an owned ring; loading/parsing/derivation is cold initialization work. */
export async function loadKeyRing(input: KeyRingLoadArgs): Promise<KeyRing> {
  const args = { ...input }, scope = new OpeningScope(args.signal);
  try {
    const { loadRing } = await scope.wait(() => import('./ring-load'));
    const ring = await scope.acquire(() => loadRing(args, scope, keyPrimitives), value => value.close());
    scope.finish(); return ring;
  } catch (error) { scope.cancel(); throw error; }
}

/** Actual internal loader and protected names shared with private acceptance work. */
export const acceptedKeyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName } as const;

/**
 * The root this device holds for a vault, or a new one (spec 04 §3: a vault has one root, made once; spec 04 §4: roots live
 * in `KeyStore` under `root:<vaultId>:<fp>`, listed in `roots:<vaultId>`). A name in the index counts as held only when the key
 * under it exists, is 32 bytes and hashes to the name (the index is written first, see `storeRoot`, so a crash can leave a name
 * with no key). The first such name wins. If none, it makes a root, stores it with `storeRoot` (index, then key) and returns it.
 * Safe to call again after a crash at any point: before the index write nothing is held, so it makes one; between the two writes
 * the name has no key, so it makes one and lists it beside the empty name; after the key write the root is found. Either way
 * the device ends up holding exactly one root for the vault. A `KeyStore` read that fails, or a malformed index, throws
 * and nothing is made: an unreadable store is never "none". Do not run it concurrently for the same vault.
 */
export function ensureRoot(keyStore: KeyStore, vaultId: string, rng: Rng): Promise<{ root: string; rootFp: string; created: boolean }> {
  return import('./root-store').then(module => module.ensureRootOwned(keyStore, vaultId, rng, keyPrimitives));
}

/**
 * Create a vault: a root stored in `KeyStore` under `root:<vaultId>:<fp>` (and listed in `roots:<vaultId>`, see `ensureRoot`/`storeRoot`),
 * and the record entry for it (spec 01 §3: `rootN` 1, one random tier id per name).
 * Resumable (spec 04 §3, 01 §4): a caller that must survive a crash picks `vaultId` and `tierIds` (a tier id per name, no more, no
 * fewer) first and saves them before the call; calling again with the same ids returns the same entry and the same root, however
 * far the first call got. Both or neither: without them the ids are random, and each call is a new vault.
 * CALLER MUST HAVE A DEFINITE "NONE" (spec 04 §3): this function never checks. Call it only from the explicit
 * first-run step, after every relay answered and no root lock for this person's vault could be opened, or in
 * mode 1 after the person confirmed they have not used Fathom before. An unreachable relay or an unopenable
 * lock is never "none".
 */
export async function createVault(args: {
  rng: Rng;
  keyStore: KeyStore;
  owner: string;
  tierNames: readonly TierName[];
  vaultId?: string;
  tierIds?: Readonly<Record<string, string>>;
}): Promise<{ entry: VaultEntry; root: string }> {
  // Capture before lazy initialization; later caller mutation cannot redirect chosen ids or tiers.
  const { rng, keyStore, owner } = args;
  const names = args.tierNames, tierNames = Array.isArray(names) ? Array.prototype.slice.call(names) as TierName[] : names;
  const ids = args.tierIds, tierIds = ids === undefined ? undefined : { ...ids };
  const owned = { rng, keyStore, owner, tierNames, tierIds, vaultId: args.vaultId };
  const { createVaultOwned } = await import('./vault-create');
  return createVaultOwned(owned, keyPrimitives);
}
