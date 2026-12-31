import { type FactType, itemKey, MAX_CONTENT_CHARS, newId, type Rng, type SaveRequest, type Snapshot, type TierName } from '../../core';
import { purgeIds } from '../../core/model/dropped';
import { keptRequests } from '../../core/model/kept';
import type { LedgerFact } from '../../core/model/ledger';

// What the entry editor saves (spec 07 §3, §4, §6; 08 §4; 06 §4). Pure: it builds the `SaveRequest`s, the screen hands them to
// `Fathom.saveMany`. An entry's blobs travel on its request, so they are stored in the same commit as the fact that cites them (05 §5).

export interface EntryValues {
  /** `YYYY-MM-DD` (spec 07 §2: today by default, any earlier date allowed). */
  date: string;
  title: string;
  text: string;
  summary?: string;
  /** Media references as they will be saved (06 §4 shape, snake_case). */
  media: readonly unknown[];
  /** Existing projects the entry links to. */
  projectIds: readonly string[];
  /** Guided entries preserve their exact questions and answers (spec 07 §4, 11 §5). */
  mode?: 'write' | 'guided_tree' | 'guided_ai';
  turns?: readonly { from: 'fathom' | 'ai' | 'person'; text: string; node?: string }[];
  eventIds?: readonly string[];
}

export interface NewProject {
  id: string;
  title: string;
}

export interface Blob {
  sha256: string;
  bytes: Uint8Array;
}

/** Spec 06 §4 entry row: title is 1-80 characters. */
export const TITLE_MAX = 80;

const isChild = (snap: Snapshot, owner: string): boolean => snap.ledger.record.children.some((c) => c.pubkey === owner);

/**
 * The tier an entry lives in (spec 08 §4, 06 §4 entry row): a child's `own`; an adult's `private`, or `family` when it links to a
 * project the adult has shared ("an entry linked to both a shared and a private project lives under `family`"), unless the person keeps it private (`editEntryRequests`).
 */
export function entryTier(snap: Snapshot, owner: string, sharedProjectLinked: boolean): TierName {
  if (isChild(snap, owner)) return 'own';
  return sharedProjectLinked ? 'family' : 'private';
}

/** The tier a project is created in: as an entry, not shared (spec 08 §4: private by default). */
export const projectTier = (snap: Snapshot, owner: string): TierName => (isChild(snap, owner) ? 'own' : 'private');

/** The tier of an entry's latest accepted create (spec 05 §7, 06 §4 purge row), or null if the item is unknown. */
export function currentTier(snap: Snapshot, owner: string, id: string): TierName | null {
  const state = snap.model.items.get(itemKey(owner, id, 'entry'))?.result.state;
  if (!state || state.tombstoned) return null;
  for (let i = state.factIds.length - 1; i >= 0; i--) {
    const f = snap.ledger.facts.get(state.factIds[i]!);
    if (f && f.content.op === 'create') return f.tierName;
  }
  return null;
}

/** The entry's fields as folded, raw (media references verbatim, which the view model does not keep), or null when unknown or deleted. */
export function rawFields(snap: Snapshot, owner: string, id: string): Readonly<Record<string, unknown>> | null {
  const state = snap.model.items.get(itemKey(owner, id, 'entry'))?.result.state;
  return state && !state.tombstoned ? state.fields : null;
}

const projectCreate = (p: NewProject, owner: string): SaveRequest['content'] => ({
  type: 'project',
  item: p.id,
  op: 'create',
  // Spec 08 §2 / 06 §4 project row: title, owner, status and deadline are required; `shared` is left out (private; and refused in a child's vault).
  set: { title: p.title, owner, status: 'active', deadline: { kind: 'none' } },
});

/** The `set` of a new entry (spec 07 §4); empty optional fields are left out, never `null` (06 §4: null in a create is refused). */
export function entrySet(v: EntryValues): Record<string, unknown> {
  const set: Record<string, unknown> = { date: v.date, mode: v.mode ?? 'write' };
  if (v.mode === 'guided_ai' && v.summary) set.summary=v.summary;
  if (v.turns && v.turns.length > 0) set.turns = [...v.turns];
  if (v.eventIds && v.eventIds.length > 0) set.event_ids = [...v.eventIds];
  if (v.text !== '') set.text = v.text;
  const title = v.title.trim();
  if (title !== '') set.title = title;
  if (v.media.length > 0) set.media = [...v.media];
  if (v.projectIds.length > 0) set.project_ids = [...v.projectIds];
  return set;
}

/**
 * A new entry, with any new projects it links to (spec 07 §3 "Save writes the entry fact and any ... "; 08 §2). The projects come
 * first, in one `saveMany`, so the entry never names a project that does not exist. The blobs ride on the entry's request.
 */
export function newEntryRequests(args: { snap: Snapshot; owner: string; id: string; values: EntryValues; blobs: readonly Blob[]; newProjects: readonly NewProject[]; sharedProjectLinked: boolean }): SaveRequest[] {
  const { snap, owner, id, values, blobs, newProjects } = args;
  const ptier = projectTier(snap, owner);
  const reqs: SaveRequest[] = newProjects.map((p) => ({ vaultOwner: owner, tierName: ptier, content: projectCreate(p, owner) }));
  const projectIds = [...values.projectIds, ...newProjects.map((p) => p.id)];
  reqs.push({
    vaultOwner: owner,
    tierName: entryTier(snap, owner, args.sharedProjectLinked),
    content: { type: 'entry', item: id, op: 'create', set: entrySet({ ...values, projectIds }) },
    ...(blobs.length > 0 ? { blobs: blobs.map((b) => ({ sha256: b.sha256, bytes: b.bytes })) } : {}),
  });
  return reqs;
}

/** Spec 06 §4 purge row: `ids` holds at most 500 event ids (about 33 KB of JSON, far under the size cap). */
export const PURGE_IDS_MAX = 500;

/** What a move's purge names (core/model/dropped.ts), as purge requests of at most `PURGE_IDS_MAX` ids each (spec 06 §4 purge row), in the new tier. */
export function purgeRequests(snap: Snapshot, owner: string, id: string, type: FactType, tier: TierName, rng: Rng, ending?: readonly LedgerFact[]): SaveRequest[] {
  const old = purgeIds(snap, owner, id, type, ending);
  const out: SaveRequest[] = [];
  for (let i = 0; i < old.length; i += PURGE_IDS_MAX)
    out.push({ vaultOwner: owner, tierName: tier, content: { type: 'purge', item: newId(rng), op: 'create', set: { item: id, ids: old.slice(i, i + PURGE_IDS_MAX) } } });
  return out;
}

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What an edit form opened with: a save writes only the fields the person changed from these, so a change made on another device meanwhile is never put back (R9-01). */
export type EntryBase = Pick<EntryValues, 'date' | 'title' | 'text' | 'media' | 'projectIds' | 'turns'>;

/**
 * Edits an entry (spec 07 §6: the owner, at any time; an edit is a new fact). Only the changed keys go in `set`, and `null` clears
 * an optional one. When the new links change the tier (an adult's entry now linked to a shared project, or no longer), the entry is
 * moved the way 08 §4 moves a shared project's items (the links it will have decide: the form's if the person changed them, else the entry's now): a fresh `create` under the new tier with the current fields, then a `purge` of its
 * old events, in one write. A private entry is never moved to the family but by a link to a shared project that it hasn't yet, and not even then with `keepPrivate`: it is then a private entry in a shared project. Returns no requests when nothing changed. With `base` (the values the form opened with, R9-01) a field counts as
 * changed only when it differs from `base` as well as from the entry now, so what another device changed meanwhile stays.
 */
export function editEntryRequests(args: {
  snap: Snapshot;
  owner: string;
  id: string;
  values: EntryValues;
  blobs: readonly Blob[];
  newProjects: readonly NewProject[];
  /** Whether a project is shared (its items go in the family tier, 08 §4). */
  isShared: (projectId: string) => boolean;
  base?: EntryBase;
  keepPrivate?: boolean;
  rng: Rng;
}): SaveRequest[] {
  const { snap, owner, id, values, blobs, newProjects, rng, base } = args;
  const raw = rawFields(snap, owner, id);
  const was = currentTier(snap, owner, id);
  if (raw === null || was === null) return [];
  const ptier = projectTier(snap, owner);
  const projectReqs: SaveRequest[] = newProjects.map((p) => ({ vaultOwner: owner, tierName: ptier, content: projectCreate(p, owner) }));
  const projectIds = [...values.projectIds, ...newProjects.map((p) => p.id)];
  const attach = blobs.length > 0 ? { blobs: blobs.map((b) => ({ sha256: b.sha256, bytes: b.bytes })) } : {};

  const rawText = typeof raw.text === 'string' ? raw.text : '';
  const rawTitle = typeof raw.title === 'string' ? raw.title : '';
  const title = values.title.trim();
  const rawMedia = Array.isArray(raw.media) ? raw.media : [];
  const rawProjects = Array.isArray(raw.project_ids) ? raw.project_ids : [];
  const rawTurns = Array.isArray(raw.turns) ? raw.turns : [];
  const turns = values.turns;
  const changed = {
    turns: turns !== undefined && !sameList(turns, rawTurns) && (base === undefined || !sameList(turns, base.turns ?? [])),
    date: values.date !== raw.date && (base === undefined || values.date !== base.date),
    text: values.text !== rawText && (base === undefined || values.text !== base.text),
    title: title !== rawTitle && (base === undefined || title !== base.title.trim()),
    media: !sameList(values.media, rawMedia) && (base === undefined || !sameList(values.media, base.media)),
    projects: !sameList(projectIds, rawProjects) && (base === undefined || !sameList(projectIds, base.projectIds)),
  };
  // The tier follows the links the entry will have (review V-ui): the form's when the person changed them, otherwise the entry's as it is now, as to-dos and
  // projects do, so a link changed on another device never leaves the tier and the links disagreeing.
  const links = changed.projects ? projectIds : rawProjects.filter((value): value is string => typeof value === 'string');
  const follows = entryTier(snap, owner, links.some((value) => args.isShared(value))), linked = links.some((value) => !rawProjects.includes(value) && args.isShared(value));
  const next = was === 'private' && follows === 'family' && (!linked || args.keepPrivate) ? was : follows;

  if (next !== was) {
    // Move: every current field carries over (turns, summary and so on), the changed ones replaced, cleared ones left out (never null).
    const full: Record<string, unknown> = { ...raw };
    if (changed.date) full.date = values.date;
    if (changed.turns && turns !== undefined) full.turns = [...turns];
    if (changed.text) {
      if (values.text !== '') full.text = values.text;
      else delete full.text;
    }
    if (changed.title) {
      if (title !== '') full.title = title;
      else delete full.title;
    }
    if (changed.media) {
      if (values.media.length > 0) full.media = [...values.media];
      else delete full.media;
    }
    if (changed.projects) {
      if (projectIds.length > 0) full.project_ids = projectIds;
      else delete full.project_ids;
    }
    // Every fact of the old version is purged (review L5): a purge names at most PURGE_IDS_MAX ids (06 §4), so a long history takes several, one saveMany.
    const purges = purgeRequests(snap, owner, id, 'entry', next, rng);
    return [...projectReqs, ...keptRequests(snap, owner, id, 'entry'), { vaultOwner: owner, tierName: next, content: { type: 'entry', item: id, op: 'create', set: full }, ...attach }, ...purges];
  }

  const set: Record<string, unknown> = {};
  if (changed.turns && turns !== undefined) set.turns = [...turns];
  if (changed.date) set.date = values.date;
  if (changed.text) set.text = values.text;
  if (changed.title) set.title = title === '' ? null : title;
  if (changed.media) set.media = [...values.media];
  if (changed.projects) set.project_ids = projectIds;
  if (Object.keys(set).length === 0 && projectReqs.length === 0) return [];
  return [...projectReqs, { vaultOwner: owner, tierName: was, content: { type: 'entry', item: id, op: 'edit', set }, ...attach }];
}

/** True when the entry is unknown or deleted: an edit of it has nothing to write to (R9-03). */
export const entryGone = (snap: Snapshot, owner: string, id: string): boolean => rawFields(snap, owner, id) === null || currentTier(snap, owner, id) === null;

/** A request to delete an entry: the tombstone (spec 05 §7, 07 §6), in the entry's own tier. */
export function deleteEntryRequest(snap: Snapshot, owner: string, id: string): SaveRequest | null {
  const tier = currentTier(snap, owner, id);
  return tier === null ? null : { vaultOwner: owner, tierName: tier, content: { type: 'entry', item: id, op: 'tombstone' } };
}

const SEAL_OVERHEAD = 400;

/** The UTF-8 length of a string, without allocating it. */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** A fraction of the cap at which the editor warns before saving (spec 06 §4 size cap; Task 1 as-built). */
export const SIZE_WARN_FRACTION = 0.8;

/**
 * Roughly how many characters the sealed fact will have (spec 06 §4: base64 of the encrypted JSON, a little over 4/3 of its UTF-8 bytes).
 * Used to warn before the cap; the save itself is still checked by the core, which answers `fact-too-large`.
 */
export function estimateSealedSize(values: EntryValues): number {
  const json = JSON.stringify(entrySet(values));
  return Math.ceil((utf8Length(json) + SEAL_OVERHEAD) / 3) * 4;
}

export const nearCap = (values: EntryValues): boolean => estimateSealedSize(values) > MAX_CONTENT_CHARS * SIZE_WARN_FRACTION;
