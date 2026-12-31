import { type FactType, itemKey, type Rng, type SaveRequest, type Snapshot, type TierName } from '../../core';
import { shownFacts } from '../../core/model/dropped';
import { keptRequests } from '../../core/model/kept';
import type { LedgerFact } from '../../core/model/ledger';
import { type Deadline, projectMoments, STATUS_AT_MAX } from '../../views';
import { entryTier, projectTier, purgeRequests } from '../log/requests';

// What the Plan screens save (spec 08 §2-§4, 06 §4). Pure: these build the `SaveRequest`s, the screens hand them to `Fathom.save` / `saveMany`.
// An item's tier is that of its latest accepted create (05 §7); a change of tier is a re-issue `create` plus a `purge` of the old events (08 §4).

export type ProjectStatus = 'active' | 'done' | 'archived';

export interface ProjectValues {
  title: string;
  description: string;
  deadline: Deadline;
}

export interface TodoValues {
  title: string;
  notes: string;
  /** `''` for none. */
  projectId: string;
  deadline: Deadline;
}

/** Spec 06 §4 field limits (project `title` 1-120, todo `title` 1-200, `description` / `notes` up to 10,000). */
export const PROJECT_TITLE_MAX = 120;
export const TODO_TITLE_MAX = 200;
export const NOTES_MAX = 10_000;

const isChild = (snap: Snapshot, owner: string): boolean => snap.ledger.record.children.some((c) => c.pubkey === owner);

const stateOf = (snap: Snapshot, owner: string, id: string, type: FactType) => {
  const state = snap.model.items.get(itemKey(owner, id, type))?.result.state;
  return state && !state.tombstoned ? state : null;
};

/** The tier of an item's latest accepted create (spec 05 §7, 06 §4 purge row), or null if it is unknown or deleted. */
export function tierOf(snap: Snapshot, owner: string, id: string, type: FactType): TierName | null {
  const state = stateOf(snap, owner, id, type);
  if (!state) return null;
  for (let i = state.factIds.length - 1; i >= 0; i--) {
    const f = snap.ledger.facts.get(state.factIds[i]!);
    if (f && f.content.op === 'create') return f.tierName;
  }
  return null;
}

/** An item's folded fields without cleared (null) keys: what a re-issue `create` starts from (Task 1 as-built: never `null` in a create). */
function currentFields(snap: Snapshot, owner: string, id: string, type: FactType): Record<string, unknown> | null {
  const state = stateOf(snap, owner, id, type);
  if (!state) return null;
  return Object.fromEntries(Object.entries(state.fields).filter(([, v]) => v !== null && v !== undefined));
}

/** The deadline as stored (spec 08 §1 / 06 §4): `{ kind: 'none' }`, or kind and date with an optional time. */
export function deadlineJson(d: Deadline): Record<string, unknown> {
  if (d.kind === 'none') return { kind: 'none' };
  return { kind: d.kind, date: d.date, ...(d.time !== undefined && d.time !== '' ? { time: d.time } : {}), ...(d.tz !== undefined ? { tz: d.tz } : {}) };
}

const sameDeadline = (a: unknown, b: Deadline): boolean => JSON.stringify(deadlineKeys(a)) === JSON.stringify(deadlineKeys(deadlineJson(b)));
function deadlineKeys(x: unknown): unknown[] {
  const d = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
  return d.kind === 'hard' || d.kind === 'soft' ? [d.kind, d.date, d.time ?? null, d.tz ?? null] : ['none'];
}

// ---- projects ------------------------------------------------------------------------------------------------------------------

/** Whether a project is shared (spec 08 §4): only an adult's can be; a child's vault refuses `shared` whatever its value (06 §4). */
const projectShared = (snap: Snapshot, owner: string, id: string): boolean => currentFields(snap, owner, id, 'project')?.shared === true;

/** The tier of a project: a child's `own`; an adult's `private`, or `family` once shared (spec 08 §4). */
const projectTierFor = (snap: Snapshot, owner: string, shared: boolean): TierName => (shared && !isChild(snap, owner) ? 'family' : projectTier(snap, owner));

/** The tier of a to-do (spec 08 §4): a child's `own`; an adult's `family` when its project is shared, else `private`. */
export function todoTier(snap: Snapshot, owner: string, projectId: string): TierName {
  if (isChild(snap, owner)) return 'own';
  return projectId !== '' && projectShared(snap, owner, projectId) ? 'family' : 'private';
}

/** A new project (spec 08 §2; Task 1 as-built: `shared` is left out for a child and whenever it is not set; no `null`s in a create). */
export function newProjectRequest(snap: Snapshot, owner: string, id: string, v: ProjectValues, shared: boolean): SaveRequest {
  const share = shared && !isChild(snap, owner);
  const set: Record<string, unknown> = { title: v.title.trim(), owner, status: 'active', deadline: deadlineJson(v.deadline) };
  if (v.description.trim() !== '') set.description = v.description;
  if (share) set.shared = true;
  return { vaultOwner: owner, tierName: projectTierFor(snap, owner, share), content: { type: 'project', item: id, op: 'create', set } };
}

/** `started_at` and `status_at` for a re-issued project `create`: the project's moments as the facts it shows give them (06 §3), so that no time of a change left out of it goes along (none for a project that is not known). */
function projectTimes(snap: Snapshot, owner: string, id: string): Record<string, unknown> {
  const moments = projectMoments(shownFacts(snap, owner, id, 'project'));
  const start = moments.find((m) => m.event === 'started');
  if (!start) return {};
  // The newest `STATUS_AT_MAX` only: a project toggled many times must still be shareable, and the timeline reads no more than that.
  const later = moments.flatMap((m) => (m.event === 'started' ? [] : [{ status: m.event, at: m.at }])).slice(-STATUS_AT_MAX);
  return { started_at: start.at, ...(later.length > 0 ? { status_at: later } : {}) };
}

/**
 * Moves an item to `tier` (spec 08 §4, 07 §6): a fresh `create` with its current fields (`changes` laid over them, `undefined` removing a
 * key), then a `purge` of its old events. A project's re-issue carries its start and status times (`started_at`, `status_at`). A to-do's done state lives in its `tick` fact, which the purge removes, so a done to-do gets a fresh
 * `tick` (same cites, `at` = the original's time) after the create (spec 08 §4). A move out of the family tier first keeps, in private, what only a share that lost to another device's held (05 §7).
 * `ending` is what it ends beside what the item shows, when it isn't what a move out of the present tier ends (stop-sharing.ts).
 */
export function moveRequests(snap: Snapshot, owner: string, id: string, type: FactType, tier: TierName, changes: Record<string, unknown>, rng: Rng, ending?: readonly LedgerFact[]): SaveRequest[] {
  const fields = currentFields(snap, owner, id, type);
  const state = stateOf(snap, owner, id, type);
  if (fields === null || state === null) return [];
  // A project's start and status times live in its create and edit facts, which the purge removes: the re-issue carries them, as a
  // moved tick carries `at`, so the timeline keeps the original dates (spec 06 §4 project row, 08 §4, 10 §1).
  const times = type === 'project' ? projectTimes(snap, owner, id) : {};
  const full: Record<string, unknown> = { ...fields, ...times };
  if (type === 'project' && !('status_at' in times)) delete full.status_at;
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined || v === null) delete full[k];
    else full[k] = v;
  }
  const reqs: SaveRequest[] = [...keptRequests(snap, owner, id, type, ending), { vaultOwner: owner, tierName: tier, content: { type, item: id, op: 'create', set: full } }];
  if (type === 'todo' && state.done) {
    // The fresh tick is signed now and carries the original's time in `at`, so the done window and the timeline date don't move; never a backdated `created_at` (spec 06 §4, 08 §4).
    const original = [...state.factIds].reverse().map((f) => snap.ledger.facts.get(f)).find((f) => f?.content.op === 'tick');
    reqs.push({
      vaultOwner: owner,
      tierName: tier,
      content: { type, item: id, op: 'tick', ...(state.doneCites.length > 0 ? { cites: [...state.doneCites] } : {}), ...(original ? { at: original.content.at ?? original.createdAt } : {}) },
    });
  }
  return [...reqs, ...purgeRequests(snap, owner, id, type, tier, rng, ending)];
}

/** The live items of `owner` of a type (a tombstoned one is gone), as ids with their folded fields. */
function itemsOf(snap: Snapshot, owner: string, type: FactType): { id: string; fields: Readonly<Record<string, unknown>> }[] {
  const out: { id: string; fields: Readonly<Record<string, unknown>> }[] = [];
  for (const it of snap.model.items.values()) {
    const state = it.result.state;
    if (it.vaultOwner === owner && it.type === type && state && !state.tombstoned) out.push({ id: it.item, fields: state.fields });
  }
  return out;
}

const idList = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);

/**
 * Shares or unshares a project (spec 08 §4): the project, all its to-dos (done ones too) and all the entries linked to it each move to the
 * new tier by re-issue and purge, in one write. An entry still linked to another shared project stays where it is: under `family`, or private
 * when the person kept it so, because taking a project back never gives anybody anything. `changes` are the
 * project's own edited fields, laid over its current ones in the same re-issue.
 */
function shareRequests(snap: Snapshot, owner: string, id: string, share: boolean, changes: Record<string, unknown>, rng: Rng): SaveRequest[] {
  const tier: TierName = share ? 'family' : 'private';
  const reqs = moveRequests(snap, owner, id, 'project', tier, { ...changes, shared: share ? true : undefined }, rng);
  if (reqs.length === 0) return [];
  for (const todo of itemsOf(snap, owner, 'todo'))
    if (todo.fields.project_id === id && tierOf(snap, owner, todo.id, 'todo') !== tier) reqs.push(...moveRequests(snap, owner, todo.id, 'todo', tier, {}, rng));
  for (const entry of itemsOf(snap, owner, 'entry')) {
    const links = idList(entry.fields.project_ids);
    if (!links.includes(id)) continue;
    const sharedLinked = share || links.some((pid) => pid !== id && projectShared(snap, owner, pid));
    const target = entryTier(snap, owner, sharedLinked);
    if (tierOf(snap, owner, entry.id, 'entry') !== target && (share || target === 'private')) reqs.push(...moveRequests(snap, owner, entry.id, 'entry', target, {}, rng));
  }
  return reqs;
}

/**
 * Edits a project (spec 08 §2: the owner, and a child's guardians). Only the changed keys go in `set`, `null` clears the description. When
 * `shared` changes (an adult's only) it is the sharing move of 08 §4 instead, with the edited fields in the re-issue. No requests when nothing changed.
 * With `base` (the values the form opened with, R9-01) a field counts as changed only when it differs from `base` as well as from the project now.
 */
export function editProjectRequests(args: { snap: Snapshot; owner: string; id: string; values: ProjectValues; shared: boolean; base?: ProjectValues & { shared: boolean }; rng: Rng }): SaveRequest[] {
  const { snap, owner, id, values, rng, base } = args;
  const raw = currentFields(snap, owner, id, 'project');
  const was = tierOf(snap, owner, id, 'project');
  if (raw === null || was === null) return [];
  const asked = args.shared && !isChild(snap, owner);
  const share = base !== undefined && asked === (base.shared && !isChild(snap, owner)) ? raw.shared === true : asked;
  const changes: Record<string, unknown> = {};
  const title = values.title.trim();
  if (title !== raw.title && (base === undefined || title !== base.title.trim())) changes.title = title;
  const wasDescription = typeof raw.description === 'string' ? raw.description : '';
  if (values.description !== wasDescription && (base === undefined || values.description !== base.description)) changes.description = values.description.trim() === '' ? null : values.description;
  if (!sameDeadline(raw.deadline, values.deadline) && (base === undefined || !sameDeadline(deadlineJson(base.deadline), values.deadline))) changes.deadline = deadlineJson(values.deadline);
  if (share !== (raw.shared === true)) return shareRequests(snap, owner, id, share, changes, rng);
  if (Object.keys(changes).length === 0) return [];
  return [{ vaultOwner: owner, tierName: was, content: { type: 'project', item: id, op: 'edit', set: changes } }];
}

/** Marks a project done or archived, or reopens it (spec 08 §2). Null when it is already so. */
export function projectStatusRequest(snap: Snapshot, owner: string, id: string, status: ProjectStatus): SaveRequest | null {
  const raw = currentFields(snap, owner, id, 'project');
  const tier = tierOf(snap, owner, id, 'project');
  if (raw === null || tier === null || raw.status === status) return null;
  return { vaultOwner: owner, tierName: tier, content: { type: 'project', item: id, op: 'edit', set: { status } } };
}

/** Deletes a project or a to-do: the tombstone in the item's own tier (spec 05 §7). Linked entries and to-dos lose the link; nothing else goes (08 §2). */
export function deleteItemRequest(snap: Snapshot, owner: string, id: string, type: 'project' | 'todo'): SaveRequest | null {
  const tier = tierOf(snap, owner, id, type);
  return tier === null ? null : { vaultOwner: owner, tierName: tier, content: { type, item: id, op: 'tombstone' } };
}

// ---- to-dos --------------------------------------------------------------------------------------------------------------------

/** A new to-do (spec 08 §3): for the owner, or by a guardian for a child. Notes and the project link are left out when empty. */
export function newTodoRequest(snap: Snapshot, owner: string, id: string, v: TodoValues): SaveRequest {
  const set: Record<string, unknown> = { title: v.title.trim(), owner, deadline: deadlineJson(v.deadline) };
  if (v.notes.trim() !== '') set.notes = v.notes;
  if (v.projectId !== '') set.project_id = v.projectId;
  return { vaultOwner: owner, tierName: todoTier(snap, owner, v.projectId), content: { type: 'todo', item: id, op: 'create', set } };
}

/**
 * Edits a to-do. Only the changed keys go in `set`, `null` clears the notes and the project link. Linking it to, or away from, a shared
 * project changes its tier, which is a move (08 §4). A private one in a project that is shared stays private through every other edit, and through the linking too with `keepPrivate`. No requests when nothing changed. With `base` (the values the form opened with, R9-01) a
 * field counts as changed only when it differs from `base` as well as from the to-do now.
 */
export function editTodoRequests(args: { snap: Snapshot; owner: string; id: string; values: TodoValues; base?: TodoValues; keepPrivate?: boolean; rng: Rng }): SaveRequest[] {
  const { snap, owner, id, values, rng, base } = args;
  const raw = currentFields(snap, owner, id, 'todo');
  const was = tierOf(snap, owner, id, 'todo');
  if (raw === null || was === null) return [];
  const changes: Record<string, unknown> = {};
  const title = values.title.trim();
  if (title !== raw.title && (base === undefined || title !== base.title.trim())) changes.title = title;
  const wasNotes = typeof raw.notes === 'string' ? raw.notes : '';
  if (values.notes !== wasNotes && (base === undefined || values.notes !== base.notes)) changes.notes = values.notes.trim() === '' ? null : values.notes;
  const wasProject = typeof raw.project_id === 'string' ? raw.project_id : '';
  const projectChanged = values.projectId !== wasProject && (base === undefined || values.projectId !== base.projectId);
  if (projectChanged) changes.project_id = values.projectId === '' ? null : values.projectId;
  if (!sameDeadline(raw.deadline, values.deadline) && (base === undefined || !sameDeadline(deadlineJson(base.deadline), values.deadline))) changes.deadline = deadlineJson(values.deadline);
  if (Object.keys(changes).length === 0) return [];
  const follows = todoTier(snap, owner, projectChanged ? values.projectId : wasProject);
  const next = was === 'private' && follows === 'family' && (!projectChanged || args.keepPrivate) ? was : follows;
  if (next !== was) return moveRequests(snap, owner, id, 'todo', next, changes, rng);
  return [{ vaultOwner: owner, tierName: was, content: { type: 'todo', item: id, op: 'edit', set: changes } }];
}

/** Ticks or unticks a to-do (spec 08 §3: the owner only; the later of the two wins). Null for an unknown to-do. */
export function tickRequest(snap: Snapshot, owner: string, id: string, op: 'tick' | 'untick'): SaveRequest | null {
  const tier = tierOf(snap, owner, id, 'todo');
  return tier === null ? null : { vaultOwner: owner, tierName: tier, content: { type: 'todo', item: id, op } };
}
