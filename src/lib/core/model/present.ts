import { applySet, type ItemState } from '../facts/fold';
import type { FactType } from '../facts/types';
import type { LedgerFact } from './ledger';

/** A deep copy of parsed JSON content (`set` comes from JSON.parse, spec 05 §6 step 5), so a JSON round trip is exact. */
export function jsonCopy<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

/** The types whose items move between an adult's private tier and the family's (spec 08 §4). */
export const MOVING_TYPES: ReadonlySet<FactType> = new Set(['entry', 'project', 'todo']);
/** The key of `set` that names the `create` a private change was written on (spec 06 §3 "The mark `on`"). */
export const WRITTEN_ON = 'on';

/** The `create` a private change says it was written on, or null: only an adult's private tier has the mark, and one from an older Fathom has none. */
export function markOf(f: LedgerFact): string | null {
  const on = f.tierName === 'private' && MOVING_TYPES.has(f.content.type) ? f.content.set?.[WRITTEN_ON] : undefined;
  return typeof on === 'string' ? on : null;
}

/** Of the facts that count for an item, in fold order: where its latest `create` is, and which of them belong to the item that one stands for: those of its tier but a change written on another `create`. */
function standing(counted: readonly LedgerFact[]): { latest: number; seen(f: LedgerFact): boolean } | null {
  const latest = counted.map((f) => f.content.op).lastIndexOf('create'), create = counted[latest];
  return create ? { latest, seen: (f) => f.tierId === create.tierId && (f.content.op === 'create' || (markOf(f) ?? create.id) === create.id) } : null;
}

/** What a deleted item showed last: the same facts, and its deletion, whichever tier that is in. All of it in a child's vault, where nothing moves. */
export function lastShown(counted: readonly LedgerFact[]): LedgerFact[] {
  const stand = counted[0]?.tierName === 'own' ? null : standing(counted);
  return stand ? counted.filter((f, i) => f.content.op === 'tombstone' || (i >= stand.latest && stand.seen(f))) : [...counted];
}

/**
 * What a living item shows (spec 06 §3 "What an item shows"): of the facts the full fold accepted, the latest `create` and the later ones of the same tier, replayed. Nothing is judged a second time: whether
 * a fact counts, the item's tier, its creators and its deletion are the full fold's. `factIds` keeps the present tier's facts alone, the ones before that `create` too, which are earlier versions its readers
 * have as well. A private change whose mark names another `create` than the latest was written by a device that had not seen the item move, so it is left out as if it were in the tier the item had then.
 * `facts` are the item's, in fold order; `full` is what the full fold made of them.
 */
export function presentState(facts: readonly LedgerFact[], full: ItemState): ItemState {
  // Most items have one `create` and one tier: the full fold is then already what they show. So it is in a child's vault, where nothing moves and whoever holds an item holds all of it.
  if (full.tombstoned || facts[0]!.tierName === 'own' || !facts.some((f, i) => f.content.set?.[WRITTEN_ON] !== undefined || (i > 0 && (f.content.op === 'create' || f.tierId !== facts[0]!.tierId)))) return full;
  const accepted = new Set(full.factIds), counted = facts.filter((f) => accepted.has(f.id));
  const stand = standing(counted);
  if (!stand) return full;
  const { latest, seen } = stand;
  let fields: Record<string, unknown> = {}, done = false, doneCites: string[] = [];
  for (const f of counted.slice(latest)) {
    const { op, set, cites } = f.content;
    if (!seen(f)) continue;
    if (op === 'create' || op === 'edit') fields = applySet(fields, jsonCopy(set ?? {}));
    // A move writes a fresh tick for a to-do that is done (08 §4), so a tick from before it says nothing of the item as it is now.
    else if (op === 'tick' || op === 'untick') { done = op === 'tick'; doneCites = [...(cites ?? [])]; }
  }
  // The mark is no field of the item: a move copies every field, and what it names is nobody else's business.
  if (MOVING_TYPES.has(full.type)) delete fields[WRITTEN_ON];
  const present = counted.filter(seen);
  return { ...full, fields, done, doneCites, factIds: present.map((f) => f.id), lastL: present[present.length - 1]!.l };
}
