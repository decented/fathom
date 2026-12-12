import { deadlineIn } from './time';
import { compareFacts, type FactType, itemKey, type LedgerFact, type ModelItem, type Snapshot } from '../core';

// Shared plumbing for the views: a per-snapshot index of the live items, and small defensive field readers.
// A snapshot is immutable (M1c decision 6), so everything derived from one is cached against its identity.

/**
 * Spec 10 §1. `confirmationOf` gives the first two. The timeline alone can also give the last two, from the proofs held in `timestamp` facts
 * (anchors.ts): a proof that only promises ('timestamp-pending'), or one that attests a Bitcoin block (`anchored`, the proof's claim, not checked here).
 */
export type Confirmation = 'confirmed' | 'not-yet-confirmed' | 'timestamp-pending' | { kind: 'anchored'; height: number };

/** Spec 10 §1: confirmed means a valid batch covers the fact (`batchN` non-null, spec 03 §4). Whether its batch is also timestamped is `confirmationWith` (anchors.ts). */
export const confirmationOf = (f: LedgerFact): Confirmation => (f.batchN === null ? 'not-yet-confirmed' : 'confirmed');

/** An item that is alive: folded, not tombstoned (spec 05 §7 hides it at once), with the facts that still stand. */
export interface Live {
  id: string;
  owner: string;
  type: FactType;
  item: ModelItem;
  fields: Readonly<Record<string, unknown>>;
  /** Accepted facts of the item in `l` order, minus any the model deleted (a purge) — the revisions and ticks. */
  facts: readonly LedgerFact[];
  /** The first standing fact, by `l`: where the item entered the record. */
  first: LedgerFact;
  /** The last standing fact. */
  last: LedgerFact;
}

const liveMemo = new WeakMap<Snapshot, ReadonlyMap<FactType, readonly Live[]>>();

/** Live items by type, each type's list in creation order (`l`, then id). Built once per snapshot. */
export function liveItems(snap: Snapshot): ReadonlyMap<FactType, readonly Live[]> {
  const have = liveMemo.get(snap);
  if (have) return have;
  const byType = new Map<FactType, Live[]>();
  const { model, ledger } = snap;
  for (const item of model.items.values()) {
    const state = item.result.state;
    // spec 05 §7: a tombstoned item is hidden at once; spec 06 §3: a state of null means nothing was accepted.
    if (!state || state.tombstoned) continue;
    const facts: LedgerFact[] = [];
    for (const id of state.factIds) {
      const f = ledger.facts.get(id);
      if (f && !model.deleted.has(id)) facts.push(f);
    }
    if (facts.length === 0) continue;
    const live: Live = { id: item.item, owner: item.vaultOwner, type: item.type, item, fields: state.fields, facts, first: facts[0]!, last: facts[facts.length - 1]! };
    const list = byType.get(item.type);
    if (list) list.push(live);
    else byType.set(item.type, [live]);
  }
  for (const list of byType.values()) list.sort((a, b) => byL(a.first, b.first));
  liveMemo.set(snap, byType);
  return byType;
}

const keyMemo = new WeakMap<Snapshot, ReadonlyMap<string, Live>>();

/** One live item by vault owner, id and type (the model's own item key), or undefined. */
export function liveOf(snap: Snapshot, owner: string, id: string, type: FactType): Live | undefined {
  let m = keyMemo.get(snap);
  if (!m) {
    const all = new Map<string, Live>();
    for (const list of liveItems(snap).values()) for (const l of list) all.set(l.item.key, l);
    keyMemo.set(snap, (m = all));
  }
  return m.get(itemKey(owner, id, type));
}

/** spec 03 §6, 05 §3: order is the Lamport value, ties by event id — never `created_at`. */
export const byL = (a: { l: string; id: string }, b: { l: string; id: string }): number => compareFacts({ l: a.l, id: a.id }, { l: b.l, id: b.id });

/** Spec 01 §3, 06 §4: a link to a project that has been deleted disappears (08 §2 "simply lose the link"). A project not held yet keeps its link. */
export function projectDeleted(snap: Snapshot, owner: string, id: string): boolean {
  return snap.model.items.get(itemKey(owner, id, 'project'))?.result.state?.tombstoned === true;
}

/** `ids` minus the projects that are deleted. */
export const liveLinks = (snap: Snapshot, owner: string, ids: readonly string[]): string[] => ids.filter((id) => !projectDeleted(snap, owner, id));

/**
 * Memoise a function of a snapshot and scalar inputs against the snapshot's identity. Each snapshot keeps its last few
 * distinct inputs (the clock moves every second, so the cache is bounded).
 */
export function perSnapshotArgs<A extends readonly (string | number | null)[], T>(build: (snap: Snapshot, ...args: A) => T, keep = 8): (snap: Snapshot, ...args: A) => T {
  const memo = new WeakMap<Snapshot, Map<string, T>>();
  return (snap, ...args) => {
    let per = memo.get(snap);
    if (!per) memo.set(snap, (per = new Map()));
    const key = JSON.stringify(args);
    if (per.has(key)) return per.get(key)!;
    const v = build(snap, ...args);
    per.set(key, v);
    if (per.size > keep) per.delete(per.keys().next().value!);
    return v;
  };
}

/** The newest-first reading of `byL`. */
export const byLDesc = (a: { l: string; id: string }, b: { l: string; id: string }): number => byL(b, a);

export const str = (x: unknown): string => (typeof x === 'string' ? x : '');
export const optStr = (x: unknown): string | null => (typeof x === 'string' ? x : null);
export const strList = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);
export const num = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);

/** Person facts from the snapshot's family record (spec 01 §3): names and colours. */
export function peopleOf(snap: Snapshot): ReadonlyMap<string, { name: string; colour: string; role: 'guardian' | 'child' }> {
  const m = new Map<string, { name: string; colour: string; role: 'guardian' | 'child' }>();
  for (const g of snap.ledger.record.guardians) m.set(g.pubkey, { name: g.name, colour: g.colour, role: 'guardian' });
  for (const c of snap.ledger.record.children) m.set(c.pubkey, { name: c.name, colour: c.colour, role: 'child' });
  return m;
}

/** Memoise a function of a snapshot (and nothing else) against the snapshot's identity. */
export function perSnapshot<T>(build: (snap: Snapshot) => T): (snap: Snapshot) => T {
  const memo = new WeakMap<Snapshot, T>();
  return (snap) => {
    if (memo.has(snap)) return memo.get(snap)!;
    const v = build(snap);
    memo.set(snap, v);
    return v;
  };
}

/** Spec 08 §1: `{ kind: 'none' }`, or hard/soft with a date, an optional `HH:MM` time and an optional IANA zone. */
export type Deadline = { kind: 'none' } | { kind: 'hard' | 'soft'; date: string; time?: string; tz?: string };

export function deadlineOf(x: unknown): Deadline {
  if (typeof x !== 'object' || x === null) return { kind: 'none' };
  const d = x as Record<string, unknown>;
  if ((d.kind === 'hard' || d.kind === 'soft') && typeof d.date === 'string') {
    const out: Deadline = { kind: d.kind, date: d.date };
    if (typeof d.time === 'string') out.time = d.time;
    if (typeof d.tz === 'string') out.tz = d.tz;
    return out;
  }
  return { kind: 'none' };
}

/** Sort key for nearest-deadline-first: date, then time (no time means the end of the day, spec 08 §1); no deadline sorts last. */
export function deadlineKey(d: Deadline, tz: string): string {
  if (d.kind === 'none') return '9999-99-99';
  const local = deadlineIn(d, tz);
  return `${local.date} ${local.time ?? '24:00'}`;
}
