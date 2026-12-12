import { type BarrierKey, barrierKeyOf, type BlobRow, type DeletedRow, type EventRow, type OutboxRow, type ParkedRow, type Write } from './store';

// Helpers over `Write` (spec 05 §4: writes that belong together commit as one). `mergeWrites` never names one id in both
// `put` and `del` of its result. `applyToRows` mirrors the memory store: deletions first, then puts.

type Part<T, D = string> = { put?: T[]; del?: D[] } | undefined;

/**
 * `a` then `b` as one: the same state as committing `a` and then `b`. Does not modify either.
 * `delKey` maps a `del` entry to the key of the rows it removes (the id itself, or type and id for the barrier, spec 05 §7).
 */
function mergePart<T, D = string>(a: Part<T, D>, b: Part<T, D>, key: (t: T) => string, delKey: (d: D) => string = (d) => d as string): { put?: T[]; del?: D[] } | undefined {
  if (!a && !b) return undefined;
  const bDel = new Set((b?.del ?? []).map(delKey));
  const put = new Map<string, T>();
  // b removes what a put, unless b puts it again.
  for (const row of a?.put ?? []) if (!bDel.has(key(row))) put.set(key(row), row);
  for (const row of b?.put ?? []) put.set(key(row), row);
  // An id that ends up put is not also named in `del`, so the result does not depend on whether a store applies deletions or puts first.
  const dels = new Map<string, D>();
  for (const d of [...(a?.del ?? []), ...(b?.del ?? [])]) dels.set(delKey(d), d);
  const del = [...dels].filter(([k]) => !put.has(k)).map(([, d]) => d);
  const out: { put?: T[]; del?: D[] } = {};
  if (put.size > 0) out.put = [...put.values()];
  if (del.length > 0) out.del = del;
  return out.put || out.del ? out : undefined;
}

/** Merge two Writes so that committing the result equals committing `a` and then `b` (later meta and later rows win). */
export function mergeWrites(a: Write, b: Write): Write {
  const out: Write = {};
  const events = mergePart<EventRow>(a.events, b.events, (r) => r.id);
  if (events) out.events = events;
  const parked = mergePart<ParkedRow>(a.parked, b.parked, (r) => r.id);
  if (parked) out.parked = parked;
  const outbox = mergePart<OutboxRow>(a.outbox, b.outbox, (r) => r.id);
  if (outbox) out.outbox = outbox;
  const blobs = mergePart<BlobRow>(a.blobs, b.blobs, (r) => r.sha256);
  if (blobs) out.blobs = blobs;
  const deleted = mergePart<DeletedRow, BarrierKey>(a.deleted, b.deleted, barrierKeyOf, barrierKeyOf); // spec 05 §7: the key is type and id together
  if (deleted) out.deleted = deleted;
  if (a.meta || b.meta) out.meta = { ...a.meta, ...b.meta };
  return out;
}

export function isEmptyWrite(w: Write): boolean {
  const has = (p: Part<unknown, unknown>): boolean => (p?.put?.length ?? 0) > 0 || (p?.del?.length ?? 0) > 0;
  return !has(w.events) && !has(w.parked) && !has(w.outbox) && !has(w.blobs) && !has(w.deleted) && Object.keys(w.meta ?? {}).length === 0;
}

/** The rows `readAll` returns. */
export interface Rows {
  events: EventRow[];
  parked: ParkedRow[];
  outbox: OutboxRow[];
  blobHashes: string[];
}

function applyPart<T>(rows: readonly T[], p: Part<T>, key: (t: T) => string): T[] {
  if (!p) return [...rows];
  const m = new Map(rows.map((r) => [key(r), r] as const));
  for (const id of p.del ?? []) m.delete(id);
  for (const r of p.put ?? []) m.set(key(r), r);
  return [...m.keys()].sort().map((k) => m.get(k) as T);
}

/** What `readAll` would return after `w` commits (events, parked, outbox and blob hashes; `deleted` and `meta` are not rows). */
export function applyToRows(rows: Rows, w: Write): Rows {
  const hashes = new Set(rows.blobHashes);
  for (const h of w.blobs?.del ?? []) hashes.delete(h);
  for (const b of w.blobs?.put ?? []) hashes.add(b.sha256);
  return {
    events: applyPart(rows.events, w.events, (r) => r.id),
    parked: applyPart(rows.parked, w.parked, (r) => r.id),
    outbox: applyPart(rows.outbox, w.outbox, (r) => r.id),
    blobHashes: [...hashes].sort(),
  };
}
