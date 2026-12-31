import type { LedgerFact, Snapshot } from '../core';
import { removedHere, removedUnbound } from '../core/bindings/signer-only';
import { rootNotes } from '../core/keys/root-notes';
import { isPlainObject } from '../core/facts/content';
import { removalFacts } from './removal-signature';

// What is left once a device is removed (spec 02 §4, 04 §6), read from the accepted facts alone, so any device of the person says the same, also after a reopening: which of the family's devices
// have shown that they know, and which devices the removed one had brought in.

const EPOCH = /^e([1-9][0-9]{0,8})-([0-9a-f]{8})$/;
const epochOf = (id: unknown): { n: number; fp8: string } | null => { const m = typeof id === 'string' ? EPOCH.exec(id) : null; return m ? { n: Number(m[1]), fp8: m[2]! } : null; };
interface Use { tier: string; vault: string; n: number; fp8: string; l: bigint }

/** Whether a fact is under a key made in answer to a removal: `new`; `perhaps` where another removal can be the reason for that key as well; `old` otherwise. */
type Key = 'new' | 'perhaps' | 'old';

/**
 * Which keys were made in answer to the removal of `gone` (`removals`: its facts, `first` their lowest `l`), and so never went to it. A key made since for another removal says nothing of this one: a
 * phone that hadn't heard of this one gave it to `gone`. A vault whose config this device reads says so itself: a rotation that names `gone` and every epoch after it on that root, or a root named
 * by a device that had removed `gone` itself or had shown before that it knew (`knewBy`). Another adult's config can't be read here, so there it is worked out (`rotationsElsewhere`).
 * An `introduction` lies under an older key on purpose, so it shows neither when that key came into use nor what its author knew.
 */
function keysSince(snapshot: Snapshot, gone: string, removals: readonly LedgerFact[], first: bigint, introduction: (fact: LedgerFact) => boolean): (fact: LedgerFact) => Key {
  const { ledger } = snapshot, roots = new Map<string, { l: bigint; by: readonly string[]; current: boolean }>(), answers = new Map<string, number>(), readable = new Set<string>();
  /** When each epoch was first used, by anyone; and, since the removal, by whom under which. */
  const used = new Map<string, Use>(), since = new Map<string, Use & { by: string }>();
  for (const fact of ledger.facts.values()) {
    const l = BigInt(fact.l), epoch = epochOf(fact.epochId), key = `${fact.tierId}|${fact.epochId}`;
    if (epoch && !introduction(fact)) {
      const use = { tier: fact.tierId, vault: fact.vaultOwner, ...epoch, l }, mine = `${key}|${fact.author}`;
      if (l < (used.get(key)?.l ?? l + 1n)) used.set(key, use);
      if (l > first && l < (since.get(mine)?.l ?? l + 1n)) since.set(mine, { ...use, by: fact.author });
    }
    if (fact.content.type !== 'vault.config') continue;
    const set = fact.content.set ?? {};
    if (isPlainObject(set['roots'])) for (const [fp, info] of Object.entries(set['roots'])) {
      const root = `${fact.vaultOwner}|${fp.slice(0, 8)}`;
      if (l < (roots.get(root)?.l ?? l + 1n)) roots.set(root, { l, by: [fact.author], current: isPlainObject(info) && info['current'] === true });
    }
    if (isPlainObject(set['tiers'])) for (const [tier, value] of Object.entries(set['tiers'])) {
      readable.add(tier);
      if (isPlainObject(value) && Array.isArray(value['epochs'])) for (const entry of value['epochs'] as unknown[]) {
        const epoch = isPlainObject(entry) && Array.isArray(entry['removed']) && entry['removed'].includes(gone) ? epochOf(entry['id']) : null;
        if (epoch) { const key = `${tier}|${epoch.fp8}`; answers.set(key, Math.min(answers.get(key) ?? epoch.n, epoch.n)); }
      }
    }
  }
  // A root goes by its maker's version. Where only copies name it, whoever wrote the copy and each device in use that it names must have known, since any of them can have made it; it never counts with `gone` among them.
  for (const vault of ledger.record.vaults) for (const [fp, note] of rootNotes(snapshot, vault).first) roots.set(`${vault.pubkey}|${fp.slice(0, 8)}`, { l: BigInt(note.fact.l), by: note.by.filter((device, i) => i === 0 || !removedHere(ledger, device)), current: ![...note.by, ...note.gone].includes(gone) });
  const elsewhere = rotationsElsewhere(snapshot, gone, first, [...used.values()].filter((use) => !readable.has(use.tier))), knew = new Set<string>();
  const judge = (use: Use): Key => knew.has(`${use.vault}|${use.fp8}`) || use.n >= (answers.get(`${use.tier}|${use.fp8}`) ?? Infinity) ? 'new' : elsewhere.get(`${use.tier}|e${use.n}-${use.fp8}`) ?? 'old';
  /** Whether a device had shown by `l` that it knew: it had removed `gone` itself, or written under a key made for that. Not by a note of such a root that it copied: that can have reached it without the removal. */
  const knewBy = (device: string, l: bigint): boolean => removals.some((fact) => fact.author === device && BigInt(fact.l) < l) || [...since.values()].some((use) => use.by === device && use.l < l && judge(use) === 'new');
  // In the order they were named: who writes under a root made by one that knew knows as well, and so does the root it names later.
  for (const [root, { l, by, current }] of [...roots].filter(([, { l }]) => l > first).sort(([, a], [, b]) => (a.l < b.l ? -1 : 1))) {
    if (current && by.every((device) => knewBy(device, l))) knew.add(root);
  }
  return (fact) => { const epoch = epochOf(fact.epochId); return epoch && BigInt(fact.l) > first ? judge({ tier: fact.tierId, vault: fact.vaultOwner, ...epoch, l: BigInt(fact.l) }) : 'old'; };
}

/**
 * The same for the tiers of a vault whose config can't be read here. Each new epoch there answers one more removed device at least (04 §6), so once as many were made as there are devices they can
 * have been made for, `gone` among them, each of those is answered. Until then a new epoch may be `gone`'s or not. A new root says nothing of `gone`, only that its maker's own devices are left out.
 */
function rotationsElsewhere(snapshot: Snapshot, gone: string, first: bigint, uses: readonly Use[]): Map<string, Key> {
  const { ledger } = snapshot, children = new Set(ledger.record.children.map((child) => child.pubkey)), out = new Map<string, Key>();
  if (uses.length === 0) return out;
  // Another device's removal of which no fact is here can have come at any time.
  const removed = [...[...ledger.devices].map(([device, { person }]) => ({ device, person })), ...removedUnbound(ledger).map((device) => ({ device, person: null }))]
    .filter(({ device }) => device !== gone && removedHere(ledger, device))
    .map(({ device, person }) => ({ device, person, l: (person === null ? [] : removalFacts(snapshot, person, device)).map((fact) => BigInt(fact.l)).reduce<bigint>((a, l) => (a === -1n || l < a ? l : a), -1n) }));
  for (const tier of new Set(uses.map((use) => use.tier))) {
    const open = new Map<string, string | null>(), came = [...removed, { device: gone, person: null, l: first }].sort((a, b) => (a.l < b.l ? -1 : a.l > b.l ? 1 : 0));
    /** The highest epoch seen of each root. */
    const tops = new Map<string, number>();
    let made = 0, answered = false;
    for (const use of uses.filter((one) => one.tier === tier).sort((a, b) => (a.l < b.l ? -1 : a.l > b.l ? 1 : a.n - b.n))) {
      while (came[0] && came[0].l < use.l) { const { device, person } = came.shift()!; open.set(device, person); }
      const top = tops.get(use.fp8), begun = tops.size > 0;
      if (top !== undefined && use.n <= top) continue;
      tops.set(use.fp8, use.n);
      // Of the first epoch seen here it isn't known what came before it, unless all of that was before `gone` was removed.
      if (!begun && use.l > first) continue;
      if (begun && top === undefined && !children.has(use.vault)) for (const [device, person] of open) if (person === use.vault) open.delete(device);
      made += use.n - (top ?? 1);
      if (made > 0 && made >= open.size) { answered ||= open.has(gone); open.clear(); made = 0; }
      if (use.l > first) out.set(`${tier}|e${use.n}-${use.fp8}`, answered ? 'new' : 'perhaps');
    }
  }
  return out;
}

export interface AfterRemoval {
  /** The family's other devices that have written since and not under a key made since: they don't know yet. */
  readonly behind: readonly string[];
  /** Those that have written nothing since. One that only reads never shows that it knows. */
  readonly quiet: readonly string[];
  /** Those of which nothing can be said here: not bound to anyone this device knows, what they write can't be read, or it is under a new key that can have been made for another removal. */
  readonly unknown: readonly string[];
  /** Devices still in use that the removed one had added, or had listed in the family record. */
  readonly added: readonly string[];
  /** How many other devices the family has: with none there is nobody to wait for. */
  readonly others: number;
}

/** What is left after the removal of `gone`, for the device `me`. */
export function afterRemoval(snapshot: Snapshot, gone: string, me: string): AfterRemoval {
  const { ledger, records } = snapshot, { record, devices, facts } = ledger, person = devices.get(gone)?.person;
  const counts = (device: string): boolean => device !== gone && device !== me && !ledger.conflicts.has(device) && !removedHere(ledger, device);
  const others = Object.values(record.devices).flat().filter(counts);
  const removals = person === undefined ? [] : removalFacts(snapshot, person, gone).filter((fact) => fact.author !== gone);
  const first = removals.map((fact) => BigInt(fact.l)).reduce<bigint | null>((a, b) => (a === null || b < a ? b : a), null);
  // How a device introduced itself says nothing of what it knows: that lies under an older key on purpose, with its first batch (04 §6). What else it writes does.
  const introduction = (fact: LedgerFact): boolean => {
    const own = devices.get(fact.author), bound = own?.selfBound ? facts.get(own.bindingFactId) : undefined;
    return bound !== undefined && (fact.id === bound.id || fact.content.type === 'batch' && fact.epochId === bound.epochId);
  };
  const shown = new Set<string>(), perhaps = new Set<string>(), made = first === null ? null : keysSince(snapshot, gone, removals, first, introduction);
  if (made) for (const fact of facts.values()) { if (introduction(fact)) continue; const key = made(fact); if (key === 'new') shown.add(fact.author); else if (key === 'perhaps') perhaps.add(fact.author); }
  // One set up since by a device that knew got its keys then.
  if (made) for (const device of others) { const binding = facts.get(devices.get(device)?.bindingFactId ?? ''); if (binding && !introduction(binding) && made(binding) === 'new') shown.add(device); }
  const shut = new Set(record.vaults.flatMap((vault) => Object.values(vault.tiers).flatMap((tier) => [...ledger.unopened(tier)])));
  const left = [...new Set(others)].filter((device) => !shown.has(device)).sort();
  // When something was written is only a hint (03 §6), and only the words turn on it.
  const since = Math.min(...removals.map((fact) => fact.createdAt)), wrote = new Set([...facts.values()].filter((fact) => fact.createdAt > since && !introduction(fact)).map((fact) => fact.author));
  const cantSay = (device: string): boolean => made === null || !devices.has(device) || shut.has(device) || perhaps.has(device);
  // A version of the record belongs to the device whose `family` fact brought it first.
  const brought = new Map<string, LedgerFact>();
  for (const fact of facts.values()) {
    const wire = fact.content.type === 'family' ? fact.content.set?.['record'] : undefined, id = isPlainObject(wire) ? wire['id'] : undefined;
    if (typeof id === 'string') { const was = brought.get(id); if (!was || BigInt(fact.l) < BigInt(was.l)) brought.set(id, fact); }
  }
  const added = new Set<string>();
  for (const [device, bound] of devices) if (counts(device) && facts.get(bound.bindingFactId)?.author === gone) added.add(device);
  for (const [n, version] of records.entries()) {
    if (n === 0 || brought.get(version.eventId)?.author !== gone) continue;
    const had = new Set(Object.values(records[n - 1]!.devices).flat());
    for (const device of Object.values(version.devices).flat()) if (!had.has(device) && counts(device)) added.add(device);
  }
  const slow = left.filter((device) => !cantSay(device));
  return { behind: slow.filter((device) => wrote.has(device)), quiet: slow.filter((device) => !wrote.has(device)), unknown: left.filter(cantSay), added: [...added].sort(), others: others.length };
}
