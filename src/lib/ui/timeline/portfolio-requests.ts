import type { SaveRequest, Snapshot, TierName } from '../../core';
import { type PortfolioFields, portfolioDetail } from '../../views/portfolio';
import { tierOf } from '../plan/requests';

// What the portfolio builder saves (spec 10 §3, 06 §4 portfolio row). Pure: these build the `SaveRequest`s; the screen hands them to `saveMany`.
// A portfolio sits in the owner's `own` tier for a child and `private` for an adult (spec 06 §4).

/** A portfolio as the builder holds it. Empty notes and photo switches that are off are never stored. */
export interface PortfolioValues {
  title: string;
  dateFrom: string;
  dateTo: string;
  /** Item ids in the chosen order. */
  items: string[];
  overall: string;
  itemNotes: Record<string, string>;
  /** Item id to "include its photos"; only `true` is stored. */
  includePhotos: Record<string, boolean>;
}

const isChild = (snap: Snapshot, owner: string): boolean => snap.ledger.record.children.some((c) => c.pubkey === owner);
export const portfolioTier = (snap: Snapshot, owner: string): TierName => (isChild(snap, owner) ? 'own' : 'private');

/** The values a stored portfolio opens the builder with. */
export function valuesOf(f: PortfolioFields): PortfolioValues {
  return { title: f.title, dateFrom: f.dateFrom, dateTo: f.dateTo, items: [...f.items], overall: f.overall, itemNotes: Object.fromEntries(f.itemNotes), includePhotos: Object.fromEntries([...f.includeMedia].map((id) => [id, true])) };
}

interface Stored {
  title: string;
  date_from: string;
  date_to: string;
  items: string[];
  notes: Record<string, unknown> | null;
  include_media: Record<string, boolean> | null;
}

/** The fact's own keys for some values: trimmed title, each id once, notes and photo switches only for ids in the list, and none when empty. */
function storedOf(v: PortfolioValues): Stored {
  const items = [...new Set(v.items)];
  const inList = new Set(items);
  const noted = Object.fromEntries(items.flatMap((id) => (v.itemNotes[id]?.trim() ? [[id, v.itemNotes[id]!]] : [])));
  const overall = v.overall.trim() === '' ? undefined : v.overall;
  const hasNotes = overall !== undefined || Object.keys(noted).length > 0;
  const media = Object.fromEntries(Object.entries(v.includePhotos).filter(([id, on]) => on && inList.has(id)).map(([id]) => [id, true]));
  return {
    title: v.title.trim(),
    date_from: v.dateFrom,
    date_to: v.dateTo,
    items,
    notes: hasNotes ? { ...(overall !== undefined ? { overall } : {}), ...(Object.keys(noted).length > 0 ? { items: noted } : {}) } : null,
    include_media: Object.keys(media).length > 0 ? media : null,
  };
}

/** A new portfolio for `owner` (the person whose timeline it is made from). Empty optional keys are left out, never `null` (spec 06 §4). */
export function newPortfolioRequest(snap: Snapshot, owner: string, id: string, v: PortfolioValues): SaveRequest {
  const s = storedOf(v);
  const set: Record<string, unknown> = { title: s.title, date_from: s.date_from, date_to: s.date_to, items: s.items };
  if (s.notes !== null) set.notes = s.notes;
  if (s.include_media !== null) set.include_media = s.include_media;
  return { vaultOwner: owner, tierName: portfolioTier(snap, owner), content: { type: 'portfolio', item: id, op: 'create', set } };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Edits a portfolio: only the changed keys go in `set`, `null` clears the notes or the photo switches, and the two dates go together (spec 06 §4:
 * "from before to" is judged where a set carries both). `viewer` only reads the portfolio; who may edit is the core's rule. No request when
 * nothing changed or the portfolio is gone.
 */
export function editPortfolioRequests(snap: Snapshot, owner: string, id: string, v: PortfolioValues, viewer: string): SaveRequest[] {
  const was = portfolioDetail(snap, owner, id, viewer);
  const tier = tierOf(snap, owner, id, 'portfolio');
  if (!was || tier === null) return [];
  const before = storedOf(valuesOf(was));
  const now = storedOf(v);
  const set: Record<string, unknown> = {};
  if (before.title !== now.title) set.title = now.title;
  if (before.date_from !== now.date_from || before.date_to !== now.date_to) Object.assign(set, { date_from: now.date_from, date_to: now.date_to });
  if (!same(before.items, now.items)) set.items = now.items;
  // The new notes and switches only ever name ids in the new list, so a change of list needs no companion unless they changed too.
  if (!same(before.notes, now.notes)) set.notes = now.notes;
  if (!same(before.include_media, now.include_media)) set.include_media = now.include_media;
  if (Object.keys(set).length === 0) return [];
  return [{ vaultOwner: owner, tierName: tier, content: { type: 'portfolio', item: id, op: 'edit', set } }];
}

/** Removes a portfolio (a tombstone, spec 05 §7). Its items stay on the timeline; only the selection goes. */
export function deletePortfolioRequest(snap: Snapshot, owner: string, id: string): SaveRequest | null {
  const tier = tierOf(snap, owner, id, 'portfolio');
  return tier === null ? null : { vaultOwner: owner, tierName: tier, content: { type: 'portfolio', item: id, op: 'tombstone' } };
}
