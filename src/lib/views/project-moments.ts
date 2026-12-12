import type { LedgerFact } from '../core';
import { str } from './shared';

// When a project was started, marked done and archived (spec 10 §1, 08 §4). Pure. A project's own `create` and `edit` facts give
// the times by their signed `created_at`; a re-issued `create` (a share or unshare moves the project, 08 §4, and purges its old events)
// carries the times the purge removed: `started_at` (the original start) and `status_at` (its earlier done and archived times), as a
// re-issued tick carries `at`. The keys are advisory (06 §4): no fact is refused for them, so this reads them on a `create` only, takes the
// earlier of each time and that fact's own `created_at`, and ignores a malformed one.

export type ProjectEvent = 'started' | 'done' | 'archived';

export interface ProjectMoment {
  event: ProjectEvent;
  /** Seconds: the carried time, or the fact's own `created_at`. */
  at: number;
  /** The fact the moment stands for. */
  fact: LedgerFact;
}

/** Most `status_at` entries read from one create (a share writes at most this many, newest last). */
export const STATUS_AT_MAX = 100;

/** A carried time: a whole number of seconds above zero, else it is ignored. Never later than the carrying fact's own `created_at` (the keys are advisory: no fact is refused for them, 06 §4). */
function carriedTime(x: unknown, createdAt: number): number | undefined {
  return typeof x === 'number' && Number.isSafeInteger(x) && x > 0 ? Math.min(x, createdAt) : undefined;
}

/** The `status_at` entries of a `create` (at most `STATUS_AT_MAX`, in the order written), ignoring any that is not `{ done | archived, a time }`. */
function carried(set: Record<string, unknown> | undefined, createdAt: number): { status: 'done' | 'archived'; at: number }[] {
  const list = set?.status_at;
  if (!Array.isArray(list)) return [];
  const out: { status: 'done' | 'archived'; at: number }[] = [];
  for (const e of list.slice(0, STATUS_AT_MAX)) {
    if (typeof e !== 'object' || e === null) continue;
    const { status, at } = e as { status?: unknown; at?: unknown };
    const time = carriedTime(at, createdAt);
    if ((status === 'done' || status === 'archived') && time !== undefined) out.push({ status, at: time });
  }
  return out;
}

/**
 * The start and status moments of a project from its standing facts in `l` order (the first of them its `create`): "started" for a
 * `create` (at its carried `started_at` or, when that is missing, malformed or later, its own time), then its carried `status_at` entries, then every edit that moves the status to
 * done or archived (at the edit's own time). A status that does not change is not a moment.
 */
export function projectMoments(facts: readonly LedgerFact[]): ProjectMoment[] {
  const out: ProjectMoment[] = [];
  let status = 'active';
  for (const f of facts) {
    const { op, set } = f.content;
    if (op === 'create') {
      status = str(set?.status);
      out.push({ event: 'started', at: carriedTime(set?.started_at, f.createdAt) ?? f.createdAt, fact: f });
      for (const c of carried(set, f.createdAt)) out.push({ event: c.status, at: c.at, fact: f });
    } else if (op === 'edit' && set && 'status' in set) {
      const next = str(set.status);
      if (next !== status && (next === 'done' || next === 'archived')) out.push({ event: next, at: f.createdAt, fact: f });
      status = next;
    }
  }
  return out;
}
