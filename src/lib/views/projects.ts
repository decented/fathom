import type { LedgerFact, Snapshot } from '../core';
import { type Can, canOf } from './authority';
import { type EntryRow, linkedEntries } from './entries';
import { openTodosOfProject, type TodoRow } from './todos';
import { byL, type Confirmation, confirmationOf, type Deadline, deadlineKey, deadlineOf, liveItems, liveOf, optStr, perSnapshot, str, strList } from './shared';

// Projects (spec 08 §2). Pure; memoised per snapshot.

export type ProjectStatus = 'active' | 'done' | 'archived';

export interface ProjectRow {
  id: string;
  owner: string;
  title: string;
  description: string | null;
  deadline: Deadline;
  status: ProjectStatus;
  shared: boolean;
  /** Entries of the owner that link to it (spec 08 §2 card). */
  linkedEntries: number;
  openTodos: number;
  /** `l` of the most recent fact touching the project, its to-dos or its linked entries; and that fact's signed time (display only). */
  lastActivityL: string;
  /** The event id of that fact: the tie-break when two activities share an `l` (spec 03 §6). */
  lastActivityFactId: string;
  lastActivityAt: number;
  l: string;
  confirmation: Confirmation;
  can: Can;
}

export interface ProjectDetail {
  project: ProjectRow;
  /** Open to-dos, nearest deadline first (spec 08 §2: "a record of work, not a task board"). */
  openTodos: TodoRow[];
  /** Linked entries, newest first: by the entry's date, then `l` (spec 07 §8). */
  entries: EntryRow[];
}

interface Activity {
  linked: string[];
  openTodos: number;
  last: LedgerFact | null;
}

/** For each project (by `owner|id`): linked entry ids, open to-do count and the latest fact of any of them. One pass over the snapshot. */
const activityOf = perSnapshot((snap) => {
  const m = new Map<string, Activity>();
  const get = (owner: string, id: string): Activity => {
    const k = `${owner}|${id}`;
    let a = m.get(k);
    if (!a) m.set(k, (a = { linked: [], openTodos: 0, last: null }));
    return a;
  };
  const touch = (a: Activity, f: LedgerFact): void => {
    if (!a.last || byL(a.last, f) < 0) a.last = f;
  };
  for (const p of liveItems(snap).get('project') ?? []) for (const f of p.facts) touch(get(p.owner, p.id), f);
  for (const e of liveItems(snap).get('entry') ?? []) {
    for (const pid of strList(e.fields.project_ids)) {
      const a = get(e.owner, pid);
      a.linked.push(e.id);
      for (const f of e.facts) touch(a, f);
    }
  }
  for (const t of liveItems(snap).get('todo') ?? []) {
    const pid = optStr(t.fields.project_id);
    if (!pid) continue;
    const a = get(t.owner, pid);
    if (!t.item.result.state!.done) a.openTodos++;
    for (const f of t.facts) touch(a, f);
  }
  return m;
});

const STATUS_RANK: Record<ProjectStatus, number> = { active: 0, done: 1, archived: 2 };
const statusOf = (x: unknown): ProjectStatus => (x === 'done' || x === 'archived' ? x : 'active');

function rowOf(snap: Snapshot, viewer: string, owner: string, id: string): ProjectRow | null {
  const live = liveOf(snap, owner, id, 'project');
  if (!live) return null;
  const act = activityOf(snap).get(`${owner}|${id}`);
  const last = act?.last ?? live.last;
  return {
    id,
    owner,
    title: str(live.fields.title),
    description: optStr(live.fields.description),
    deadline: deadlineOf(live.fields.deadline),
    status: statusOf(live.fields.status),
    shared: live.fields.shared === true,
    linkedEntries: act?.linked.length ?? 0,
    openTodos: act?.openTodos ?? 0,
    lastActivityL: last.l,
    lastActivityFactId: last.id,
    lastActivityAt: last.createdAt,
    l: live.first.l,
    confirmation: confirmationOf(live.last),
    can: canOf(snap, viewer, { type: 'project', id, owner }),
  };
}

/** The 08 §2 order, shared by every project list: active first (nearest deadline, then most recent activity), then done, then archived. */
function inListOrder(rows: ProjectRow[], tz: string): ProjectRow[] {
  const recent = (a: ProjectRow, b: ProjectRow) => byL({ l: b.lastActivityL, id: b.lastActivityFactId }, { l: a.lastActivityL, id: a.lastActivityFactId });
  return rows.sort((a, b) => {
    if (a.status !== b.status) return STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (a.status === 'active') {
      const ka = deadlineKey(a.deadline, tz);
      const kb = deadlineKey(b.deadline, tz);
      if (ka !== kb) return ka < kb ? -1 : 1;
    }
    return recent(a, b);
  });
}

/**
 * One person's project list in the 08 §2 order: active first (nearest deadline first, then most recent activity), then done,
 * then archived (each by most recent activity). Recency is the activity's `l`, never a time.
 */
export function projects(snap: Snapshot, owner: string, viewer: string, tz = 'UTC'): ProjectRow[] {
  const rows: ProjectRow[] = [];
  for (const live of liveItems(snap).get('project') ?? []) {
    if (live.owner !== owner) continue;
    const r = rowOf(snap, viewer, owner, live.id);
    if (r) rows.push(r);
  }
  return inListOrder(rows, tz);
}

/**
 * The "Shared with you" list on Plan (spec 08 §4, 15 §1): the projects other people hold with `shared: true` that this snapshot can read,
 * none of the viewer's own, in the same order as `projects`. Status is not a filter: done and archived rows are listed after the active ones.
 */
export function sharedWithYou(snap: Snapshot, viewer: string, tz = 'UTC'): ProjectRow[] {
  const rows: ProjectRow[] = [];
  for (const live of liveItems(snap).get('project') ?? []) {
    if (live.owner === viewer || live.fields.shared !== true) continue;
    const r = rowOf(snap, viewer, live.owner, live.id);
    if (r) rows.push(r);
  }
  return inListOrder(rows, tz);
}

/** The project screen (spec 08 §2): the project, its open to-dos and its linked entries, or null if unknown or deleted. */
export function projectDetail(snap: Snapshot, owner: string, id: string, viewer: string, tz = 'UTC'): ProjectDetail | null {
  const project = rowOf(snap, viewer, owner, id);
  if (!project) return null;
  return { project, openTodos: openTodosOfProject(snap, owner, id, viewer, tz), entries: linkedEntries(snap, owner, id, viewer) };
}
