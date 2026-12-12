import type { LedgerFact, Snapshot } from '../core';
import { itemKey } from '../core/model/context';
import { type Can, canOf } from './authority';
import { byL, byLDesc, type Confirmation, confirmationOf, liveItems, liveLinks, liveOf, num, optStr, peopleOf, perSnapshot, str, strList } from './shared';

// The log (spec 07 §4, §6, §8): the stream, and one entry with its revisions. Pure; memoised per snapshot.

export type EntryMode = 'write' | 'guided_tree' | 'guided_ai';

export interface MediaRef {
  mediaId: string;
  type: 'photo' | 'audio' | 'video';
  mime: string;
  size: number;
  /** The ciphertext's hash (spec 06 §4 media reference). */
  sha256: string;
  key: string;
  width?: number;
  height?: number;
  durationS?: number;
  poster?: { sha256: string; key: string; mime: string };
  transcript?: string;
}

export interface Turn {
  from: 'fathom' | 'ai' | 'person';
  text: string;
  node?: string;
}

/** An entry's content at one moment (spec 07 §4). */
export interface EntryForm {
  date: string;
  mode: EntryMode;
  text: string;
  turns: Turn[];
  title: string | null;
  summary: string | null;
  media: MediaRef[];
  projectIds: string[];
  eventIds: string[];
}

export interface EntryRow {
  id: string;
  owner: string;
  /** The wall date the entry is about (spec 07 §4). */
  date: string;
  mode: EntryMode;
  /** The title, else the first line of the text, else the first thing the person said; '' when there is none (spec 07 §8). */
  title: string;
  media: MediaRef[];
  /** The projects it links to, minus deleted ones (spec 08 §2: a deleted project's links simply go). */
  projectIds: string[];
  /** Guardians only: an `entry.concern` fact exists for the entry (spec 07 §8). Always false for anyone else. */
  concern: boolean;
  /** Spec 10 §1: it has been edited (more than one standing revision). */
  edited: boolean;
  /** The `l` of the fact that created the entry: the stable place it sorts at; ties break by `factId` (spec 03 §6). */
  l: string;
  /** The event id of that creating fact. */
  factId: string;
  /** The `l` of the latest revision. */
  lastL: string;
  /** Display hints from the signed `created_at` (spec 03 §6); never order. */
  createdAt: number;
  editedAt: number | null;
  confirmation: Confirmation;
  /** The owner's colour from the family record (spec 07 §8: a Family view shows each child in their colour). */
  ownerColour: string | null;
  can: Can;
}

export interface Revision {
  factId: string;
  l: string;
  createdAt: number;
  /** The device that signed it. */
  author: string;
  op: 'create' | 'edit';
  confirmation: Confirmation;
  /** The whole entry as it stood after this fact. */
  form: EntryForm;
}

export interface EntryDetail extends EntryRow {
  form: EntryForm;
  /** Oldest first, in `l` order; the last is the current form (spec 07 §6, 10 §1: revisions are shown as revisions). */
  revisions: Revision[];
  /** Guardians only: the concern note (spec 07 §8, 12 §6). */
  concernNote: string | null;
}

const MODES: readonly EntryMode[] = ['write', 'guided_tree', 'guided_ai'];

function mediaOf(x: unknown): MediaRef[] {
  if (!Array.isArray(x)) return [];
  const out: MediaRef[] = [];
  for (const m of x) {
    if (typeof m !== 'object' || m === null) continue;
    const r = m as Record<string, unknown>;
    if ((r.type !== 'photo' && r.type !== 'audio' && r.type !== 'video') || typeof r.media_id !== 'string' || typeof r.sha256 !== 'string' || typeof r.key !== 'string') continue;
    const ref: MediaRef = { mediaId: r.media_id, type: r.type, mime: str(r.mime), size: num(r.size) ?? 0, sha256: r.sha256, key: r.key };
    const w = num(r.width);
    const h = num(r.height);
    const d = num(r.duration_s);
    if (w !== undefined) ref.width = w;
    if (h !== undefined) ref.height = h;
    if (d !== undefined) ref.durationS = d;
    if (typeof r.transcript === 'string') ref.transcript = r.transcript;
    const p = r.poster;
    if (typeof p === 'object' && p !== null) {
      const pr = p as Record<string, unknown>;
      if (typeof pr.sha256 === 'string' && typeof pr.key === 'string') ref.poster = { sha256: pr.sha256, key: pr.key, mime: str(pr.mime) };
    }
    out.push(ref);
  }
  return out;
}

function turnsOf(x: unknown): Turn[] {
  if (!Array.isArray(x)) return [];
  const out: Turn[] = [];
  for (const t of x) {
    if (typeof t !== 'object' || t === null) continue;
    const r = t as Record<string, unknown>;
    if (r.from !== 'fathom' && r.from !== 'ai' && r.from !== 'person') continue;
    const turn: Turn = { from: r.from, text: str(r.text) };
    if (typeof r.node === 'string') turn.node = r.node;
    out.push(turn);
  }
  return out;
}

/** Read an entry's fields (spec 07 §4) from a lookup; shapes were already enforced by the core, this only narrows types. */
export function entryForm(get: (key: string) => unknown): EntryForm {
  const mode = get('mode');
  return {
    date: str(get('date')),
    mode: MODES.find((m) => m === mode) ?? 'write',
    text: str(get('text')),
    turns: turnsOf(get('turns')),
    title: optStr(get('title')),
    summary: optStr(get('summary')),
    media: mediaOf(get('media')),
    projectIds: strList(get('project_ids')),
    eventIds: strList(get('event_ids')),
  };
}

const formOfFields = (fields: Readonly<Record<string, unknown>>): EntryForm => entryForm((k) => (Object.prototype.hasOwnProperty.call(fields, k) ? fields[k] : undefined));

export function entryTitle(form: EntryForm): string {
  const t = form.title?.trim();
  if (t) return t;
  const line = form.text.split('\n').find((l) => l.trim() !== '');
  if (line) return line.trim();
  return form.turns.find((x) => x.from === 'person' && x.text.trim() !== '')?.text.trim().split('\n')[0] ?? '';
}

/** Entry ids with a living `entry.concern` fact (spec 07 §8): the concern lives in the child's keepers tier, readable by guardians only. */
const concernsOf = perSnapshot((snap) => {
  const m = new Map<string, string>();
  for (const c of liveItems(snap).get('entry.concern') ?? []) {
    const id = optStr(c.fields.entry);
    if (!id) continue;
    const key = itemKey(c.owner, id, 'entry');
    if (!m.has(key)) m.set(key, str(c.fields.note));
  }
  return m;
});

interface Built {
  rows: readonly EntryRow[];
  byKey: ReadonlyMap<string, EntryRow>;
  haystack: WeakMap<EntryRow, string>;
}

const builtMemo = new WeakMap<Snapshot, Map<string, Built>>();

/** Every entry row for a viewer, cached per snapshot and viewer so searching and filtering never rebuild them. */
function built(snap: Snapshot, viewer: string): Built {
  let perViewer = builtMemo.get(snap);
  if (!perViewer) builtMemo.set(snap, (perViewer = new Map()));
  const have = perViewer.get(viewer);
  if (have) return have;
  const people = peopleOf(snap);
  const isGuardian = people.get(viewer)?.role === 'guardian';
  const concerns = concernsOf(snap);
  const rows: EntryRow[] = [];
  for (const live of liveItems(snap).get('entry') ?? []) {
    const form = { ...formOfFields(live.fields), projectIds: liveLinks(snap, live.owner, strList(live.fields.project_ids)) };
    const standing = live.facts.filter((f) => f.content.op === 'create' || f.content.op === 'edit');
    const last = live.last;
    rows.push({
      id: live.id,
      owner: live.owner,
      date: form.date,
      mode: form.mode,
      title: entryTitle(form),
      media: form.media,
      projectIds: form.projectIds,
      concern: isGuardian && concerns.has(itemKey(live.owner, live.id, 'entry')),
      edited: standing.length > 1,
      l: live.first.l,
      factId: live.first.id,
      lastL: last.l,
      createdAt: live.first.createdAt,
      editedAt: standing.length > 1 ? last.createdAt : null,
      confirmation: confirmationOf(last),
      ownerColour: people.get(live.owner)?.colour ?? null,
      can: canOf(snap, viewer, { type: 'entry', id: live.id, owner: live.owner }),
    });
  }
  const b: Built = { rows, byKey: new Map(rows.map((r) => [`${r.owner}|${r.id}`, r])), haystack: new WeakMap() };
  perViewer.set(viewer, b);
  return b;
}

/** Lower-cased searchable text of an entry (spec 07 §8: text, turns, titles, transcripts), built once per row. */
function haystackOf(snap: Snapshot, b: Built, row: EntryRow): string {
  const have = b.haystack.get(row);
  if (have !== undefined) return have;
  const live = liveOf(snap, row.owner, row.id, 'entry');
  const form = live ? formOfFields(live.fields) : null;
  const parts = form ? [form.title ?? '', form.text, form.summary ?? '', ...form.turns.map((t) => t.text), ...form.media.map((m) => m.transcript ?? '')] : [row.title];
  const h = parts.join('\n').toLowerCase();
  b.haystack.set(row, h);
  return h;
}

/** Newest date first; inside a date, `l` newest first, ties by the creating event's id (spec 03 §6). */
const newestFirst = (a: EntryRow, c: EntryRow): number => (a.date === c.date ? byLDesc({ l: a.l, id: a.factId }, { l: c.l, id: c.factId }) : a.date < c.date ? 1 : -1);

export interface LogFilters {
  /** Entries linked to this project (spec 07 §8). */
  projectId?: string;
  mode?: EntryMode;
  hasMedia?: boolean;
}

/** One person's stream, or the guardian's Family view (spec 07 §8: every child's entries interleaved). */
export type LogScope = { person: string } | 'family';

export interface LogGroup {
  /** `YYYY-MM-DD`. */
  date: string;
  entries: EntryRow[];
}

/**
 * The log screen (spec 07 §8): newest first, grouped by the entry's `date`. Groups run newest date first; within a group the
 * order is `l`, newest first (spec 03 §6: never `created_at`). Search is case-insensitive and matches when every
 * space-separated term appears in the text, turns, title, summary or a transcript.
 */
export function logStream(snap: Snapshot, scope: LogScope, viewer: string, filters: LogFilters = {}, query = ''): LogGroup[] {
  const b = built(snap, viewer);
  const children = new Set(snap.ledger.record.children.map((c) => c.pubkey));
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t !== '');
  const picked = b.rows.filter((r) => {
    if (scope === 'family' ? !children.has(r.owner) : r.owner !== scope.person) return false;
    if (filters.projectId !== undefined && !r.projectIds.includes(filters.projectId)) return false;
    if (filters.mode !== undefined && r.mode !== filters.mode) return false;
    if (filters.hasMedia !== undefined && r.media.length > 0 !== filters.hasMedia) return false;
    if (terms.length > 0) {
      const h = haystackOf(snap, b, r);
      if (!terms.every((t) => h.includes(t))) return false;
    }
    return true;
  });
  // The row's creation `l` is its sort key; ids tie-break as in the core's fact order.
  const sorted = [...picked].sort(newestFirst);
  const groups: LogGroup[] = [];
  for (const r of sorted) {
    const g = groups[groups.length - 1];
    if (g && g.date === r.date) g.entries.push(r);
    else groups.push({ date: r.date, entries: [r] });
  }
  return groups;
}

/** One entry with its revisions in `l` order (spec 07 §6, 10 §1), or null if it is unknown, deleted or tombstoned. */
export function entryDetail(snap: Snapshot, owner: string, id: string, viewer: string): EntryDetail | null {
  const row = built(snap, viewer).byKey.get(`${owner}|${id}`);
  const live = liveOf(snap, owner, id, 'entry');
  if (!row || !live) return null;
  // Walk the standing facts, rebuilding the fields as the fold does: a create replaces them all, an edit merges `set` (null clears).
  const fields = new Map<string, unknown>();
  const revisions: Revision[] = [];
  const facts: LedgerFact[] = [...live.facts].sort(byL);
  for (const f of facts) {
    const op = f.content.op;
    if (op !== 'create' && op !== 'edit') continue;
    if (op === 'create') fields.clear();
    for (const [k, v] of Object.entries(f.content.set ?? {})) {
      if (v === null) fields.delete(k);
      else fields.set(k, v);
    }
    const form = entryForm((k) => fields.get(k));
    revisions.push({ factId: f.id, l: f.l, createdAt: f.createdAt, author: f.author, op, confirmation: confirmationOf(f), form: { ...form, projectIds: liveLinks(snap, owner, form.projectIds) } });
  }
  const form = { ...formOfFields(live.fields), projectIds: row.projectIds };
  return { ...row, form, revisions, concernNote: row.concern ? (concernsOf(snap).get(itemKey(owner, id, 'entry')) ?? null) : null };
}

/** The owner's entries that link to a project, newest first by date then `l` (spec 08 §2 project detail). */
export function linkedEntries(snap: Snapshot, owner: string, projectId: string, viewer: string): EntryRow[] {
  return built(snap, viewer)
    .rows.filter((r) => r.owner === owner && r.projectIds.includes(projectId))
    .sort(newestFirst);
}
