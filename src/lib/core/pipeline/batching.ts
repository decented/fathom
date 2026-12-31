import { toHex } from '../bytes';
import { buildBatchTemplate, MAX_BATCH_IDS } from '../batches/batch';
import { clampCreatedAt, KIND_FACT } from '../events/fact-event';
import type { EventTemplate, KV, Rng } from '../ports';
import { type DeletedRow, type EventRow, META, type Store } from '../store/store';
import type { Snapshot } from './rebuild';

// Batching (spec 03 §3-4; M1c Task 10): when a batch is due and what it covers. Pure apart from `rng`.

/** spec 03 §3 cadence: 24 hours since the device's last batch, or 200 facts waiting. */
export const BATCH_EVERY_SEC = 86_400;
export const BATCH_AFTER_FACTS = 200;

/**
 * Whether a fact counts in anything a person sees, and in what makes a first batch due (spec 03 §3). A device's own `batch` facts don't: each sits just past the batch before it, and counting them would make an idle
 * device ask for a batch of a batch every day. A `device.session` fact doesn't (M5 task 10a): it names a connection and holds nothing the person wrote. Both are still covered by a batch, and cut logic is unchanged:
 * this is about counting and what is due, never about validity. A caller holding a row it can't read counts it.
 */
export const countedContent = (content: { type: string }): boolean => content.type !== 'batch' && content.type !== 'device.session';

/**
 * A fact that never waits for a batch of its own (spec 03 §3): a device's `batch` facts, as above, and its `timestamp` facts (03 §5, M7 finish B1). A timestamp is written after
 * its batch was stamped; if it made the next batch due, that batch would be stamped and write another timestamp, a day at a time for ever. Both are still covered by the next batch
 * the device's other facts make due. Not a change to `countedContent`: a removal still counts a `timestamp` past its cut.
 */
export const notWaiting = (content: { type: string }): boolean => content.type === 'batch' || content.type === 'timestamp';

/** What the timestamp service never stamps on its own (03 §5, M7 finish B1): a batch whose facts are all of these covers nothing the person wrote. */
export const bookkeepingContent = (content: { type: string }): boolean => !countedContent(content) || content.type === 'timestamp';

/**
 * How many rows of the device are held past the end of its valid chain, however they fared: what a removal at its last batch would cut (spec 02 §2). `countedContent` leaves out a batch and a session, and a row that
 * can't be read, or that the ledger didn't accept, counts, except the twin of a row at the same counter that the ledger kept (`duplicate-counter`). Not what makes a batch due (`batchDue` reads accepted facts).
 * `end`: the counter a removal really cuts at, where one is made already and later batches are past it.
 */
export function heldPastChain(s: Snapshot, device: string, person: string, end?: number): number {
  const chain = s.ledger.chainFor(device, person);
  const lastEnd = end ?? chain[chain.length - 1]?.range[1] ?? 0;
  // Of two rows at one counter the ledger keeps one and refuses the other `duplicate-counter`; the person wrote one item there, so the refused twin is not told (as `cutAway` and `HeldFact.beyondCut` have it).
  return s.ledger.heldFacts(device).filter((f) => f.counter > lastEnd && !(f.status.kind === 'refused' && f.status.reason === 'duplicate-counter') && (f.content === null || countedContent(f.content))).length;
}

/** The end of the device's valid batch chain for this person, and the next position (spec 03 §3: ranges are contiguous). */
function chainEnd(s: Snapshot, device: string, person: string): { lastEnd: number; n: number; prev: string | null } {
  const chain = s.ledger.chainFor(device, person);
  const last = chain[chain.length - 1];
  return { lastEnd: last ? last.range[1] : 0, n: chain.length + 1, prev: last ? last.eventId : null };
}

/** A device's facts that wait for a batch: `facts` leaves out its `batch` and `timestamp` facts (`notWaiting`), and `counted` is what `countedContent` keeps of the rest. */
export interface WaitingFacts {
  facts: number;
  counted: number;
}

/** The cadence (spec 03 §3) over what waits, the one rule for the pure `batchDue` below and the sync panel (the session's `batchDue` adds a signed item for the next position to it): `dueAtSec` is when it falls due, now if due, and null if nothing is on its way to being due. */
export function batchCadence(waiting: WaitingFacts, nowSec: number, lastBatchAtSec: number | null): { due: boolean; dueAtSec: number | null } {
  if (waiting.facts === 0) return { due: false, dueAtSec: null };
  if (waiting.facts >= BATCH_AFTER_FACTS) return { due: true, dueAtSec: nowSec };
  // Never batched: any counted fact makes the first batch due. A `device.session` fact on its own waits, and a device's first batch spent on it would leave its first real entry past the cut for up to a day; the first other fact's batch covers both.
  if (lastBatchAtSec === null) return waiting.counted > 0 ? { due: true, dueAtSec: nowSec } : { due: false, dueAtSec: null };
  // Once a batch exists a `device.session` fact falls due like any other: an idle device's new key gets covered, or a removal at its last batch would name the old connection.
  const at = lastBatchAtSec + BATCH_EVERY_SEC;
  return nowSec >= at ? { due: true, dueAtSec: nowSec } : { due: false, dueAtSec: at };
}

/** A device's facts past the end of its valid chain. */
function waitingFacts(s: Snapshot, device: string, person: string): WaitingFacts {
  const { lastEnd } = chainEnd(s, device, person);
  const waiting: WaitingFacts = { facts: 0, counted: 0 };
  for (const f of s.ledger.facts.values()) {
    if (f.author !== device || f.counter <= lastEnd || notWaiting(f.content)) continue;
    waiting.facts++;
    if (countedContent(f.content)) waiting.counted++;
  }
  return waiting;
}

/** How many of a device's facts no batch of its valid chain covers yet, as a person is told it (`countedContent`). */
export const unconfirmedCount = (s: Snapshot, device: string, person: string): number => waitingFacts(s, device, person).counted;

/** Whether anything of the device's waits for a batch that isn't one itself: asked where a flow comes by again and again, as each batch it signs is a fact of its own that the next would cover (`notWaiting`). */
export const waitsForBatch = (s: Snapshot, device: string, person: string): boolean => waitingFacts(s, device, person).facts > 0;

/** Whether the device should ask for a batch now (spec 03 §3 cadence): `batchCadence` over its facts past the end of its chain. `lastBatchAtSec` null means it has never batched. */
export function batchDue(s: Snapshot, device: string, person: string, nowSec: number, lastBatchAtSec: number | null): boolean {
  return batchCadence(waitingFacts(s, device, person), nowSec, lastBatchAtSec).due;
}

/**
 * The template of the device's next batch, or null when it has nothing to batch (spec 03 §3). It covers the counters
 * after the end of the device's valid chain up to the highest counter held, at most 300, every counter in range: the ids
 * come from the device's own stored facts and from its `deleted` rows, so a fact deleted since (spec 05 §7) is still
 * covered and the chain stays intact. `created_at` is the device clock clamped by the latest relay time (spec 05 §3).
 * The salt is drawn from `rng` only once there is something to cover. With `after` it continues from that batch (its range end, the next `n`, its event id) instead of the ledger's chain.
 */
export function nextBatchTemplate(
  s: Snapshot,
  rows: readonly EventRow[],
  device: string,
  person: string,
  rng: Rng,
  nowSec: number,
  opts: { deleted?: readonly DeletedRow[]; latestRelaySec?: number | null; after?: { lastEnd: number; n: number; prev: string } } = {},
): EventTemplate | null {
  // `after`: the batch is chained after one that is not in the ledger yet (a recovery's closing batches, spec 02 §2 "Closing batches are chained").
  const { lastEnd, n, prev } = opts.after ?? chainEnd(s, device, person);
  const byCounter = new Map<number, string>();
  // spec 05 §3: of two facts from one device with the same `c`, the one a batch of its valid chain covers is kept, else the
  // lower event id. Past the chain end nothing is batched yet, so the lower id is the one kept; the other is not covered.
  const add = (c: number | null, id: string): void => {
    if (c === null) return;
    const had = byCounter.get(c);
    if (had === undefined || id < had) byCounter.set(c, id);
  };
  // Own facts only (gift wraps and others' facts have no part in this device's counters).
  for (const r of rows) if (r.kind === KIND_FACT && r.author === device) add(r.c, r.id);
  for (const d of opts.deleted ?? []) if (d.type === 'event' && d.author === device) add(d.c, d.id);

  let maxC = 0;
  for (const c of byCounter.keys()) maxC = Math.max(maxC, c);
  if (maxC <= lastEnd) return null;

  const ids: string[] = [];
  for (let c = lastEnd + 1; c <= Math.min(maxC, lastEnd + MAX_BATCH_IDS); c++) {
    const id = byCounter.get(c);
    // spec 03 §3: a batch has one entry for every counter in its range. A counter held neither as a stored fact nor as a
    // deleted one is a fact this device never stored, which cannot happen under the save ordering (03 §2: a counter is
    // taken only by a stored fact), so the range stops just before it rather than claim a hole. A counter held twice is no hole: it is covered by the id 05 §3 keeps.
    if (id === undefined) break;
    ids.push(id);
  }
  if (ids.length === 0) return null;

  return buildBatchTemplate({
    device,
    n,
    prev,
    range: [lastEnd + 1, lastEnd + ids.length],
    factIds: ids,
    saltHex: toHex(rng.bytes(16)),
    createdAt: clampCreatedAt(nowSec, opts.latestRelaySec ?? null),
  });
}

/** The queue item id of the device's batch at position n (spec 03 §3: stable, so retries resend the same template). */
export const batchQueueId = (device: string, n: number): string => `batch:${device}:${n}`;

/**
 * A KV kept in one `meta` key of the store, so the sign queue survives a restart without a second database. The caller
 * is the single writer of the store (the session), and every operation runs one at a time.
 */
export function storeKV(store: Store, metaKey: string): KV {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const read = async (): Promise<Record<string, string>> => {
    const raw = await store.meta(metaKey);
    if (raw === null) return {};
    try {
      const o: unknown = JSON.parse(raw);
      if (typeof o === 'object' && o !== null && !Array.isArray(o)) return Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => typeof e[1] === 'string'));
    } catch {
      // A corrupt queue is an empty one: its items are rebuilt from the facts on the next request.
    }
    return {};
  };
  const write = (m: Record<string, string>): Promise<void> => store.commit({ meta: { [metaKey]: Object.keys(m).length === 0 ? null : JSON.stringify(m) } });
  return {
    get: (key) => serial(async () => (await read())[key] ?? null),
    put: (key, value) =>
      serial(async () => {
        await write({ ...(await read()), [key]: value });
      }),
    delete: (key) =>
      serial(async () => {
        const m = await read();
        if (key in m) {
          delete m[key];
          await write(m);
        }
      }),
    keys: (prefix) => serial(async () => Object.keys(await read()).filter((k) => k.startsWith(prefix)).sort()),
  };
}

/** The latest relay time seen, or null (spec 05 §3); same reading as save's. */
export async function latestRelaySec(store: Store): Promise<number | null> {
  const raw = await store.meta(META.latestRelaySec);
  return raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : null;
}
