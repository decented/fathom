import type { Snapshot } from '../pipeline/rebuild';
import type { FactType } from '../facts/types';
import type { LedgerFact } from './ledger';
import { compareFacts } from '../facts/order';
import { pendingFactAuthority } from '../sync/pending-fact-authority';
import { itemKey } from './context';
import { MOVING_TYPES } from './present';
import { saidBy, shownValues, type Values } from './words';

// What a purge names, and what one named before (spec 05 §7 "Purging").

/** A purge stops counting when its item moves on, or would take a calendar event's origin. What it named had still been replaced by a re-issue. */
const NO_LONGER: ReadonlySet<string> = new Set(['purge-wrong-tier', 'purge-would-lose-calendar-origin']);

const memo = new WeakMap<Snapshot, ReadonlyMap<string, readonly string[]>>();
/** Per vault and item, the ids named by purges that no longer count. */
function namedOnce(snap: Snapshot): ReadonlyMap<string, readonly string[]> {
  const have = memo.get(snap);
  if (have) return have;
  const named = new Map<string, string[]>();
  for (const f of snap.ledger.facts.values()) {
    const status = f.content.type === 'purge' ? snap.model.status.get(f.id) : undefined, ids = f.content.set?.ids;
    if (status?.kind !== 'refused' || !NO_LONGER.has(status.reason) || !Array.isArray(ids)) continue;
    const key = `${f.vaultOwner}|${String(f.content.set?.item)}`;
    named.set(key, [...(named.get(key) ?? []), ...ids.filter((id): id is string => typeof id === 'string')]);
  }
  memo.set(snap, named);
  return named;
}

/** The facts still held here that a move of this item has dropped, whether or not its purge still counts. */
export function droppedFacts(snap: Snapshot, owner: string, item: string, type: FactType): ReadonlySet<string> {
  const of = (id: string): boolean => { const f = snap.ledger.facts.get(id); return f !== undefined && f.vaultOwner === owner && f.content.item === item && f.content.type === type && f.content.op !== 'tombstone'; };
  return new Set([...snap.model.deletedBy.keys(), ...(namedOnce(snap).get(`${owner}|${item}`) ?? [])].filter(of));
}

/** The facts of an item that set what it shows (06 §3): the latest `create` and the later ones of its tier. Empty for an item that is unknown or deleted. */
export function shownFacts(snap: Snapshot, owner: string, item: string, type: FactType): readonly LedgerFact[] {
  const state = snap.model.items.get(itemKey(owner, item, type))?.result.state;
  if (!state || state.tombstoned) return [];
  const facts = state.factIds.flatMap((id) => snap.ledger.facts.get(id) ?? []);
  let latest = 0;
  facts.forEach((f, i) => { if (f.content.op === 'create') latest = i; });
  return facts.slice(latest);
}

const byItem = new WeakMap<Snapshot, ReadonlyMap<string, readonly LedgerFact[]>>();
/** Every fact of an item that is held here, whatever became of it, in fold order. */
export function factsOf(snap: Snapshot, key: string): readonly LedgerFact[] {
  let all = byItem.get(snap);
  if (!all) {
    const next = new Map<string, LedgerFact[]>();
    for (const f of snap.ledger.facts.values()) {
      const k = itemKey(f.vaultOwner, f.content.item, f.content.type), list = next.get(k);
      if (list) list.push(f); else next.set(k, [f]);
    }
    for (const list of next.values()) list.sort((a, b) => compareFacts({ l: a.l, id: a.id }, { l: b.l, id: b.id }));
    byItem.set(snap, (all = next));
  }
  return all.get(key) ?? [];
}

/** A fact that counts for its item, or that waits for a `create` that was erased and whose author may write it. So nobody has a say in another person's item by a fact that is refused. */
export const counts = (snap: Snapshot, f: LedgerFact): boolean => snap.model.acceptedFactIds.has(f.id) || pendingFactAuthority(snap, f.id);

/**
 * What a move out of an item's present tier would leave behind there (05 §7), in fold order: each older `create` in it that lost to another device's, and what was written on it. Others can read that tier, and
 * once the shown `create` is gone, a device set up later would take a losing one for the item. Only the person reads the private tier, so nothing there has to go.
 */
export function losingFacts(snap: Snapshot, owner: string, item: string, type: FactType): readonly LedgerFact[] {
  const create = shownFacts(snap, owner, item, type)[0];
  if (!create || create.tierName === 'private' || create.tierName === 'own') return [];
  const facts = factsOf(snap, itemKey(owner, item, type)), before = facts.slice(0, facts.findIndex((f) => f.id === create.id)).filter((f) => f.tierId === create.tierId && f.content.op !== 'tombstone');
  if (before.length === 0) return before;
  const dropped = droppedFacts(snap, owner, item, type);
  return before.filter((f) => !dropped.has(f.id) && counts(snap, f));
}

/** One version that lost: its `create` and what was written on it. A change whose `create` an earlier move ended has none, and stands on the one the item shows, which goes as well. */
export function versions(losing: readonly LedgerFact[], shown: string): { on: string; facts: LedgerFact[] }[] {
  const out: { on: string; facts: LedgerFact[] }[] = [];
  for (const f of losing) {
    if (f.content.op === 'create' || out.length === 0) out.push({ on: f.content.op === 'create' ? f.id : shown, facts: [] });
    out[out.length - 1]!.facts.push(f);
  }
  return out;
}

/**
 * The losing versions of an event that go when it moves on, since the event says all that they do. The rest stay in their audience as they were, or somebody there would be given a version without its correction: a
 * change says nothing about which version it was written on, so from the first one that holds something of its own, every later one stays with it.
 */
function ending(losing: readonly LedgerFact[], seen: Pick<Values, 'has'>): LedgerFact[] {
  const all = versions(losing, ''), own = all.findIndex((v) => v.facts.some((f) => saidBy(f).some((x) => !seen.has(x))));
  return (own < 0 ? all : all.slice(0, own)).flatMap((v) => v.facts);
}

/**
 * What a move's purge names (05 §7): the facts the item shows, those an earlier move dropped, whose purge is in the tier the item is leaving and so stops counting: they would come back; and what it would leave
 * behind in the tier it leaves (`losing`). What only a losing `create` there held is written in private first (`keptRequests`). An event has no private tier, so of its losing versions only those go that hold nothing else (`ending`).
 * Never one that another device wrote for readers the item had before that: nothing carries its words, and a purge would erase them for good.
 */
export function purgeIds(snap: Snapshot, owner: string, item: string, type: FactType, losing: readonly LedgerFact[] = losingFacts(snap, owner, item, type)): string[] {
  const shown = shownFacts(snap, owner, item, type), state = snap.model.items.get(itemKey(owner, item, type))?.result.state;
  const seen = state && losing.length > 0 && !MOVING_TYPES.has(type) ? shownValues(state, shown) : null;
  return [...new Set([...droppedFacts(snap, owner, item, type), ...(seen ? ending(losing, seen) : losing).map((f) => f.id), ...shown.map((f) => f.id)])];
}
