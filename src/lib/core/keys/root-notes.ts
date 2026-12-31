import { removedHere } from '../bindings/signer-only';
import { HEX64 } from '../bytes';
import { deviceItemId } from '../facts/fields';
import { compareFacts } from '../facts/order';
import type { VaultEntry } from '../family/record';
import type { LedgerFact } from '../model/ledger';
import { itemKey } from '../model/context';
import type { Snapshot } from '../pipeline/rebuild';
import { holdsRootOf } from './device-root';
import { rootNumberFits } from './ring-metadata';

// Which notes of a vault's roots count, and the number of the next root (spec 04 §6 "Which root notes count"). Everything that asks for the current root or for the next number goes by this.

export type Note = Record<string, unknown>;
export const isNote = (v: unknown): v is Note => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One version of a vault's configuration, by the device that wrote it. */
export interface Version { fact: LedgerFact; author: string; roots: Note; tiers: Note }
const versionOf = (fact: LedgerFact): Version => { const { roots, tiers } = fact.content.set ?? {}; return { fact, author: fact.author, roots: isNote(roots) ? roots : {}, tiers: isNote(tiers) ? tiers : {} }; };
/** The accepted versions of a vault's configuration that the fold took, in the order it took them. `item` is where it lies: under the vault's own id, or another where there is none (`foldedConfigItems`). */
export function versionsOf(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry, item: string = entry.vaultId): Version[] {
  const out = new Set((snap.model.items.get(itemKey(entry.pubkey, item, 'vault.config'))?.result.refused ?? []).map((r) => r.id));
  return [...snap.ledger.facts.values()].filter((f) => f.content.type === 'vault.config' && f.vaultOwner === entry.pubkey && f.content.item === item && !out.has(f.id)).sort(compareFacts).map(versionOf);
}

/** How many devices a copied note names at most. */
const BY_MAX = 32;
/** The devices that a copied note says stand behind its root (`by`). What is no device key there is passed over; a note without any is its writer's own. */
const listOf = (info: Note): string[] => [...new Set(Array.isArray(info['by']) ? info['by'] as unknown[] : [])].filter((d): d is string => typeof d === 'string' && HEX64.test(d)).slice(0, BY_MAX);

/** Whether a root of this vault can have this number (spec 04 §6 "Which root notes count"). */
const numberCounts = (entry: VaultEntry, n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && (n <= entry.rootN || rootNumberFits(n, entry.rootN));
/** The number a version notes this root with as a current one of the vault, or null where that is no note that counts. */
function noted(entry: VaultEntry, fp: string, info: unknown): number | null {
  const n = isNote(info) && info['current'] === true ? info['n'] : null;
  return numberCounts(entry, n) && HEX64.test(fp) ? n : null;
}

/** The roots that this device made itself, by the accepted versions that it wrote: each noted there as current, without a list of whose it is. */
export function ownRoots(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry, device: string): string[] {
  return [...new Set(versionsOf(snap, entry).filter((v) => v.author === device).flatMap((v) => Object.entries(v.roots).filter(([fp, info]) => noted(entry, fp, info) !== null && listOf(info as Note).length === 0).map(([fp]) => fp)))];
}

/** One root as the version that counts for it noted it as current. */
export interface RootNote {
  n: number; fact: LedgerFact;
  /** The devices behind it: the author of that version, then those its list names. */
  by: readonly string[];
  /** The removed devices whose root it is, by any version that names it: with one, it is a removed device's root. None where its maker is in use. */
  gone: readonly string[];
}

export interface RootNotes {
  /**
   * Each root's number, the version it goes by and whose it is. That version is the first one that notes it as current without a list, by a device in use, since that is its maker's own word; else the first
   * of all. A note with a number out of bounds is none.
   */
  first: ReadonlyMap<string, RootNote>;
  /** Whether a root was named here, is no removed device's, and none of the devices behind it is bound to two people. */
  stoodBehind(fp: string): boolean;
  /**
   * Whether a root can be the current one: every one but a removed device's whose place another has taken (`follows`). Until then that stays, so nothing leads back to the root before, which a device removed
   * earlier can have, nor to this one once the next is there.
   */
  counts(fp: string): boolean;
  /** The number of the next root, or null while there is none it could have. */
  next: number | null;
}

export function rootNotes(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry, item?: string, more: readonly Version[] = []): RootNotes {
  interface Naming { n: number; fact: LedgerFact; list: string[] }
  const { ledger } = snap, namings = new Map<string, Naming[]>(), first = new Map<string, RootNote & { list: string[] }>();
  const versions = versionsOf(snap, entry, item);
  for (const v of more.length === 0 ? versions : [...versions, ...more].sort((a, b) => compareFacts(a.fact, b.fact))) for (const [fp, info] of Object.entries(v.roots)) {
    const n = noted(entry, fp, info);
    if (n === null) continue;
    const known = namings.get(fp), naming = { n, fact: v.fact, list: listOf(info as Note) }; if (known) known.push(naming); else namings.set(fp, [naming]);
  }
  let removals: LedgerFact[] | null = null;
  /** The removals of one of these devices that `author` wrote. */
  const removalsBy = (author: string, devices: readonly string[]): LedgerFact[] => devices.length === 0 ? [] : (removals ??= [...ledger.facts.values()].filter((f) => f.content.type === 'device' && f.content.set?.['removal'] !== undefined))
    .filter((f) => f.author === author && devices.some((d) => f.content.item === deviceItemId(d)));
  /** Whether a version was written by a device that had written the removal of one of these before, in its own order of facts: no clock and no order of arrival. */
  const after = (v: Naming, devices: readonly string[]): boolean => removalsBy(v.fact.author, devices).some((f) => compareFacts(f, v.fact) < 0);
  for (const [fp, versions] of namings) {
    const maker = versions.find((x) => x.list.length === 0 && !removedHere(ledger, x.fact.author)), v = maker ?? versions[0]!, by = [...new Set([v.fact.author, ...v.list])];
    const all = maker ? [] : [...new Set([...by, ...versions.flatMap((x) => (x.list.length === 0 ? [x.fact.author] : x.list))])];
    // Nobody can make a root a removed device's that a device in use named after it had removed that one.
    first.set(fp, { ...v, by, gone: all.filter((d) => removedHere(ledger, d) && !versions.some((x) => !removedHere(ledger, x.fact.author) && !x.list.includes(d) && after(x, [d]))) });
  }
  const all = [...first.keys()], at = (fp: string) => first.get(fp)!, inUse = new Set(all.filter((fp) => at(fp).gone.length === 0));
  /** Whether the version `fp` goes by has `other` as an earlier root: whoever wrote it had seen that one. In a copy that is the one who copied, and says nothing of the device that made it. */
  const lists = (fp: string, other: string): boolean => { const note = (at(fp).fact.content.set!['roots'] as Note)[other]; return isNote(note) && note['current'] !== true; };
  /** Whether `other` was made without the removed device behind `fp`: its maker had written that one's removal before. */
  const madeWithout = (fp: string, other: string): boolean => namings.get(other)!.some((v) => v.list.length === 0 && after(v, at(fp).gone));
  /**
   * Whether `other` has taken the place of `fp`, a removed device's root. No order of arrival and no counter or clock decides, since those are the removed device's own to choose: one made without it has. One of a
   * device in use has with a number as high, and with a lower one only where the removed device's own version shows that it hadn't seen it. Of two removed devices' it goes by who had seen the other's, or who had
   * removed the other. From a copy nobody can tell what the removed one had seen: then its root stays until the next.
   */
  const follows = (other: string, fp: string): boolean => {
    const own = at(fp).list.length === 0;
    if (at(other).n <= 1) return false; // the vault's first root is older than any other, whoever noted it when
    if (madeWithout(fp, other)) return true;
    if (inUse.has(other)) return at(other).n >= at(fp).n || own && !lists(fp, other);
    return !madeWithout(other, fp) && !lists(fp, other) && (lists(other, fp) || own && at(other).list.length === 0 && removalsBy(at(other).fact.author, at(fp).gone).length > 0);
  };
  const over = new Map(all.filter((fp) => !inUse.has(fp)).map((fp) => [fp, all.filter((other) => other !== fp && follows(other, fp))]));
  /** Whether `fp` takes the place of `other`, itself or through others. */
  const reaches = (fp: string, other: string): boolean => {
    const seen = new Set([other]);
    for (const x of seen) for (const o of over.get(x) ?? []) { if (o === fp) return true; seen.add(o); }
    return false;
  };
  // Where removed devices' roots would each take the other's place, all of them stay: none leads back to an older one.
  const stay = all.filter((fp) => inUse.has(fp) || !over.get(fp)!.some((other) => inUse.has(other) || !reaches(fp, other)));
  // Two with one number would leave the vault on an older root (06 §6), so of removed devices' one is taken, the same everywhere.
  const counting = new Set(stay.filter((fp) => inUse.has(fp) || !stay.some((other) => !inUse.has(other) && at(other).n === at(fp).n && other < fp)));
  /** One above the highest number of these roots, and of the record's. */
  const above = (roots: Iterable<string>): number => 1 + Math.max(entry.rootN, ...[...roots].filter((fp) => fp !== entry.rootFp).map((fp) => at(fp).n));
  // A removed device can have named the highest number there is, so past the bound the roots that count decide, and then those of devices in use.
  const next = [above(all), above(counting), above(inUse)].find((n) => rootNumberFits(n, entry.rootN)) ?? null;
  return { first, counts: (fp) => counting.has(fp), stoodBehind: (fp) => inUse.has(fp) && !at(fp).by.some((d) => ledger.conflicts.has(d)), next };
}

/**
 * A vault's root notes as this device writes them on (spec 04 §6 "A copied note"): each says whose root it is, by the version it is taken from, its author always and then the devices of the family that its own
 * list has. The device that made the root writes the same as any other. One marked current that doesn't count is written on as not current and without its number: once the record's number has grown, that number
 * would count, and in this device's name. The record's own root is current whatever its note says; an older app refuses one marked so without a number, so there it is the same. One that isn't marked current and that no version here names as current is left as it was.
 */
export function copiedNotes(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry, roots: Note, item?: string): Note {
  const { first } = rootNotes(snap, entry, item), { ledger } = snap, family = new Set([...ledger.devices.keys(), ...Object.values(ledger.record.devices).flat()]);
  const copied = (fp: string, info: unknown): unknown => {
    const f = first.get(fp);
    if (!isNote(info)) return info;
    if (f) return { ...info, by: f.by.filter((d, i) => i === 0 || family.has(d)).slice(0, BY_MAX) };
    if (info['current'] !== true) return info;
    if (fp === entry.rootFp && !Object.hasOwn(info, 'n')) return info;
    const { n: _, ...rest } = info;
    return { ...rest, current: false };
  };
  return Object.fromEntries(Object.entries(roots).map(([fp, info]) => [fp, copied(fp, info)]));
}

/**
 * A configuration's fields with only the notes that count marked as current, each under its root's own number. Where one is struck out, the roots it had pushed aside or left out are current again, so the
 * newest that counts is. Untouched, and nothing is worked out, where every current note has a number up to the record's.
 */
export function countedFields(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry, fields: Readonly<Record<string, unknown>>, item?: string): Readonly<Record<string, unknown>> {
  const roots = fields['roots'];
  if (!isNote(roots)) return fields;
  const above = Object.keys(roots).filter((fp) => { const info = roots[fp]; return fp !== entry.rootFp && isNote(info) && info['current'] === true && !(Number.isSafeInteger(info['n']) && (info['n'] as number) >= 1 && (info['n'] as number) <= entry.rootN); });
  if (above.length === 0) return fields;
  const { first, counts } = rootNotes(snap, entry, item), struck = above.some((fp) => !counts(fp)), out: Note = {};
  for (const [fp, info] of Object.entries(roots)) {
    const f = first.get(fp);
    out[fp] = isNote(info) && f && fp !== entry.rootFp ? { ...info, n: f.n, current: counts(fp) && (struck || info['current'] === true) } : above.includes(fp) ? { ...(info as Note), current: false } : info;
  }
  if (struck) for (const [fp, { n }] of first) if (fp !== entry.rootFp && !Object.hasOwn(roots, fp) && counts(fp)) out[fp] = { current: true, n };
  return { ...fields, roots: out };
}

/**
 * Whether nobody can tell yet which root is this vault's current one (spec 04 §6 "While it can't be told"): a removed device noted a newer one in a version that lies beyond its cut only because the batch which
 * that cut names isn't here, and with that version counted another root would be the current one. A root that takes the place of such a one anyway (`counts`) settles it, and so does the batch.
 */
export function rootUndecided(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry): boolean {
  let known = undecided.get(snap.ledger); if (!known) undecided.set(snap.ledger, known = new Map());
  let answer = known.get(entry.vaultId); if (answer === undefined) known.set(entry.vaultId, answer = looksUndecided(snap, entry));
  return answer;
}
/** By the ledger, which never changes: every save asks. */
const undecided = new WeakMap<Snapshot['ledger'], Map<string, boolean>>();
function looksUndecided(snap: Pick<Snapshot, 'ledger' | 'model'>, entry: VaultEntry): boolean {
  const { ledger } = snap, more: Version[] = [];
  for (const [device, bound] of ledger.devices) {
    if (bound.cuts.length === 0 || !holdsRootOf(ledger.record, entry, bound.person)) continue;
    for (const { id, content, open } of ledger.heldFacts(device)) if (open && content?.type === 'vault.config' && content.item === entry.vaultId) more.push(versionOf({ id, author: device, l: content.l, content } as LedgerFact));
  }
  if (more.length === 0) return false;
  /** The newest root that counts by the notes alone, where there is one. */
  const newest = ({ first, counts }: RootNotes): string | null => [...first].filter(([fp, { n }]) => n > entry.rootN && fp !== entry.rootFp && counts(fp)).sort(([a, x], [b, y]) => y.n - x.n || (a < b ? -1 : 1))[0]?.[0] ?? null;
  return newest(rootNotes(snap, entry)) !== newest(rootNotes(snap, entry, entry.vaultId, more));
}
