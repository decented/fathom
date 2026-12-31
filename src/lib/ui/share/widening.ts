import { type FactType, itemKey, type SaveRequest, type Snapshot, type TierName } from '../../core';
import { readsTier } from '../../core/family/readership';
import { shownFacts } from '../../core/model/dropped';

// Who a save would give what a person wrote and who can't read it yet (spec 08 §4 "The question"). It is read from the finished requests, so it doesn't matter which screen made them.

/** What a form showed of its item when it was opened or begun, which is what its save is judged by: who could read it, and for one that exists the facts it was made of. */
export interface Shown {
  item: string;
  readers: readonly string[];
  facts?: readonly string[];
}

/** Items that would get new readers, with the facts they stand on (null for a new one). `saveMany` takes them as its `expectedItems`. */
export interface Widening {
  readers: readonly string[];
  items: readonly { vaultOwner: string; item: string; type: FactType; factIds: readonly string[] | null }[];
}

/** Everyone the family record lets read a named tier of a person's vault, the person too. */
export function tierReaders(snap: Snapshot, owner: string, tier: TierName): string[] {
  const { vaults, guardians, children } = snap.ledger.record, id = vaults.find((v) => v.pubkey === owner)?.tiers[tier];
  return id === undefined ? [] : [...guardians, ...children].map((p) => p.pubkey).filter((p) => readsTier(snap.ledger.record, p, id));
}

const factIdsOf = (snap: Snapshot, owner: string, item: string, type: FactType): readonly string[] | null => snap.model.items.get(itemKey(owner, item, type))?.result.state?.factIds ?? null;

/** What a form shows of an item that exists, as it stands now. */
export function shownItem(snap: Snapshot, owner: string, item: string, type: FactType): Shown {
  const now = shownFacts(snap, owner, item, type)[0];
  return { item, readers: now ? tierReaders(snap, owner, now.tierName) : [], facts: factIdsOf(snap, owner, item, type) ?? [] };
}

/**
 * Who these requests would newly give something to, and what; null when nobody. Somebody is new who can't read the item now, or whom the form didn't show for its own item (`shown`). Something new that no form
 * showed readers for counts as shown to nobody, so a screen that forgets to say who will read it asks. Nothing in a child's own vault counts: every guardian always reads it, and its pages say so. A deletion gives
 * nobody words.
 */
export function widening(snap: Snapshot, reqs: readonly SaveRequest[], shown?: Shown): Widening | null {
  const readers = new Set<string>(), items = new Map<string, Widening['items'][number]>();
  for (const { vaultOwner, tierName, content: { type, item, op } } of reqs) {
    const own = shown?.item === item ? shown : undefined;
    if (type === 'purge' || op === 'tombstone' || tierName !== 'family') continue;
    const now = shownFacts(snap, vaultOwner, item, type)[0], can = now ? tierReaders(snap, vaultOwner, now.tierName) : null;
    const known = (p: string): boolean => (own ? own.readers.includes(p) : can !== null) && (can === null || can.includes(p));
    const fresh = tierReaders(snap, vaultOwner, tierName).filter((p) => p !== vaultOwner && !known(p));
    if (fresh.length === 0) continue;
    for (const p of fresh) readers.add(p);
    items.set(itemKey(vaultOwner, item, type), { vaultOwner, item, type, factIds: factIdsOf(snap, vaultOwner, item, type) });
  }
  return items.size > 0 ? { readers: [...readers], items: [...items.values()] } : null;
}

/** What a press of "Share" stands for: these people and these things as they were on the screen. Any other answer to the same question is a different one. */
export const keyOf = (w: Widening): string => JSON.stringify([[...w.readers].sort(), w.items.map((i) => [i.type, i.item, i.factIds]).sort()]);
