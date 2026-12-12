import { fromBase64, fromHex, HEX64, toBase64, toHex } from '../core/bytes';
import type { Clock, Rng } from '../core/ports';
import { MAX_OTS_BYTES, readProof, startsFromBatch } from '../core/proof/ots';
import { batchProof, bitcoinHeight, blindedDigest, graft, NONCE_BYTES, pendingUri, readFragment, replay, TAG_BITCOIN, TAG_PENDING, writeFragment, type OtsNode, type Reached } from '../core/proof/ots-write';
import type { LedgerFact, SaveRequest, Snapshot } from '../core';
import { batchHash } from '../core/batches/batch';
import { bookkeepingContent } from '../core/pipeline/batching';
import { linkedGuardians } from '../core/family/record';
import { liveItems, str } from '../views/shared';
import type { SaveManyOptions } from '../core/session';
import type { SaveManyResult } from '../core/pipeline/save';
import { timestampsKey, type DeviceDb } from './device-db';
import type { Timers } from './runtime-ports';
import endpoints from './proof-endpoints.json' with { type: 'json' };

// Timestamp submission and upgrade (M7 finish, D1–D7, and the fix round's rulings; docs/m7-timestamps.md "Submission and upgrade"). Opt-in per adult
// profile, off by default, kept on this device only (`timestampsKey`). While it is on, each batch this device signs (its own, and a child's it signs as
// the child's named guardian) that covers something the person wrote is sent to two OpenTimestamps calendars blinded (D2), its pending proof is kept here,
// upgraded while the app is open, and once a calendar's upgrade names a plausible Bitcoin block (and the other branch has had up to a day to follow), one
// `timestamp` fact is written for the batch through the normal save path (D4). Child-role profiles never get here (the host does not start it for them,
// and `createStamper` refuses them as well). Turning it off aborts what is in flight and deletes the queue.
//
// The only addresses contacted are the pinned ones in proof-endpoints.json, and a URL is only ever built from a pinned origin and hex this module made.
// The fetch itself is a port (platform/browser/calendar-fetch.ts holds the request rules); this module reads no browser global and owns no timer of its own.

/** The calendars, in file order (D3: the first two that answer, so different operators first). */
export const CALENDARS: readonly { submit: string; upgrade: readonly string[] }[] = endpoints.calendars;

export const SUBMIT_GIVE_UP_SEC = 7 * 86_400;
export const UPGRADE_FIRST_SEC = 2 * 3600;
export const UPGRADE_EVERY_SEC = 6 * 3600;
export const UPGRADE_GIVE_UP_SEC = 14 * 86_400;
/** M3 (c): once one branch names a block, the other branch has this long to follow before the one fact is written. */
export const COMPLETE_WAIT_SEC = 86_400;
export const REQUEST_TIMEOUT_MS = 20_000;
export const MAX_REPLY_BYTES = 16_384;
/** Minor 8: the replay work one calendar fragment may cost (a real one costs a few KiB); a fragment over it is refused. */
export const MAX_FRAGMENT_WORK = 65_536;
export const BACKFILL_LIMIT = 500;
/** The queue's bounds, so a plain device setting stays small: items, and the stored JSON's characters (a reply that would pass it is "not yet"). */
export const MAX_ITEMS = 600;
export const MAX_STATE_CHARS = 2_000_000;
/** Requests one run may make; the rest waits a minute, so turning it on with a long history does not fire hundreds of requests at once. */
export const MAX_REQUESTS_PER_RUN = 40;
const PAUSE_SEC = 60;
const BACKOFF_SEC = [60, 300, 1800, 7200, 21_600];
const ACCEPT = 'application/vnd.opentimestamps.v1';

/**
 * M3 (b): the floor, a real block pinned at build time. Source: mempool.space, `GET /api/block-height/940000` then `GET /api/block/<hash>/header`,
 * fetched 7 December 2026; the 80-byte header double-SHA-256 hashes to 000000000000000000002afe1e2f7e176047529419532b2a6773c45623a02c12 and its time
 * field is 1773063620 (2026-03-09 13:40:20 UTC). Any real attestation for a batch signed after this build is in a later block.
 */
export const FLOOR_BLOCK = { height: 940_000, time: 1_773_063_620 } as const;
/** The ceiling: the floor plus one block per 8 minutes since the floor's time (faster than Bitcoin ever runs), plus a day's 144 blocks of slack. */
export const heightCeiling = (nowSec: number): number => FLOOR_BLOCK.height + Math.floor((nowSec - FLOOR_BLOCK.time) / 480) + 144;
/** The height the chain was at, estimated at 11 minutes a block (slower than Bitcoin's 10, so the estimate runs low and a real attestation is never refused), never below the floor block. */
export const estimatedHeight = (timeSec: number): number => Math.max(FLOOR_BLOCK.height, FLOOR_BLOCK.height + Math.floor((timeSec - FLOOR_BLOCK.time) / 660));
/** A batch's own floor (M3 residual): 1,008 blocks (a week) below the estimated height when it was submitted, never below the build's floor. Without a submit time (a queue written before this check), the build's floor. */
export const batchFloor = (submittedSec?: number): number => (submittedSec === undefined ? FLOOR_BLOCK.height : Math.max(FLOOR_BLOCK.height, estimatedHeight(submittedSec) - 1008));
/** Whether a Bitcoin attestation names a 32-byte message and a height within the batch's floor and the ceiling (M3 b). */
export function plausibleBlock(a: Pick<Reached, 'tag' | 'payload' | 'message'>, nowSec: number, submittedSec?: number): boolean {
  const h = bitcoinHeight(a);
  return h !== null && h >= batchFloor(submittedSec) && h <= heightCeiling(nowSec);
}

/** One request to a calendar. The port must apply D6's rules and reject on anything but a 200 whose body fits `maxBytes`. */
export interface CalendarRequest {
  url: string;
  /** POST with these raw bytes; absent: GET. */
  body?: Uint8Array;
  accept: string;
  maxBytes: number;
  timeoutMs: number;
}
export type CalendarFetch = (request: CalendarRequest, signal: AbortSignal) => Promise<Uint8Array>;

/** A batch as the queue needs it. `chain` is `<device>|<vault owner>`; `at` the batch event's `created_at`, for "newest first". */
export interface Candidate {
  batch: string;
  owner: string;
  chain: string;
  n: number;
  at: number;
}

/** What the service reads from and writes to the open profile (`sessionView` builds it from a real session). */
export interface StampView {
  /** False while another tab is the writer: nothing is contacted from a read-only tab. */
  writable(): boolean;
  /** Batches this device signs: its own chain in the person's vault, and the chains of the child profiles it hosts, where this person signed (D5). Also the pool the turn-on backfill takes from (Minor 1). */
  mine(): readonly Candidate[];
  /** Whether a live `timestamp` item for this batch already stands in that vault. */
  stamped(owner: string, batch: string): boolean;
  /** Whether every fact the batch covers is bookkeeping (`batch`, `device.session`, `timestamp`; B1): such a batch is never stamped. A fact that cannot be read counts as real. */
  bookkeeping(c: Candidate): boolean;
  /** Writes the batch's one `timestamp` fact (D4), refused when one has appeared meanwhile. */
  save(owner: string, batch: string, ots: string): Promise<'saved' | 'exists' | 'later'>;
  subscribe(fn: () => void): () => void;
}

export interface StampPorts {
  settings: Pick<DeviceDb, 'setting' | 'putSetting'>;
  fetch: CalendarFetch;
  clock: Clock;
  rng: Rng;
  timers: Timers;
}

interface Branch {
  /** Index in `CALENDARS` of the calendar that answered. */
  cal: number;
  /** The tree under the blinded digest, as written (base64). */
  node: string;
  at: number;
  last: number | null;
}
interface Item {
  batch: string;
  owner: string;
  nonce: string;
  queued: number;
  next: number;
  tries: number;
  branches: Branch[];
  /** When a branch first named a plausible block (M3 c), or null. */
  done: number | null;
  /** When the batch was first submitted to a calendar (M3 residual): it sets the batch's own height floor. Absent in a queue written before this check, which keeps the build's floor. */
  submitted?: number;
  /** Calendars whose upgrade named an implausible block for this batch (M3 b): their branch was dropped and they are not asked again for it. */
  bad: number[];
}
interface State {
  v: 1;
  on: number;
  /** Per chain, the highest batch n already considered, so each batch signed while it is on is queued once. */
  seen: Record<string, number>;
  items: Item[];
}

const HEX32 = /^[0-9a-f]{32}$/;
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isCal = (x: unknown): x is number => isInt(x) && x < CALENDARS.length;

function parseState(raw: string | null): State | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as State;
    if (v?.v !== 1 || !isInt(v.on) || typeof v.seen !== 'object' || v.seen === null || !Array.isArray(v.items)) return null;
    const items = v.items
      .filter((i) => HEX64.test(i?.batch) && HEX64.test(i.owner) && HEX32.test(i.nonce) && isInt(i.queued) && isInt(i.next) && isInt(i.tries) && Array.isArray(i.branches)
        && i.branches.every((b) => isCal(b?.cal) && typeof b.node === 'string' && isInt(b.at) && (b.last === null || isInt(b.last)))
        && (i.done === undefined || i.done === null || isInt(i.done)) && (i.submitted === undefined || isInt(i.submitted)) && (i.bad === undefined || (Array.isArray(i.bad) && i.bad.every(isCal))))
      .map((i) => ({ ...i, done: i.done ?? null, bad: i.bad ?? [] }));
    return { v: 1, on: v.on, seen: Object.fromEntries(Object.entries(v.seen).filter(([, n]) => isInt(n))), items };
  } catch {
    return null;
  }
}

/** Retry wait after the `tries`th round in which no calendar answered (D6 backoff): 1 minute, 5, 30, 2 hours, then every 6 hours. */
export const backoffSec = (tries: number): number => BACKOFF_SEC[Math.min(Math.max(tries, 1), BACKOFF_SEC.length) - 1]!;

const newestFirst = (a: Candidate, b: Candidate): number => b.at - a.at || (a.batch < b.batch ? -1 : a.batch > b.batch ? 1 : 0);

/** D5, on turning it on, and for a chain first seen while on (Minor 6): the batches `skip` does not rule out, newest first, at most `limit`. */
export function backfill(pool: readonly Candidate[], skip: (c: Candidate) => boolean, limit = BACKFILL_LIMIT): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const c of [...pool].sort(newestFirst)) {
    if (out.length >= limit) break;
    if (seen.has(c.batch)) continue;
    seen.add(c.batch);
    if (!skip(c)) out.push(c);
  }
  return out;
}

/** The highest n of each chain, as the `seen` marks. */
export function marks(cs: readonly Candidate[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of cs) out[c.chain] = Math.max(out[c.chain] ?? 0, c.n);
  return out;
}

/**
 * D5, while on: the batches to queue and the new marks. A chain with a mark is read oldest first past it; its mark moves over each batch queued or ruled out
 * by `skip`, and stops before the first one that did not fit in `room` (Minor 5: nothing is passed over unqueued). A chain not seen before goes through the
 * turn-on bound (Minor 6: newest first, at most 500) and its mark goes to its end, only when all of that fits; else it stays unseen until there is room.
 */
export function fresh(mine: readonly Candidate[], seen: Readonly<Record<string, number>>, skip: (c: Candidate) => boolean, room: number): { batches: Candidate[]; seen: Record<string, number> } {
  const chains = new Map<string, Candidate[]>();
  for (const c of mine) chains.set(c.chain, [...(chains.get(c.chain) ?? []), c]);
  const next = { ...seen };
  const batches: Candidate[] = [];
  for (const [chain, list] of chains) {
    const mark = seen[chain];
    if (mark === undefined) {
      const picked = backfill(list, skip);
      if (picked.length > room - batches.length) continue;
      batches.push(...picked);
      next[chain] = Math.max(...list.map((c) => c.n));
      continue;
    }
    for (const c of [...list].filter((c) => c.n > mark).sort((a, b) => a.n - b.n)) {
      if (!skip(c)) {
        if (batches.length >= room) break;
        batches.push(c);
      }
      next[chain] = c.n;
    }
  }
  return { batches, seen: next };
}

/** The pinned upgrade origin a pending attestation's address names, for the calendar that answered, or null: a branch whose address is anywhere else is never contacted. */
export function upgradeOrigin(cal: number, uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
  return CALENDARS[cal]?.upgrade.find((o) => o === url.origin) ?? null;
}

/** Whether an attestation is a promise from one of the calendar's pinned upgrade hosts. */
const promise = (cal: number, a: Pick<Reached, 'tag' | 'payload'>): boolean => {
  const uri = pendingUri(a);
  return uri !== null && upgradeOrigin(cal, uri) !== null;
};

/** M3 (a): a submit reply counts only if every attestation it reaches is pending, and one is a promise from that calendar's pinned upgrade host. */
export function submitAnswer(cal: number, reached: readonly Pick<Reached, 'tag' | 'payload'>[]): boolean {
  return reached.length > 0 && reached.every((a) => a.tag === TAG_PENDING) && reached.some((a) => promise(cal, a));
}

/** What a branch's tree says now: `complete` when it names a block and every block it names is plausible; `bad` when it names one that is not; `pending` when it still holds a promise to ask. */
interface Look {
  complete: boolean;
  bad: boolean;
  pending: boolean;
  node: OtsNode;
}

export interface Stamper {
  /** Whether timestamping is on for this profile (its queue exists). */
  isOn(): Promise<boolean>;
  /** Turns it on (D1): queues the backfill (D5) and starts. */
  enable(): Promise<void>;
  /** Turns it off (D6): stops all contact at once and deletes the local queue. */
  disable(): Promise<void>;
  /** Stops this instance (the session closed), leaving the setting as it is. */
  stop(): void;
  /** One run now (also what app open and a new batch trigger); resolves when it is over. */
  run(): Promise<void>;
  /** How many batches are waiting, for the setting's status line. */
  waiting(): Promise<number>;
}

/** The service for one open profile. A child-role profile gets an inert one: it never reads the setting and never contacts anything. */
export function createStamper(profile: { id: string; role: string }, view: StampView, ports: StampPorts): Stamper {
  const key = timestampsKey(profile.id);
  const child = profile.role === 'child';
  let gen = 0;
  let stopped = child;
  let abort = new AbortController();
  let cancelTimer: (() => void) | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let writes: Promise<unknown> = Promise.resolve();
  let chars = 0;
  let chainsKey = '';

  const live = (g: number): boolean => !stopped && g === gen;
  const load = async (): Promise<State | null> => (child ? null : parseState(await ports.settings.setting(key)));
  /** Turned off in another tab (the setting is gone): stop as a turn-off here would, without writing anything. */
  const offElsewhere = async (): Promise<boolean> => {
    if ((await ports.settings.setting(key)) !== null) return false;
    gen++;
    abort.abort();
    abort = new AbortController();
    return true;
  };
  const persist = (st: State, g: number, create = false): Promise<unknown> => {
    const json = JSON.stringify(st);
    chars = json.length;
    writes = writes.then(async () => {
      if (!live(g) || (!create && (await offElsewhere()))) return;
      await ports.settings.putSetting(key, json);
    }).catch(() => undefined);
    return writes;
  };
  const request = async (r: Omit<CalendarRequest, 'accept' | 'maxBytes' | 'timeoutMs'>): Promise<Uint8Array> => {
    // Every request first checks that the setting is still on, so a turn-off in another tab stops this one before its next contact.
    if (await offElsewhere()) throw new Error('Timestamps are off');
    return ports.fetch({ ...r, accept: ACCEPT, maxBytes: MAX_REPLY_BYTES, timeoutMs: REQUEST_TIMEOUT_MS }, abort.signal);
  };
  const skipper = (c: Candidate): boolean => view.stamped(c.owner, c.batch) || view.bookkeeping(c);
  /** The calendars that may still be asked for this batch: none that answered for it, none that named an implausible block for it. */
  const unasked = (item: Item): number[] => CALENDARS.map((_, cal) => cal).filter((cal) => !item.bad.includes(cal) && !item.branches.some((b) => b.cal === cal));

  function newItem(c: Candidate, now: number): Item {
    return { batch: c.batch, owner: c.owner, nonce: toHex(ports.rng.bytes(NONCE_BYTES)), queued: now, next: now, tries: 0, branches: [], done: null, bad: [] };
  }

  const nodeOf = (b: Branch): OtsNode | null => {
    try {
      const r = readFragment(fromBase64(b.node), MAX_OTS_BYTES);
      return r.ok ? r.value : null;
    } catch {
      return null;
    }
  };

  /** A branch's reading, kept for the run (Minor 8: each stored tree is parsed and replayed once a run, not once per question). Null for a tree that does not replay. */
  function looker(): (item: Item, b: Branch, digest: Uint8Array, now: number) => Look | null {
    const memo = new Map<string, Look | null>();
    return (item, b, digest, now) => {
      const k = `${item.nonce}:${b.cal}:${b.node}`;
      if (memo.has(k)) return memo.get(k)!;
      const node = nodeOf(b);
      const r = node ? replay(node, digest) : null;
      let look: Look | null = null;
      if (node && r?.ok) {
        const blocks = r.value.filter((a) => a.tag === TAG_BITCOIN);
        const bad = blocks.some((a) => !plausibleBlock(a, now, item.submitted));
        const complete = blocks.length > 0 && !bad;
        look = { complete, bad, pending: !complete && !bad && r.value.some((a) => promise(b.cal, a)), node };
      }
      memo.set(k, look);
      return look;
    };
  }

  /** D3 and Minor 7: the calendars in file order until two have answered, leaving out those that already did, any that named an implausible block for this batch, and any that failed earlier in this run. Returns the requests made. */
  async function submit(item: Item, digest: Uint8Array, failed: Set<number>, g: number, now: number): Promise<number> {
    let used = 0;
    for (let cal = 0; cal < CALENDARS.length && item.branches.length < 2; cal++) {
      if (failed.has(cal) || item.bad.includes(cal) || item.branches.some((b) => b.cal === cal)) continue;
      used++;
      let reply: Uint8Array;
      try {
        // Endpoints: POST {submit}/digest, the raw 32 bytes.
        reply = await request({ url: `${CALENDARS[cal]!.submit}/digest`, body: digest });
      } catch {
        if (!live(g)) return used;
        failed.add(cal);
        continue;
      }
      if (!live(g)) return used;
      const node = readFragment(reply, MAX_REPLY_BYTES);
      const reached = node.ok ? replay(node.value, digest, MAX_FRAGMENT_WORK) : null;
      if (!node.ok || !reached?.ok || !submitAnswer(cal, reached.value)) {
        failed.add(cal);
        continue;
      }
      const b64 = toBase64(writeFragment(node.value));
      if (chars + b64.length > MAX_STATE_CHARS) break;
      if (item.submitted === undefined && item.branches.length === 0) item.submitted = now;
      item.branches.push({ cal, node: b64, at: now, last: null });
      chars += b64.length;
    }
    // Fewer than two answered: the missing one is asked again after the backoff (Minor 7).
    if (item.branches.length < 2) {
      item.tries++;
      item.next = now + backoffSec(item.tries);
    }
    return used;
  }

  /**
   * D6: each pending branch's promises from its pinned upgrade host, no sooner than 2 hours after submission and at most once in 6 hours. An answer is
   * grafted only when it names a block and every block it names is plausible (M3 b); one that names an implausible block drops the branch, and that
   * calendar is not asked again for this batch. Returns the requests made.
   */
  async function upgrade(item: Item, digest: Uint8Array, g: number, now: number, budget: number, look: ReturnType<typeof looker>): Promise<number> {
    let used = 0;
    for (const b of [...item.branches]) {
      if (now < b.at + UPGRADE_FIRST_SEC || (b.last !== null && now < b.last + UPGRADE_EVERY_SEC)) continue;
      if (!look(item, b, digest, now)?.pending) continue;
      // A tree of its own to graft into: the run's reading stays as it was read.
      const node = nodeOf(b);
      const reached = node ? replay(node, digest) : null;
      if (!node || !reached?.ok) continue;
      const asks = reached.value.flatMap((a) => {
        const uri = pendingUri(a);
        const origin = uri === null ? null : upgradeOrigin(b.cal, uri);
        return origin === null ? [] : [{ a, origin }];
      });
      if (asks.length === 0 || used + asks.length > budget) continue;
      b.last = now;
      let changed = false;
      let bad = false;
      // Later attestations first, so a graft never moves the index of one still to be grafted in the same node.
      for (const { a, origin } of asks.reverse()) {
        used++;
        let reply: Uint8Array;
        try {
          // Endpoints: GET {upgrade host}/timestamp/{hex of the message at the pending attestation}. Any failure (a pending answer is a 404 without CORS) is "not yet".
          reply = await request({ url: `${origin}/timestamp/${toHex(a.message)}` });
        } catch {
          if (!live(g)) return used;
          continue;
        }
        if (!live(g)) return used;
        const fragment = readFragment(reply, MAX_REPLY_BYTES);
        if (!fragment.ok) continue;
        const done = replay(fragment.value, a.message, MAX_FRAGMENT_WORK);
        if (!done.ok) continue;
        const blocks = done.value.filter((x) => x.tag === TAG_BITCOIN);
        if (blocks.length === 0) continue;
        if (!blocks.every((x) => plausibleBlock(x, now, item.submitted))) {
          bad = true;
          break;
        }
        graft(a as Reached, fragment.value);
        changed = true;
      }
      if (bad) {
        item.branches = item.branches.filter((x) => x !== b);
        item.bad = [...new Set([...item.bad, b.cal])];
        chars -= b.node.length;
        continue;
      }
      if (changed) {
        const b64 = toBase64(writeFragment(node));
        if (chars + b64.length - b.node.length <= MAX_STATE_CHARS) {
          chars += b64.length - b.node.length;
          b.node = b64;
        }
      }
    }
    return used;
  }

  /** The proof file: every branch that names no implausible block (D4: the complete ones and any still pending), or only the complete ones when that is too large; null when neither reads back as a proof of the batch naming a block. */
  function proofOf(item: Item, digest: Uint8Array, now: number, look: ReturnType<typeof looker>): string | null {
    const nonce = fromHex(item.nonce, NONCE_BYTES);
    const looks = item.branches.map((b) => look(item, b, digest, now)).filter((l): l is Look => l !== null && !l.bad);
    const complete = looks.filter((l) => l.complete);
    if (complete.length === 0) return null;
    for (const set of [looks, complete]) {
      const bytes = batchProof(item.batch, nonce, set.map((l) => l.node));
      if (bytes.length > MAX_OTS_BYTES) continue;
      const ots = toBase64(bytes);
      const read = readProof(ots, item.batch);
      if (startsFromBatch(ots, item.batch) && read.ok && read.commits && read.attestations.some((a) => a.kind === 'bitcoin' && a.message.length === 32)) return ots;
    }
    return null;
  }

  async function once(g: number): Promise<number | null> {
    const st = await load();
    if (!st || !live(g) || !view.writable()) return null;
    chars = JSON.stringify(st).length;
    let now = ports.clock.nowSeconds();
    const queued = new Set(st.items.map((i) => i.batch));
    const found = fresh(view.mine(), st.seen, (c) => queued.has(c.batch) || skipper(c), MAX_ITEMS - st.items.length);
    if (found.batches.length > 0 || JSON.stringify(found.seen) !== JSON.stringify(st.seen)) {
      st.seen = found.seen;
      for (const c of found.batches) st.items.push(newItem(c, now));
      await persist(st, g);
      if (!live(g)) return null;
    }
    let budget = MAX_REQUESTS_PER_RUN;
    const failed = new Set<number>();
    const look = looker();
    let capped = false;
    for (const item of [...st.items]) {
      if (!live(g)) return null;
      now = ports.clock.nowSeconds();
      const drop = async (): Promise<void> => {
        st.items = st.items.filter((i) => i !== item);
        await persist(st, g);
      };
      if (view.stamped(item.owner, item.batch)) {
        await drop();
        continue;
      }
      const digest = blindedDigest(item.batch, fromHex(item.nonce, NONCE_BYTES));
      const before = JSON.stringify(item);
      // M3 (b): a branch naming an implausible block (in a queue written before this check, say) is dropped, and its calendar is not asked again for the batch.
      for (const b of item.branches.filter((b) => look(item, b, digest, now)?.bad)) {
        item.branches = item.branches.filter((x) => x !== b);
        item.bad = [...new Set([...item.bad, b.cal])];
      }
      const completed = (): boolean => item.branches.some((b) => look(item, b, digest, now)?.complete);
      if (!completed()) {
        // D6: a batch no calendar has answered for 7 days is dropped; so is one whose proof names no block 14 days after submission, or that can never be upgraded.
        if (item.branches.length === 0 && now - item.queued > SUBMIT_GIVE_UP_SEC) {
          await drop();
          continue;
        }
        if (item.branches.length > 0 && (now - Math.min(...item.branches.map((b) => b.at)) > UPGRADE_GIVE_UP_SEC || !item.branches.some((b) => look(item, b, digest, now)?.pending))) {
          await drop();
          continue;
        }
        // D3 and Minor 7: until two calendars have answered, the missing one is asked again on later rounds, with backoff, for up to 7 days.
        const left = unasked(item);
        // Every calendar named an implausible block for it and no branch is left: nothing can stamp this batch.
        if (item.branches.length === 0 && left.length === 0) {
          await drop();
          continue;
        }
        if (item.branches.length < 2 && left.length > 0 && now - item.queued <= SUBMIT_GIVE_UP_SEC && now >= item.next) {
          if (left.every((cal) => failed.has(cal))) {
            item.tries++;
            item.next = now + backoffSec(item.tries);
          } else if (budget < left.length) {
            capped = true;
          } else {
            budget -= await submit(item, digest, failed, g, now);
            if (!live(g)) return null;
          }
        }
      }
      if (item.branches.length > 0) {
        // Upgrades go on while a complete branch waits for the other (M3 c).
        const used = await upgrade(item, digest, g, now, budget, look);
        if (!live(g)) return null;
        budget -= used;
        if (used === 0 && budget <= 0) capped = true;
        if (completed() && item.done === null) item.done = now;
      }
      if (JSON.stringify(item) !== before) await persist(st, g);
      if (!completed()) continue;
      // M3 (c): the other branch has up to a day to name its block too, so the one fact carries both.
      if (item.branches.some((b) => look(item, b, digest, now)?.pending) && now < (item.done ?? now) + COMPLETE_WAIT_SEC) continue;
      const ots = proofOf(item, digest, now, look);
      if (ots === null) {
        await drop();
        continue;
      }
      // Minor 3: turned off in another tab since this run began: nothing is written.
      if ((await offElsewhere()) || !live(g)) return null;
      const saved = await view.save(item.owner, item.batch, ots);
      if (!live(g)) return null;
      if (saved !== 'later') await drop();
    }
    if (!live(g)) return null;
    // The next wake: the soonest submission retry, upgrade or end of a wait that is due, or a minute when this run stopped at its request budget.
    now = ports.clock.nowSeconds();
    let next = Infinity;
    for (const item of st.items) {
      const digest = blindedDigest(item.batch, fromHex(item.nonce, NONCE_BYTES));
      const looks = item.branches.map((b) => [b, look(item, b, digest, now)] as const);
      const done = looks.some(([, l]) => l?.complete);
      if (!done && item.branches.length < 2 && unasked(item).length > 0 && now - item.queued <= SUBMIT_GIVE_UP_SEC) next = Math.min(next, item.next);
      for (const [b, l] of looks) if (l?.pending) next = Math.min(next, Math.max(b.at + UPGRADE_FIRST_SEC, b.last === null ? 0 : b.last + UPGRADE_EVERY_SEC));
      // A complete proof whose write said "later" is tried again in a minute, not at once.
      if (done && item.done !== null) next = Math.min(next, Math.max(item.done + COMPLETE_WAIT_SEC, now + PAUSE_SEC));
    }
    // A run that stopped at its request budget leaves items already due: the minute's pause is a floor, not one more candidate.
    return capped ? Math.max(next, now + PAUSE_SEC) : next;
  }

  function schedule(at: number | null): void {
    cancelTimer?.();
    cancelTimer = null;
    if (at === null || !Number.isFinite(at) || stopped) return;
    const ms = Math.min(Math.max(at - ports.clock.nowSeconds(), 1), UPGRADE_EVERY_SEC) * 1000;
    cancelTimer = ports.timers.schedule(ms, () => void run());
  }

  function run(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        let at: number | null;
        do {
          again = false;
          // Read afresh each round: a run asked for after a turn-on or turn-off belongs to the new generation.
          const g = gen;
          at = await once(g).catch(() => null);
          if (!live(g)) at = null;
        } while (again && !stopped);
        if (!stopped) schedule(at);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  const chainsOf = (): string => view.mine().map((c) => `${c.chain}:${c.n}`).join(',');
  // A new batch of this device's (D6 "after a batch is signed"): the snapshot changes, and so do the chains' lengths.
  const unsubscribe = child
    ? () => undefined
    : view.subscribe(() => {
        const k = chainsOf();
        if (k === chainsKey) return;
        chainsKey = k;
        void run();
      });
  if (!child) {
    chainsKey = chainsOf();
    void run();
  }

  return {
    async isOn() {
      return (await load()) !== null;
    },
    async enable() {
      if (child || stopped) return;
      gen++;
      abort.abort();
      abort = new AbortController();
      const g = gen;
      const now = ports.clock.nowSeconds();
      // Minor 1: the backfill is this device's own chains and the hosted child chains this person signed; the person's other devices stamp their own.
      const mine = view.mine();
      const items = backfill(mine, skipper).map((c) => newItem(c, now));
      await persist({ v: 1, on: now, seen: marks(mine), items }, g, true);
      // The first run starts now and goes on by itself; turning it on does not wait for the calendars.
      if (live(g)) void run();
    },
    async disable() {
      if (child) return;
      gen++;
      abort.abort();
      abort = new AbortController();
      cancelTimer?.();
      cancelTimer = null;
      const cleared = writes.then(() => ports.settings.putSetting(key, null));
      writes = cleared.catch(() => undefined);
      await cleared;
    },
    stop() {
      stopped = true;
      gen++;
      abort.abort();
      cancelTimer?.();
      cancelTimer = null;
      unsubscribe();
    },
    run,
    async waiting() {
      return (await load())?.items.length ?? 0;
    },
  };
}

/** The saving half of `StampView` for a real session: the one `timestamp` fact, in the batch's own vault and tier, refused under the write lock if one stands already. */
export async function saveTimestamp(fathom: { saveMany(reqs: readonly SaveRequest[], opts?: SaveManyOptions): Promise<SaveManyResult> }, owner: string, tier: 'own' | 'family', batch: string, item: string, ots: string): Promise<'saved' | 'exists' | 'later'> {
  const req: SaveRequest = { vaultOwner: owner, tierName: tier, content: { type: 'timestamp', item, op: 'create', set: { batch, ots } } };
  const r = await fathom.saveMany([req], { expectedRelatedItems: [{ vaultOwner: owner, type: 'timestamp', field: 'batch', value: batch, items: [] }] });
  if (r.ok) return 'saved';
  return r.reason === 'refused' && r.detail === 'stale-item' ? 'exists' : 'later';
}

/** What `sessionView` needs of an open profile session (app/runtime.ts `ProfileSession`). */
export interface StampSession {
  readonly profile: { person: string; device: string };
  readonly closed: boolean;
  fathom(): { writable: boolean; saveMany(reqs: readonly SaveRequest[], opts?: SaveManyOptions): Promise<SaveManyResult> };
  snapshot(): Snapshot | null;
  subscribeSnapshot(fn: (s: Snapshot | null) => void): () => void;
}

/**
 * `StampView` over a real session. "This device signs" (D5) is read from the batches themselves: the chain of this profile's device in the person's vault,
 * and, for each child profile this device hosts (`hosted`, its person and device) with a guardian link to this person, that child device's chain in the
 * child's vault, only the batches whose signer is this person (spec 15 §3: the guardian's device signs them in the child pass).
 */
export function sessionView(session: StampSession, hosted: () => readonly { person: string; device: string }[], rng: Rng): StampView {
  const { person, device } = session.profile;
  const stampedMemo = new WeakMap<Snapshot, Set<string>>();
  const bookkeepingMemo = new WeakMap<Snapshot, Map<string, boolean>>();
  const factsMemo = new WeakMap<Snapshot, Map<string, LedgerFact[]>>();
  /** B1: every entry of the batch (one per counter in its range, SHA-256(salt ‖ fact id)) matched to a held fact of that device that is bookkeeping. A counter whose fact is not held here, or cannot be read, counts as real work. */
  const onlyBookkeeping = (s: Snapshot, c: Candidate): boolean => {
    const dev = c.chain.slice(0, c.chain.indexOf('|'));
    const b = s.ledger.chainFor(dev, c.owner).find((x) => x.eventId === c.batch);
    if (!b) return false;
    let byCounter = factsMemo.get(s);
    if (!byCounter) {
      factsMemo.set(s, (byCounter = new Map()));
      for (const f of s.ledger.facts.values()) {
        const k = `${f.author}:${f.counter}`;
        byCounter.set(k, [...(byCounter.get(k) ?? []), f]);
      }
    }
    return b.hashes.every((h, i) => {
      const f = byCounter.get(`${dev}:${b.range[0] + i}`)?.find((x) => batchHash(b.salt, x.id) === h);
      return f !== undefined && bookkeepingContent(f.content);
    });
  };
  const snap = (): Snapshot | null => (session.closed ? null : session.snapshot());
  const chain = (s: Snapshot, dev: string, owner: string, signer: string | null): Candidate[] =>
    s.ledger.chainFor(dev, owner).filter((b) => signer === null || b.signer === signer).map((b) => ({ batch: b.eventId, owner, chain: `${dev}|${owner}`, n: b.n, at: b.event.created_at }));
  const mine = (s: Snapshot): Candidate[] => {
    const out = chain(s, device, person, null);
    for (const c of hosted()) if (c.person !== person && linkedGuardians(s.ledger.record, c.person).has(person)) out.push(...chain(s, c.device, c.person, person));
    return out;
  };
  return {
    writable: () => {
      try {
        return !session.closed && session.fathom().writable;
      } catch {
        return false;
      }
    },
    mine: () => {
      const s = snap();
      return s ? mine(s) : [];
    },
    bookkeeping: (c) => {
      const s = snap();
      if (!s) return false;
      let memo = bookkeepingMemo.get(s);
      if (!memo) bookkeepingMemo.set(s, (memo = new Map()));
      const known = memo.get(c.batch);
      if (known !== undefined) return known;
      const answer = onlyBookkeeping(s, c);
      memo.set(c.batch, answer);
      return answer;
    },
    stamped: (owner, batch) => {
      const s = snap();
      if (!s) return false;
      let set = stampedMemo.get(s);
      if (!set) stampedMemo.set(s, (set = new Set((liveItems(s).get('timestamp') ?? []).map((i) => `${i.owner}|${str(i.fields.batch)}`))));
      return set.has(`${owner}|${batch}`);
    },
    save: (owner, batch, ots) => {
      const s = snap();
      if (!s) return Promise.resolve('later');
      const tier = s.ledger.record.children.some((c) => c.pubkey === owner) ? 'own' : 'family';
      return saveTimestamp(session.fathom(), owner, tier, batch, toHex(rng.bytes(16)), ots);
    },
    subscribe: (fn) => session.subscribeSnapshot(() => fn()),
  };
}
