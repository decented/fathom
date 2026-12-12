import type { LedgerFact, Snapshot } from '../core';
import { entryForm, entryTitle } from './entries';
import { byLDesc, type Confirmation, confirmationOf, liveItems, liveLinks, optStr, projectDeleted, str } from './shared';
import { projectMoments } from './project-moments';
import { dateIn, monthOf } from './time';

// The proof-of-work timeline (spec 10 §1). Pure. Items sort by `l` inside a month (never by time); the month an item sits in
// comes from the entry's own date, or from the signed `created_at` (a display hint, spec 03 §6) for the other kinds.

export type TimelineKind = 'entry' | 'project' | 'todo' | 'removed';

interface Base {
  /** Unique within the list. */
  key: string;
  owner: string;
  /** `YYYY-MM-DD`: the entry's date, or the date of the fact in the viewer's zone. */
  date: string;
  /** The `l` of the fact the item stands for, and that fact's event id (the tie-break, spec 03 §6). */
  l: string;
  factId: string;
  /** Spec 10 §1: "Not yet confirmed" or "Confirmed" (a valid batch covers it). The timeline screen lays the batches' timestamp proofs over this (`withAnchors`, anchors.ts). */
  confirmation: Confirmation;
}

export interface EarlierVersion {
  factId: string;
  l: string;
  createdAt: number;
  confirmation: Confirmation;
}

export type TimelineItem =
  | (Base & { kind: 'entry'; id: string; title: string; edited: boolean; projectIds: string[]; earlier: EarlierVersion[] })
  | (Base & { kind: 'project'; id: string; title: string; event: 'started' | 'done' | 'archived' })
  | (Base & { kind: 'todo'; id: string; title: string; projectId: string | null; citedEntryId: string | null })
  /** A deleted item's place (spec 10 §1 "removed on {date}", 05 §7): `date` is when its tombstone was signed. */
  | (Base & { kind: 'removed'; id: string; itemType: 'entry' | 'project' | 'todo' });

export interface TimelineMonth {
  /** `YYYY-MM`. */
  month: string;
  items: TimelineItem[];
}

export interface TimelineFilters {
  projectId?: string;
  kinds?: readonly TimelineKind[];
  /** Inclusive `YYYY-MM-DD` bounds on an item's `date`. */
  from?: string;
  to?: string;
}

const REMOVABLE = new Set(['entry', 'project', 'todo']);

function collect(snap: Snapshot, person: string, tz: string): TimelineItem[] {
  const items: TimelineItem[] = [];
  const live = liveItems(snap);
  const at = (f: LedgerFact): string => dateIn(f.createdAt, tz);

  for (const e of live.get('entry') ?? []) {
    if (e.owner !== person) continue;
    const form = entryForm((k) => e.fields[k]);
    const standing = e.facts.filter((f) => f.content.op === 'create' || f.content.op === 'edit');
    const title = entryTitle(form);
    items.push({
      kind: 'entry',
      key: `entry:${e.id}`,
      owner: person,
      id: e.id,
      date: form.date,
      l: e.first.l,
      factId: e.first.id,
      title,
      edited: standing.length > 1,
      projectIds: liveLinks(snap, person, form.projectIds),
      confirmation: confirmationOf(e.last),
      earlier: standing.slice(0, -1).map((f) => ({ factId: f.id, l: f.l, createdAt: f.createdAt, confirmation: confirmationOf(f) })),
    });
  }

  for (const p of live.get('project') ?? []) {
    if (p.owner !== person) continue;
    const title = str(p.fields.title);
    // A re-issued create carries the original start and status times (spec 08 §4); `projectMoments` reads them (and the later edits).
    // Moments of one fact tie on `l` and event id, so they are pushed latest first: the stable sort then keeps the newest on top.
    const seen = new Map<string, number>();
    const rows: TimelineItem[] = [];
    for (const m of projectMoments(p.facts)) {
      const f = m.fact;
      const n = seen.get(f.id) ?? 0;
      seen.set(f.id, n + 1);
      rows.push({ kind: 'project', key: `project:${p.id}:${f.id}${n === 0 ? '' : `:${n}`}`, owner: person, id: p.id, date: dateIn(m.at, tz), l: f.l, factId: f.id, title, event: m.event, confirmation: confirmationOf(f) });
    }
    items.push(...rows.reverse());
  }

  for (const t of live.get('todo') ?? []) {
    if (t.owner !== person) continue;
    const state = t.item.result.state!;
    // One row per to-do that is done now: its latest tick (an undone tick is not an achievement to show).
    const tick = state.done ? [...t.facts].reverse().find((f) => f.content.op === 'tick') : undefined;
    if (!tick) continue;
    items.push({
      kind: 'todo',
      key: `todo:${t.id}`,
      owner: person,
      id: t.id,
      date: tick.content.at !== undefined ? dateIn(tick.content.at, tz) : at(tick), // a re-issued tick's `at` (spec 06 §4, 08 §4)
      l: tick.l,
      factId: tick.id,
      title: str(t.fields.title),
      projectId: ((p) => (p !== null && projectDeleted(snap, person, p) ? null : p))(optStr(t.fields.project_id)),
      citedEntryId: tick.content.cites?.[0] ?? null,
      confirmation: confirmationOf(tick),
    });
  }

  // Spec 10 §1, 05 §7: a deleted item stays as a position. Its tombstone is never erased (the item's other facts are), so
  // the tombstone fact gives the position (`l`), the date and the confirmation.
  for (const m of snap.model.items.values()) {
    const state = m.result.state;
    if (m.vaultOwner !== person || !state?.tombstoned || !REMOVABLE.has(m.type)) continue;
    const tomb = snap.ledger.facts.get(state.factIds[state.factIds.length - 1]!);
    if (!tomb || tomb.content.op !== 'tombstone') continue;
    items.push({ kind: 'removed', key: `removed:${m.type}:${m.item}`, owner: person, id: m.item, itemType: m.type as 'entry' | 'project' | 'todo', date: at(tomb), l: tomb.l, factId: tomb.id, confirmation: confirmationOf(tomb) });
  }
  return items;
}

const memo = new WeakMap<Snapshot, Map<string, TimelineItem[]>>();

function linkedProjects(i: TimelineItem): string[] {
  switch (i.kind) {
    case 'entry':
      return i.projectIds;
    case 'project':
      return [i.id];
    case 'todo':
      return i.projectId ? [i.projectId] : [];
    case 'removed':
      return [];
  }
}

/**
 * One person's timeline (spec 10 §1): months newest first; inside a month, items newest first by `l`. Revisions are not
 * separate rows: an edited entry carries `edited` and its `earlier` versions (see `entryDetail` for their content).
 */
export function timeline(snap: Snapshot, person: string, filters: TimelineFilters = {}, tz = 'UTC'): TimelineMonth[] {
  let per = memo.get(snap);
  if (!per) memo.set(snap, (per = new Map()));
  const k = `${person}|${tz}`;
  let all = per.get(k);
  if (!all) per.set(k, (all = collect(snap, person, tz)));
  const kinds = filters.kinds ? new Set(filters.kinds) : null;
  const picked = all.filter((i) => {
    if (kinds && !kinds.has(i.kind)) return false;
    if (filters.projectId !== undefined && !linkedProjects(i).includes(filters.projectId)) return false;
    if (filters.from !== undefined && i.date < filters.from) return false;
    if (filters.to !== undefined && i.date > filters.to) return false;
    return true;
  });
  const months = new Map<string, TimelineItem[]>();
  for (const i of picked) {
    const m = monthOf(i.date);
    const list = months.get(m);
    if (list) list.push(i);
    else months.set(m, [i]);
  }
  return [...months.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([month, items]) => ({ month, items: items.sort((a, b) => byLDesc({ l: a.l, id: a.factId }, { l: b.l, id: b.factId })) }));
}
