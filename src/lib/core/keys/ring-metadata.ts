import type { TierName } from '../facts/authority';
import type { VaultEntry } from '../family/record';

export type VaultMetadataPrimitives = Pick<typeof import('../bytes'), 'HEX64'>
  & Pick<typeof import('../facts/content'), 'isPlainObject'>
  & Pick<typeof import('./vault'), 'parseEpochId'>;

const TIER_NAMES: readonly string[] = ['own', 'keepers', 'private', 'family', 'audience'];

// spec 01 §3: record tier names are free text (up to 40 characters); the five fixed names map to themselves and every other name is an audience tier (spec 04 §1, decided here).
export const tierNameOf = (name: string): TierName => (TIER_NAMES.includes(name) ? (name as TierName) : 'audience');

/** Whether a record tier name is an audience tier: the class send, accept and rotation share (Ruling 6). The app names its audiences `a:<id>`, but the record's names are free text.
 * Send and rotation further require the owner's config to register it (`registeredAudience`, U10). */
export const isAudienceTier = (name: string): boolean => tierNameOf(name) === 'audience';

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * Whether the vault's own accepted `vault.config` fields (`config`) hold tier `tierId` as the audience its record label `name` names: `name` is an audience
 * name, and the config has an own entry for the tier that names itself `name` and lists its `members` (09 §3: only the audience's registration writes one).
 * The one test a device's send and rotation of an audience tier share (U10): the record's names alone are the managing guardian's to write, so a label the
 * record gives a tier the owner's config does not hold as that audience is never sent, rotated or given a config entry.
 */
export function registeredAudience(config: unknown, tierId: string, name: string): boolean {
  if (!isAudienceTier(name) || !isRecord(config) || !isRecord(config['tiers']) || !Object.hasOwn(config['tiers'], tierId)) return false;
  const tier = (config['tiers'] as Record<string, unknown>)[tierId];
  return isRecord(tier) && Object.hasOwn(tier, 'name') && tier['name'] === name && Array.isArray(tier['members']);
}

export interface ParsedConfig {
  roots: string[];
  /** spec 06 §6 successor notes: roots entries marked `current: true`, with their root count `n` */
  currentRoots: { fp: string; n: number }[];
  /** tier id -> listed epochs (id and the full fingerprint of the root each came from) */
  epochs: Map<string, { id: string; rootFp: string }[]>;
}

// spec 06 §6 (vault.config): read defensively; an unknown shape is no config at all, and bad entries are skipped.
export function parseVaultConfig(raw: unknown, vaultId: string, tierIds: ReadonlySet<string>, primitives: VaultMetadataPrimitives): ParsedConfig | null {
  const { isPlainObject, HEX64, parseEpochId } = primitives;
  if (!isPlainObject(raw) || raw.vault !== vaultId) return null;
  if (!isPlainObject(raw.tiers)) return null;
  const roots: string[] = [];
  const currentRoots: { fp: string; n: number }[] = [];
  if (isPlainObject(raw.roots)) {
    for (const [fp, info] of Object.entries(raw.roots)) {
      if (!HEX64.test(fp)) continue;
      roots.push(fp);
      if (isPlainObject(info) && info.current === true && Number.isSafeInteger(info.n) && (info.n as number) >= 1) currentRoots.push({ fp, n: info.n as number });
    }
  }
  const epochs = new Map<string, { id: string; rootFp: string }[]>();
  for (const tierId of tierIds) {
    if (!Object.hasOwn(raw.tiers, tierId)) continue;
    const t: unknown = raw.tiers[tierId];
    if (!isPlainObject(t) || !Array.isArray(t.epochs)) continue;
    const list: { id: string; rootFp: string }[] = [];
    for (const e of t.epochs as unknown[]) {
      if (!isPlainObject(e) || typeof e.id !== 'string' || typeof e.root_fp !== 'string' || !HEX64.test(e.root_fp)) continue;
      const parsed = parseEpochId(e.id);
      // spec 04 §1: the epoch id carries the first 8 hex of its root's fingerprint.
      if (!parsed || parsed.fp8 !== e.root_fp.slice(0, 8)) continue;
      list.push({ id: e.id, rootFp: e.root_fp });
      if (!roots.includes(e.root_fp)) roots.push(e.root_fp);
    }
    if (list.length > 0) epochs.set(tierId, list);
  }
  return { roots, currentRoots, epochs };
}

/** How far above the record's a root's number may lie (spec 04 §6 "Which root notes count"). */
const ROOT_NUMBERS_AHEAD = 1000;
/** Whether `n` can be the number of a root newer than the record's: above it, by at most 1,000, and one that can be told from the next. */
export const rootNumberFits = (n: number, recordN: number): boolean => Number.isSafeInteger(n) && n > recordN && n - recordN <= ROOT_NUMBERS_AHEAD;

// spec 06 §6 (vault.config, successor note): the vault's CURRENT root is the record's `root_fp`, or a root the config marks `current: true` with a higher `n` than the record's `root_n`.
// Two different roots tied at the highest `n` is no usable successor (never decided by list order): the record's root stays.
export function currentRootFp(entry: VaultEntry, cfg: ParsedConfig | null | undefined): string {
  let best: { fp: string; n: number }[] = [];
  for (const r of cfg?.currentRoots ?? []) {
    if (!rootNumberFits(r.n, entry.rootN) || r.fp === entry.rootFp) continue;
    if (best.length === 0 || r.n > best[0]!.n) best = [r];
    else if (r.n === best[0]!.n && !best.some((b) => b.fp === r.fp)) best.push(r);
  }
  return best.length === 1 ? best[0]!.fp : entry.rootFp;
}

/** How far above the one before it an epoch's number may lie (spec 04 §1 "Which epoch numbers count"). */
const EPOCH_NUMBERS_AHEAD = 1000;
/**
 * The highest of a tier's epoch numbers under one root that counts: going up from 1, every root's first, each lies at most 1,000 above the one before it. The one place that decides it, for the epoch written
 * under and for the next one. It goes by the set alone, so no order matters, and a number more never lowers it; the one after it counts too, however far up it is.
 */
export function highestEpochNumber(numbers: readonly number[]): number {
  let top = 1;
  for (const n of [...numbers].sort((a, b) => a - b)) { if (n - top > EPOCH_NUMBERS_AHEAD) break; top = Math.max(top, n); }
  return top;
}

// spec 04 §1: the fallback first epoch, `epochId(1, root)`, written from a root's fingerprint so a device without the root can name it.
export const firstEpoch = (rootFp: string): string => `e1-${rootFp.slice(0, 8)}`;

// spec 06 §6: the write epoch is the highest-`n` epoch that counts of the vault's CURRENT root (record root, or a successor note's) for the tier,
// among the config's epochs for that root and delivered epochs naming its fingerprint; without any, the first epoch. Never decided by list order.
export function currentWriteEpoch(tierId: string, curFp: string, config: ParsedConfig | null | undefined, indexed: readonly string[], parseEpochId: VaultMetadataPrimitives['parseEpochId']): string {
  const own = curFp.slice(0, 8), numbers: number[] = [];
  for (const e of config?.epochs.get(tierId) ?? []) if (e.rootFp === curFp) numbers.push(parseEpochId(e.id)?.n ?? 0);
  for (const id of indexed) {
    const parsed = parseEpochId(id);
    if (parsed?.fp8 === own) numbers.push(parsed.n);
  }
  return `e${highestEpochNumber(numbers)}-${own}`;
}
