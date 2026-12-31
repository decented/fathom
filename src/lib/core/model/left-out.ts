import type { TierName } from '../facts/authority';
import { isPlainObject } from '../facts/content';
import { compareFacts } from '../facts/order';
import type { FactType } from '../facts/types';
import type { Snapshot } from '../pipeline/rebuild';
import { itemKey } from './context';
import { counts, droppedFacts, factsOf, shownFacts } from './dropped';
import type { LedgerFact } from './ledger';
import { markOf, MOVING_TYPES } from './present';
import { DONE, type Said, saidBy, shownValues, Values, wordsIn } from './words';

// The wording of an item that is held here and isn't shown (spec 06 §3 "Left out"): what another device wrote for the item's earlier readers before it had seen the item move, and what a move held that lost to
// another device's. Equal words are never in it. It is worked out from every fact of the item this device holds, never from a fold, so it is the same before and after a week's erasures, and on a device that was
// restored or set up later. Only what needs it loads this: the screens that show it and the evidence file.

export interface LeftOut {
  /** The fact it stands in, and the item: the event's own, or that of a changed date. */
  id: string;
  type: FactType;
  item: string;
  /** Seconds, as signed: for a tick, when it was made. */
  writtenAt: number;
  /** The person whose device wrote it. */
  by: string | null;
  /** The tier it was written in: who could read it there. Another tier may have held the same: see `given`. */
  tierName: TierName;
  tierId: string;
  /**
   * Whether another person was ever given one of these values: true when a fact others can read held it (for an event, one in an audience with a reader besides the viewer), or when it was written in a move or a take-back out of a tier others read; null when it can't be known,
   * because such a fact was erased and what it held is gone with it. One photo, answer or project link that was given makes it true for a list of them. False means only that nothing held here shows that anyone had
   * exactly this: they may have had nearly the same words. A screen never says that nobody had it.
   */
  given: boolean | null;
  /** The fields that differ from what the item shows, as they were written; `null` for one that was cleared. */
  fields: Readonly<Record<string, unknown>>;
  /** For a tick or an untick: what it made of the to-do, which isn't shown so now. */
  done?: boolean;
  /** For one changed date of a series: which. */
  recurrenceId?: string;
}

/**
 * Whether the viewer, whose device this is, can tell what an item left out. A take-back's purge is in the owner's private tier, so of an entry, a project or a to-do that is the owner alone: to anybody else, words
 * the owner took back look like words that lost. An event's moves are told by the purges of its audiences: a guardian reads every one (09 §3), once this device has the keys, and a child only those chosen for it.
 */
function canTell(snap: Snapshot, viewer: string, owner: string, item: string, type: FactType): boolean {
  if (MOVING_TYPES.has(type)) return viewer === owner;
  const unread = (id: string): boolean => { const s = snap.ledger.status.get(id); return s?.kind === 'parked' && (s.reason === 'no-key' || s.reason === 'unknown-tier'); };
  return snap.ledger.record.guardians.some((g) => g.pubkey === viewer) && ![...namedFirst(snap, `${owner}|${item}`).keys()].some(unread);
}

/** Each fact of an item that is held here, that no move has dropped and that says something the item doesn't show and none of its shown versions said, with what that is; in fold order. */
function leftFacts(snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): { f: LedgerFact; said: Said[] }[] {
  const state = snap.model.items.get(itemKey(owner, item, type))?.result.state, shown = shownFacts(snap, owner, item, type), create = shown[0];
  // Nothing moves in a child's own vault: whoever holds an item there holds all of it.
  if (!state || state.tombstoned || !create || create.tierName === 'own' || !canTell(snap, viewer, owner, item, type)) return [];
  const showing = new Set(shown.map((f) => f.id)), dropped = droppedFacts(snap, owner, item, type), seen = shownValues(state, shown);
  return factsOf(snap, itemKey(owner, item, type)).flatMap((f) => {
    if (f.content.op === 'tombstone' || showing.has(f.id) || dropped.has(f.id) || !counts(snap, f)) return [];
    const said = saidBy(f).filter((x) => !seen.has(x));
    return said.length > 0 ? [{ f, said }] : [];
  });
}

/** The ids of those facts: what the list holds, wherever it stands more than once (10 §4 keeps them out of an evidence file). */
export const leftOutIds = (snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): ReadonlySet<string> => new Set(leftFacts(snap, owner, item, type, viewer).map((x) => x.f.id));

/** One item's own: each value once, where it was written first. */
function own(snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): LeftOut[] {
  const left = leftFacts(snap, owner, item, type, viewer), listed = new Values(); if (left.length === 0) return [];
  const given = givenTo(snap, owner, item, type, viewer);
  return left.flatMap(({ f, said }) => {
    const fresh = said.filter((x) => !listed.has(x)); listed.add(fresh);
    return fresh.length > 0 ? [piece(snap, f, fresh, given(f, fresh))] : [];
  });
}

const purges = new WeakMap<Snapshot, ReadonlyMap<string, ReadonlyMap<string, TierName>>>();
/** Per vault and item: each id a purge named, and the tier of the first purge that did. Purges are never erased, and one that no longer counts still says what it named. */
function namedFirst(snap: Snapshot, key: string): ReadonlyMap<string, TierName> {
  let all = purges.get(snap);
  if (!all) {
    const next = new Map<string, Map<string, TierName>>(), inOrder = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'purge').sort((a, b) => compareFacts({ l: a.l, id: a.id }, { l: b.l, id: b.id }));
    for (const { vaultOwner, tierName, content: { set } } of inOrder) {
      const k = `${vaultOwner}|${String(set?.item)}`, named = next.get(k) ?? new Map<string, TierName>(); next.set(k, named);
      for (const id of Array.isArray(set?.ids) ? set.ids : []) if (typeof id === 'string' && !named.has(id)) named.set(id, tierName);
    }
    purges.set(snap, (all = next));
  }
  return all.get(key) ?? new Map<string, TierName>();
}

/** Fields that hold several things, each of which somebody may have been given apart from the others. */
const LISTS: ReadonlySet<string> = new Set(['media', 'turns', 'project_ids']);
/** A value, and each thing in it when it's one of those lists: a photo or a recording by its own id, so that it's the same one after its words were put right. */
const things = (said: Said): Said[] => {
  const [field, value] = said; if (!LISTS.has(field) || !Array.isArray(value)) return [said];
  return [said, ...value.map((x: unknown): Said => [`${field} item`, field === 'media' ? (x as { media_id?: unknown } | null)?.media_id : x])];
};

/**
 * Whether a calendar audience has, or had, a reader besides the viewer: every guardian of the family reads it, and those whom the vault's settings list for it (09 §3). Null where this device can't tell: the settings
 * aren't here or don't have it, or another guardian has left the family since.
 */
function othersRead(snap: Snapshot, owner: string, tierId: string, viewer: string): boolean | null {
  const { guardians, vaults } = snap.ledger.record, besides = (p: unknown): boolean => p !== viewer;
  if (guardians.some((g) => besides(g.pubkey))) return true;
  const settings = snap.model.items.get(itemKey(owner, vaults.find((v) => v.pubkey === owner)?.vaultId ?? '', 'vault.config'))?.result.state?.fields.tiers, tier = isPlainObject(settings) ? settings[tierId] : null;
  if (!isPlainObject(tier) || !Array.isArray(tier.members)) return null;
  if (tier.members.some(besides)) return true;
  return snap.records.some((r) => r.guardians.some((g) => besides(g.pubkey))) ? null : false;
}

/** Tells of what a fact of this item holds whether somebody else was given it, or one thing of a list in it. A move's purge is in the tier the item goes to and names what it leaves, so an id that a private purge named first was one others could read. */
function givenTo(snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): (f: LedgerFact, said: readonly Said[]) => boolean | null {
  const audiences = new Map<string, boolean | null>(), audience = (tierId: string): boolean | null => { if (!audiences.has(tierId)) audiences.set(tierId, othersRead(snap, owner, tierId, viewer)); return audiences.get(tierId)!; };
  const readBy = (f: LedgerFact): boolean | null => (f.tierName === 'audience' ? audience(f.tierId) : f.tierName !== 'private');
  const facts = factsOf(snap, itemKey(owner, item, type)), held = (by: boolean | null) => new Values().add(facts.filter((f) => readBy(f) === by).flatMap(saidBy).flatMap(things)), theirs = held(true), perhaps = held(null);
  const named = namedFirst(snap, `${owner}|${item}`);
  // An event's purge is in the audience it went to, and doesn't say which one it left.
  const read = (id: string): boolean | null => { const f = snap.ledger.facts.get(id), by = named.get(id); return f ? readBy(f) : by && by !== 'audience' ? by === 'private' : null; };
  const gone = [...named.keys()].some((id) => !snap.ledger.facts.has(id) && read(id) !== false);
  return (f, said) => {
    // A take-back carries what the family had, and what it keeps of a losing share names that share: both by the mark.
    const on = markOf(f), from = on === null ? false : read(on), here = readBy(f), all = said.flatMap(things);
    if (here === true || from === true || all.some((x) => theirs.has(x))) return true;
    return gone || here === null || from === null || all.some((x) => perhaps.has(x)) ? null : false;
  };
}
const piece = (snap: Snapshot, f: LedgerFact, said: readonly Said[], given: boolean | null): LeftOut => {
  const { type, item, at } = f.content, done = said.find(([field]) => field === DONE)?.[1];
  const base = { id: f.id, type, item, by: snap.ledger.devices.get(f.author)?.person ?? null, tierName: f.tierName, tierId: f.tierId, given };
  return typeof done === 'boolean' ? { ...base, writtenAt: at ?? f.createdAt, fields: {}, done } : { ...base, writtenAt: f.createdAt, fields: Object.fromEntries(said) };
};

/**
 * What an item doesn't show, oldest first, for the person whose device this is: nothing where that device can't tell. For an event, also what is left out of its single dates, and each date changed for the series' earlier readers that stayed behind when the series moved (09 §3): that
 * change is an item of its own, in a tier the series has left, and no page shows it.
 */
export function leftOut(snap: Snapshot, owner: string, item: string, type: FactType, viewer: string): LeftOut[] {
  const out = own(snap, owner, item, type, viewer), shown = type === 'cal.event' ? shownFacts(snap, owner, item, type) : [], state = snap.model.items.get(itemKey(owner, item, type))?.result.state;
  if (!state || shown.length === 0 || !canTell(snap, viewer, owner, item, type)) return out;
  const series = shownValues(state, shown), dates = [...snap.model.items.values()].flatMap((m) => {
    const date = m.result.state;
    if (m.vaultOwner !== owner || m.type !== 'cal.override' || !date || date.tombstoned || date.fields.event_id !== item) return [];
    const facts = shownFacts(snap, owner, m.item, m.type), last = facts[facts.length - 1];
    return last ? [{ item: m.item, state: date, facts, last, recurrenceId: String(date.fields.recurrence_id) }] : [];
  }).sort((a, b) => compareFacts({ l: a.last.l, id: a.last.id }, { l: b.last.l, id: b.last.id }));
  const drawn = new Map(dates.filter((d) => d.last.tierId === shown[0]!.tierId).map((d) => [d.recurrenceId, d]));
  for (const d of dates) {
    for (const p of own(snap, owner, d.item, 'cal.override', viewer)) out.push({ ...p, recurrenceId: d.recurrenceId });
    // The series shows the last change of a date in its own tier, and for a field that one doesn't have, or a date with none, what the series says.
    const now = drawn.get(d.recurrenceId), here = now && shownValues(now.state, now.facts);
    if (now === d) continue;
    const said = wordsIn(d.state.fields).filter((x) => !here?.has(x) && ((now && x[0] in now.state.fields) || !series.has(x)));
    if (said.length > 0) out.push({ ...piece(snap, d.last, said, givenTo(snap, owner, d.item, 'cal.override', viewer)(d.last, said)), recurrenceId: d.recurrenceId });
  }
  return out;
}
