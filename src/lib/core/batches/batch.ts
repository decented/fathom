import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromHex, HEX32, HEX64, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import type { EventTemplate } from '../ports';

export const KIND_BATCH = 4461;
export const MAX_BATCH_IDS = 300;

export interface Batch {
  eventId: string;
  signer: string;
  device: string;
  n: number;
  prev: string | null;
  range: [number, number];
  salt: string;
  hashes: string[];
  event: VerifiedEvent;
}

const POS_INT = /^[1-9]\d{0,8}$/;
const isPos = (x: number) => Number.isSafeInteger(x) && x >= 1 && x <= 999_999_999;

// spec 03 §3: each entry is SHA-256(salt ‖ event id) over raw bytes (16-byte salt, 32-byte id).
export function batchHash(saltHex: string, factId: string): string {
  return toHex(sha256(concat(fromHex(saltHex, 16), fromHex(factId, 32))));
}

// spec 03 §3: tags device, n, prev (absent for n = 1), range; content { v: 1, salt, h }; at most 300 entries.
export function buildBatchTemplate(a: {
  device: string;
  n: number;
  prev: string | null;
  range: [number, number];
  factIds: readonly string[];
  saltHex: string;
  createdAt: number;
}): EventTemplate {
  // spec 03 §3: the builder applies the parser's field rules, so it never emits a batch the parser would refuse.
  if (!HEX64.test(a.device)) throw new Error('batch: device must be 64 hex');
  if (a.prev !== null && !HEX64.test(a.prev)) throw new Error('batch: prev must be 64 hex');
  if (!HEX32.test(a.saltHex)) throw new Error('batch: salt must be 32 hex');
  if (!isPos(a.n)) throw new Error('batch: n must be a positive integer up to 999999999');
  if (!isPos(a.range[0]) || !isPos(a.range[1]) || a.range[0] > a.range[1]) throw new Error('batch: range must be positive integers, first <= last');
  // spec 03 §3: at most 300 hashes per batch.
  if (a.factIds.length < 1 || a.factIds.length > MAX_BATCH_IDS) throw new Error(`batch: 1 to ${MAX_BATCH_IDS} facts`);
  // spec 03 §3: a batch has one entry for every fact the device signed in its counter range (deleted ones included).
  if (a.range[1] - a.range[0] + 1 !== a.factIds.length) throw new Error('batch: range length must equal the number of facts');
  // spec 03 §3: prev is absent for n = 1 and present otherwise.
  if ((a.n === 1) !== (a.prev === null)) throw new Error('batch: prev is required exactly when n > 1');
  const tags: string[][] = [['device', a.device], ['n', String(a.n)]];
  if (a.prev !== null) tags.push(['prev', a.prev]);
  tags.push(['range', String(a.range[0]), String(a.range[1])]);
  return {
    kind: KIND_BATCH,
    created_at: a.createdAt,
    tags,
    content: JSON.stringify({ v: 1, salt: a.saltHex, h: a.factIds.map((id) => batchHash(a.saltHex, id)) }),
  };
}

// spec 03 §3: strict parse of a kind-4461 batch; anything off-format is refused.
export function parseBatch(ev: VerifiedEvent): Batch | null {
  if (ev.kind !== KIND_BATCH) return null;
  const t = ev.tags;
  const dev = t[0];
  const n = t[1];
  if (!dev || dev.length !== 2 || dev[0] !== 'device' || !HEX64.test(dev[1]!)) return null;
  if (!n || n.length !== 2 || n[0] !== 'n' || !POS_INT.test(n[1]!)) return null;
  const nVal = Number(n[1]);
  const hasPrev = nVal > 1;
  if (t.length !== (hasPrev ? 4 : 3)) return null;
  let prev: string | null = null;
  if (hasPrev) {
    const p = t[2];
    if (!p || p.length !== 2 || p[0] !== 'prev' || !HEX64.test(p[1]!)) return null;
    prev = p[1]!;
  }
  const r = t[hasPrev ? 3 : 2];
  if (!r || r.length !== 3 || r[0] !== 'range' || !POS_INT.test(r[1]!) || !POS_INT.test(r[2]!)) return null;
  const range: [number, number] = [Number(r[1]), Number(r[2])];
  if (range[0] > range[1]) return null;
  let c: unknown;
  try {
    c = JSON.parse(ev.content);
  } catch {
    return null;
  }
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return null;
  const o = c as Record<string, unknown>;
  // spec 03 §3: content is exactly { v, salt, h }; other keys are refused.
  if (Object.keys(o).length !== 3) return null;
  if (o.v !== 1 || typeof o.salt !== 'string' || !HEX32.test(o.salt) || !Array.isArray(o.h)) return null;
  const h = o.h;
  // spec 03 §3: h has exactly range-length entries (one per counter the device signed in range, deleted facts included;
  // the entry for counter c is at index c - range[0]), at most 300, all distinct 32-byte hashes.
  if (h.length < 1 || h.length > MAX_BATCH_IDS || h.length !== range[1] - range[0] + 1) return null;
  if (!h.every((x) => typeof x === 'string' && HEX64.test(x)) || new Set(h).size !== h.length) return null;
  return { eventId: ev.id, signer: ev.pubkey, device: dev[1]!, n: nVal, prev, range, salt: o.salt, hashes: [...(h as string[])], event: ev };
}

export type BatchVerdict = 'ok' | 'bad-signer' | 'bad-prev' | 'bad-range';

// spec 03 §4: valid = allowed signer + correct chaining from the previous batch of the same device.
export function verifyBatch(b: Batch, allowedSigners: ReadonlySet<string>, prev: Batch | null): BatchVerdict {
  if (!allowedSigners.has(b.signer)) return 'bad-signer';
  if (b.n === 1) {
    if (prev !== null || b.prev !== null) return 'bad-prev';
  } else if (!prev || prev.device !== b.device || prev.n !== b.n - 1 || b.prev !== prev.eventId) {
    return 'bad-prev';
  }
  // spec 03 §3 (decided in M1b): a batch's range starts one after the previous batch's end, the first at 1.
  if (b.range[0] !== (prev ? prev.range[1] + 1 : 1)) return 'bad-range';
  return 'ok';
}

export interface FactRef {
  id: string;
  author: string;
  counter: number;
}

// spec 03 §3: a batch covers every fact its device signed in its counter range; the entry for counter c sits at
// index c - range[0] and equals SHA-256(salt ‖ fact id). Device, range and position are all checked.
export function batchCovers(b: Batch, fact: FactRef): boolean {
  if (fact.author !== b.device) return false;
  if (!Number.isInteger(fact.counter) || fact.counter < b.range[0] || fact.counter > b.range[1]) return false;
  try {
    return b.hashes[fact.counter - b.range[0]] === batchHash(b.salt, fact.id);
  } catch {
    return false;
  }
}

export interface ChainResult {
  valid: Batch[];
  gapAt: number | null;
  forks: number[];
}

// spec 10 §2: a missing batch is a gap, a substitute a fork. Decided in M1b: only the given device's batches count;
// at each n the valid candidate with the longest valid continuation wins (ties: lower event id), so a fork never
// truncates the chain; every n with more than one valid candidate is reported in forks; gapAt is the first n
// (up to the highest n seen) where no batch is valid.
export function verifyChain(device: string, batches: readonly Batch[], allowedSigners: ReadonlySet<string>): ChainResult {
  const byN = new Map<number, Map<string, Batch>>();
  for (const b of batches) {
    if (b.device !== device) continue;
    const m = byN.get(b.n) ?? new Map<string, Batch>();
    m.set(b.eventId, b);
    byN.set(b.n, m);
  }
  // Only the batch numbers actually present are visited, so a stray batch with a huge n costs nothing.
  const present = [...byN.keys()].sort((x, y) => y - x);
  const maxN = present[0] ?? 0;
  // Each n's candidates are sorted once (M1b final review): the walks below ask for the same n many times.
  const sortedN = new Map<number, Batch[]>();
  const ordered = (n: number): Batch[] => {
    let o = sortedN.get(n);
    if (!o) {
      o = [...(byN.get(n)?.values() ?? [])].sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
      sortedN.set(n, o);
    }
    return o;
  };
  const next = (prev: Batch | null, n: number): Batch[] => ordered(n).filter((c) => verifyBatch(c, allowedSigners, prev) === 'ok');
  // Longest valid continuation per batch, filled from the highest present n down (no recursion), keyed by event id.
  const len = new Map<string, number>();
  for (const n of present) {
    for (const b of ordered(n)) {
      let best = 0;
      for (const c of next(b, n + 1)) best = Math.max(best, len.get(c.eventId) ?? 0);
      len.set(b.eventId, 1 + best);
    }
  }
  const valid: Batch[] = [];
  const forks: number[] = [];
  // The walk stops at the first n with no valid batch, so it takes at most one step per batch present.
  for (let n = 1; n <= maxN; n++) {
    const cands = next(valid[valid.length - 1] ?? null, n);
    if (cands.length === 0) return { valid, gapAt: n, forks };
    if (cands.length > 1) forks.push(n);
    let pick = cands[0]!;
    for (const c of cands) if ((len.get(c.eventId) ?? 0) > (len.get(pick.eventId) ?? 0)) pick = c;
    valid.push(pick);
  }
  return { valid, gapAt: null, forks };
}

// spec 03 §3-4: the position of a fact is the n of the first batch in the (valid) chain that covers it.
export function positionOf(chain: readonly Batch[], fact: FactRef): number | null {
  for (const b of chain) if (batchCovers(b, fact)) return b.n;
  return null;
}

// spec 02 §4: a cut `<n>:<id>` names that batch and its ancestry: the `prev` path from the named batch back to n = 1,
// each batch checked against the allowed signers. Returns the path oldest first, or null when the named batch isn't
// held (or is not this device's batch at position n) or the path is broken.
export function cutAncestry(device: string, batches: readonly Batch[], allowedSigners: ReadonlySet<string>, n: number, id: string): Batch[] | null {
  const byId = new Map<string, Batch>();
  for (const b of batches) if (b.device === device) byId.set(b.eventId, b);
  const path: Batch[] = [];
  const named = byId.get(id);
  if (!named || named.n !== n) return null;
  let cur: Batch = named;
  for (;;) {
    const prev: Batch | null = cur.prev === null ? null : (byId.get(cur.prev) ?? null);
    if (cur.prev !== null && prev === null) return null;
    if (verifyBatch(cur, allowedSigners, prev) !== 'ok') return null;
    path.push(cur);
    if (prev === null) return path.reverse();
    cur = prev;
  }
}
