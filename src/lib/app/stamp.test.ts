import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toHex } from '../core/bytes';
import { BLOCK_940000 } from '../../../test/fixtures/bitcoin-block-940000';
import { readProof } from '../core/proof/ots';
import { fakeCalendars, type FakeCalendars } from '../../../test/fixtures/fake-calendars';
import endpoints from './proof-endpoints.json';
import { timestampsKey } from './device-db';
import {
  BACKFILL_LIMIT,
  backfill,
  backoffSec,
  batchFloor,
  COMPLETE_WAIT_SEC,
  createStamper,
  estimatedHeight,
  FLOOR_BLOCK,
  fresh,
  heightCeiling,
  MAX_ITEMS,
  MAX_REPLY_BYTES,
  MAX_REQUESTS_PER_RUN,
  REQUEST_TIMEOUT_MS,
  SUBMIT_GIVE_UP_SEC,
  UPGRADE_GIVE_UP_SEC,
  upgradeOrigin,
  type Candidate,
  type StampView,
} from './stamp';
import { calendarFetch } from '../platform/browser/calendar-fetch';

// The stamping service (M7 finish, D5 and D6) against stand-in calendars (test/fixtures/fake-calendars.ts) and a stand-in view of the session; the
// real session and the real save path are in stamp-app.test.ts. No test here touches a live server.

const PERSON = 'aa'.repeat(32);
const DEVICE = 'dd'.repeat(32);
const HOUR = 3600;
/** The rig's clock, after the pinned floor block (M3 b), and a block height the calendars may name just after a batch submitted at that time. */
const NOW = 1_800_000_000;
const MINED = estimatedHeight(NOW) + 200;
const cand = (i: number, extra: Partial<Candidate> = {}): Candidate => ({ batch: i.toString(16).padStart(64, '0'), owner: PERSON, chain: `${DEVICE}|${PERSON}`, n: i, at: 1_000_000 + i, ...extra });
const pinned = new Set(endpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]).map((u) => new URL(u).origin));

interface Rig {
  cals: FakeCalendars;
  settings: Map<string, string>;
  view: StampView & { minePool: Candidate[]; stampedSet: Set<string>; bookkeepingSet: Set<string>; saved: { owner: string; batch: string; ots: string }[]; changed(): void; writableNow: boolean };
  clock: { now: number; nowSeconds(): number };
  timers: { at: number; fn: () => void }[];
  stamper: ReturnType<typeof createStamper>;
  state(): { items: { batch: string; branches: { cal: number }[]; tries: number; next: number; done: number | null; bad: number[] }[]; seen: Record<string, number> } | null;
}

function rig(opts: { role?: string; mine?: Candidate[]; on?: boolean } = {}): Rig {
  const cals = fakeCalendars();
  const settings = new Map<string, string>();
  const clock = { now: NOW, nowSeconds: () => clock.now };
  const timers: { at: number; fn: () => void }[] = [];
  const listeners = new Set<() => void>();
  let seq = 0;
  const view = {
    minePool: opts.mine ?? [],
    stampedSet: new Set<string>(),
    bookkeepingSet: new Set<string>(),
    saved: [] as { owner: string; batch: string; ots: string }[],
    writableNow: true,
    writable: () => view.writableNow,
    mine: () => view.minePool,
    stamped: (owner: string, batch: string) => view.stampedSet.has(`${owner}|${batch}`),
    bookkeeping: (c: Candidate) => view.bookkeepingSet.has(c.batch),
    save: async (owner: string, batch: string, ots: string) => {
      if (view.stampedSet.has(`${owner}|${batch}`)) return 'exists' as const;
      view.saved.push({ owner, batch, ots });
      view.stampedSet.add(`${owner}|${batch}`);
      return 'saved' as const;
    },
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    changed: () => listeners.forEach((fn) => fn()),
  };
  if (opts.on) settings.set(timestampsKey('p1'), JSON.stringify({ v: 1, on: clock.now, seen: {}, items: [] }));
  const stamper = createStamper({ id: 'p1', role: opts.role ?? 'adult' }, view, {
    settings: { setting: async (k) => settings.get(k) ?? null, putSetting: async (k, v) => void (v === null ? settings.delete(k) : settings.set(k, v)) },
    fetch: cals.fetch,
    clock,
    rng: { bytes: (n) => Uint8Array.from({ length: n }, () => ++seq % 256) },
    timers: { schedule: (ms, fn) => { const t = { at: clock.now + ms / 1000, fn }; timers.push(t); return () => timers.splice(timers.indexOf(t), 1); } },
  });
  return { cals, settings, view, clock, timers, stamper, state: () => { const raw = settings.get(timestampsKey('p1')); return raw ? JSON.parse(raw) : null; } };
}

const gets = (r: Rig) => r.cals.seen.filter((s) => s.method === 'GET');
const posts = (r: Rig) => r.cals.seen.filter((s) => s.method === 'POST');
const settle = async (r: Rig) => { await r.stamper.run(); await r.stamper.run(); };

afterEach(() => vi.useRealTimers());

describe('D5: which batches', () => {
  it('backfill is the newest 500 confirmed batches with no timestamp fact', () => {
    const pool = Array.from({ length: 700 }, (_, i) => cand(i + 1));
    const stamped = new Set([cand(700).batch, cand(650).batch]);
    const out = backfill(pool, (c) => stamped.has(c.batch));
    expect(out).toHaveLength(BACKFILL_LIMIT);
    expect(out[0]!.n).toBe(699);
    expect(out.some((c) => stamped.has(c.batch))).toBe(false);
    expect(out.map((c) => c.at)).toEqual([...out.map((c) => c.at)].sort((a, b) => b - a));
  });

  it('while on, only batches past each chain\'s mark are new; a chain not seen before goes through the newest-first bound', () => {
    const child = 'cc'.repeat(32);
    const mine = [cand(1), cand(2), cand(3), cand(4, { chain: `${child}|${child}`, owner: child, n: 1 })];
    const r = fresh(mine, { [`${DEVICE}|${PERSON}`]: 2 }, () => false, MAX_ITEMS);
    expect(r.batches.map((c) => c.n)).toEqual([3, 1]);
    expect(r.seen).toEqual({ [`${DEVICE}|${PERSON}`]: 3, [`${child}|${child}`]: 1 });
    // Minor 6: a chain first seen with 700 batches queues its newest 500, not its whole history; its mark goes to its end.
    const long = Array.from({ length: 700 }, (_, i) => cand(1000 + i, { chain: `${child}|${child}`, owner: child, n: i + 1 }));
    const first = fresh(long, {}, () => false, MAX_ITEMS);
    expect(first.batches).toHaveLength(BACKFILL_LIMIT);
    expect(Math.min(...first.batches.map((c) => c.n))).toBe(201);
    expect(first.seen).toEqual({ [`${child}|${child}`]: 700 });
    // When the bound does not fit in the room left, the chain stays unseen until it does.
    expect(fresh(long, {}, () => false, 100)).toEqual({ batches: [], seen: {} });
  });

  it('Minor 5: a full queue holds the mark at the last batch queued, and batches skipped as stamped or bookkeeping still move it', () => {
    const mine = Array.from({ length: 6 }, (_, i) => cand(i + 1));
    const r = fresh(mine, { [`${DEVICE}|${PERSON}`]: 1 }, (c) => c.n === 2, 2);
    expect(r.batches.map((c) => c.n)).toEqual([3, 4]);
    expect(r.seen).toEqual({ [`${DEVICE}|${PERSON}`]: 4 });
    expect(fresh(mine, r.seen, () => false, 0)).toEqual({ batches: [], seen: r.seen });
  });

  it('Minor 5 through the service: with the queue at its bound, a new batch waits and is queued once there is room', async () => {
    const r = rig({ mine: [cand(1)] });
    r.cals.down = new Set([...pinned]);
    await r.stamper.enable();
    await r.stamper.run();
    const st = JSON.parse(r.settings.get(timestampsKey('p1'))!);
    const filler = Array.from({ length: MAX_ITEMS - 1 }, (_, i) => ({ ...st.items[0], batch: (5000 + i).toString(16).padStart(64, '0'), next: NOW + 86_400 }));
    st.items = [...st.items.map((i: object) => ({ ...i, next: NOW + 86_400 })), ...filler];
    r.settings.set(timestampsKey('p1'), JSON.stringify(st));
    r.view.minePool = [cand(1), cand(2)];
    r.view.changed();
    await r.stamper.run();
    expect(r.state()!.items).toHaveLength(MAX_ITEMS);
    expect(r.state()!.seen[`${DEVICE}|${PERSON}`]).toBe(1);
    const roomy = r.state()!;
    roomy.items = roomy.items.slice(1);
    r.settings.set(timestampsKey('p1'), JSON.stringify(roomy));
    await r.stamper.run();
    expect(r.state()!.items.map((i) => i.batch)).toContain(cand(2).batch);
    expect(r.state()!.seen[`${DEVICE}|${PERSON}`]).toBe(2);
  });

  it('B1: a batch that covers only bookkeeping (batches, sessions, timestamps) is never queued, on turning on or later', async () => {
    const r = rig({ mine: [cand(1), cand(2)] });
    r.view.bookkeepingSet.add(cand(2).batch);
    r.cals.down = new Set([...pinned]);
    await r.stamper.enable();
    await r.stamper.run();
    expect(r.state()!.items.map((i) => i.batch)).toEqual([cand(1).batch]);
    r.view.minePool = [cand(1), cand(2), cand(3)];
    r.view.bookkeepingSet.add(cand(3).batch);
    r.view.changed();
    await r.stamper.run();
    expect(r.state()!.items.map((i) => i.batch)).toEqual([cand(1).batch]);
    expect(r.state()!.seen[`${DEVICE}|${PERSON}`]).toBe(3);
  });

  it('turning on queues the backfill of this device\'s chains, skipping batches that already have a timestamp; a batch signed later is queued once', async () => {
    const r = rig({ mine: [cand(1), cand(2), cand(3)] });
    r.view.stampedSet.add(`${PERSON}|${cand(2).batch}`);
    r.cals.down = new Set([...pinned]);
    await r.stamper.enable();
    await r.stamper.run();
    expect(r.state()!.items.map((i) => i.batch).sort()).toEqual([cand(1).batch, cand(3).batch].sort());
    r.view.minePool = [cand(1), cand(2), cand(3), cand(5)];
    r.view.changed();
    await r.stamper.run();
    expect(r.state()!.items.map((i) => i.batch)).toContain(cand(5).batch);
    await r.stamper.run();
    expect(r.state()!.items.filter((i) => i.batch === cand(5).batch)).toHaveLength(1);
  });

  it('a batch another device timestamps meanwhile is dropped without contacting anyone', async () => {
    const r = rig({ mine: [cand(1)] });
    r.cals.down = new Set([...pinned]);
    await r.stamper.enable();
    await r.stamper.run();
    r.cals.seen.length = 0;
    r.clock.now += 86_400;
    r.view.stampedSet.add(`${PERSON}|${cand(1).batch}`);
    await r.stamper.run();
    expect(r.cals.seen).toHaveLength(0);
    expect(r.state()!.items).toHaveLength(0);
  });
});

describe('D6: submission', () => {
  it('sends the blinded digest to the first two calendars, never the batch id, with the request bounds', async () => {
    const r = rig({ mine: [cand(9)] });
    await r.stamper.enable();
    await settle(r);
    expect(posts(r).map((s) => new URL(s.url).origin)).toEqual([endpoints.calendars[0]!.submit, endpoints.calendars[1]!.submit]);
    for (const s of posts(r)) {
      expect(s.body).toHaveLength(32);
      expect(toHex(s.body!)).not.toBe(cand(9).batch);
      expect(s.url).not.toContain(cand(9).batch);
      expect(s.request).toMatchObject({ maxBytes: MAX_REPLY_BYTES, timeoutMs: REQUEST_TIMEOUT_MS, accept: 'application/vnd.opentimestamps.v1' });
    }
    // Two different nonces would give two digests; one batch has one nonce, so both calendars got the same digest.
    expect(toHex(posts(r)[0]!.body!)).toBe(toHex(posts(r)[1]!.body!));
    expect(r.state()!.items[0]!.branches).toHaveLength(2);
  });

  it('a calendar that fails is replaced by the next in the list, and is not asked again in the same run', async () => {
    const r = rig({ mine: [cand(1), cand(2)] });
    r.cals.down.add(endpoints.calendars[1]!.submit);
    await r.stamper.enable();
    await settle(r);
    const asked = posts(r).map((s) => endpoints.calendars.findIndex((c) => c.submit === new URL(s.url).origin));
    expect(asked).toEqual([0, 1, 2, 0, 2]);
  });

  it('no answer backs off, and a batch with no answer for 7 days is dropped', async () => {
    const r = rig({ mine: [cand(1)] });
    r.cals.down = new Set([...pinned]);
    await r.stamper.enable();
    await r.stamper.run();
    expect(r.state()!.items[0]).toMatchObject({ tries: 1, next: r.clock.now + backoffSec(1) });
    const before = r.cals.seen.length;
    r.clock.now += 30;
    await r.stamper.run();
    expect(r.cals.seen.length, 'nothing is asked inside the backoff').toBe(before);
    expect(backoffSec(2)).toBeGreaterThan(backoffSec(1));
    expect(backoffSec(99)).toBe(6 * HOUR);
    r.clock.now += SUBMIT_GIVE_UP_SEC;
    await r.stamper.run();
    expect(r.state()!.items).toHaveLength(0);
  });
});

describe('D6: upgrade', () => {
  async function submitted(): Promise<Rig> {
    const r = rig({ mine: [cand(7)] });
    await r.stamper.enable();
    await settle(r);
    expect(r.state()!.items[0]!.branches).toHaveLength(2);
    return r;
  }

  it('waits 2 hours, then asks each branch\'s pinned upgrade host at most once in 6 hours; failure is "not yet"', async () => {
    const r = await submitted();
    r.clock.now += HOUR;
    await r.stamper.run();
    expect(gets(r)).toHaveLength(0);
    r.clock.now += HOUR;
    await r.stamper.run();
    expect(gets(r).map((s) => new URL(s.url).origin).sort()).toEqual([endpoints.calendars[0]!.upgrade[0], endpoints.calendars[1]!.upgrade[0]].sort());
    expect(r.state()!.items).toHaveLength(1);
    r.clock.now += 3 * HOUR;
    await r.stamper.run();
    expect(gets(r)).toHaveLength(2);
    r.clock.now += 3 * HOUR;
    await r.stamper.run();
    expect(gets(r)).toHaveLength(4);
    for (const s of gets(r)) expect(s.url).toMatch(/^https:\/\/[a-z.]+\/timestamp\/[0-9a-f]{64}$/);
  });

  it('both branches naming a block write one timestamp fact with both at once, then nothing more is asked for the batch', async () => {
    const r = await submitted();
    r.cals.mined = MINED;
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(1);
    const read = readProof(r.view.saved[0]!.ots, cand(7).batch);
    if (!read.ok) throw new Error(read.error);
    expect(read.commits).toBe(true);
    expect(read.attestations.map((a) => (a.kind === 'bitcoin' ? a.height : a.kind))).toEqual([MINED, MINED]);
    expect(r.state()!.items).toHaveLength(0);
    const asked = r.cals.seen.length;
    r.clock.now += 7 * HOUR;
    await r.stamper.run();
    expect(r.cals.seen.length).toBe(asked);
  });

  it('M3 (c): once one branch names a block, the other has up to a day; then one fact is written with the complete branch and the pending one', async () => {
    const r = await submitted();
    r.cals.mined = MINED;
    r.cals.slow.add(endpoints.calendars[1]!.upgrade[0]!);
    r.clock.now += 2 * HOUR;
    const completedAt = r.clock.now;
    await r.stamper.run();
    expect(r.view.saved, 'the other branch is waited for').toHaveLength(0);
    expect(r.state()!.items[0]!.done).toBe(completedAt);
    // The wait does not count toward the 14-day give-up, and the pending branch is still asked meanwhile.
    expect(Math.min(...r.timers.map((t) => t.at))).toBeLessThanOrEqual(completedAt + COMPLETE_WAIT_SEC);
    r.clock.now += 6 * HOUR;
    const before = gets(r).length;
    await r.stamper.run();
    expect(gets(r).length).toBe(before + 1);
    expect(r.view.saved).toHaveLength(0);
    r.clock.now = completedAt + COMPLETE_WAIT_SEC;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(1);
    const read = readProof(r.view.saved[0]!.ots, cand(7).batch);
    if (!read.ok) throw new Error(read.error);
    expect(read.attestations.map((a) => (a.kind === 'bitcoin' ? a.height : a.kind))).toEqual([MINED, 'pending']);
    expect(r.state()!.items).toHaveLength(0);
  });

  it('M3 (c): the second branch naming its block within the day writes the fact at once with both', async () => {
    const r = await submitted();
    r.cals.mined = MINED;
    r.cals.slow.add(endpoints.calendars[1]!.upgrade[0]!);
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(0);
    r.cals.slow.clear();
    r.clock.now += 6 * HOUR;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(1);
    const read = readProof(r.view.saved[0]!.ots, cand(7).batch);
    if (!read.ok) throw new Error(read.error);
    expect(read.attestations.map((a) => (a.kind === 'bitcoin' ? a.height : a.kind))).toEqual([MINED, MINED]);
  });

  it('M3 (b): an upgrade naming a block below the pinned floor or above the clock\'s ceiling drops that branch; it is never written', async () => {
    expect(heightCeiling(NOW)).toBe(FLOOR_BLOCK.height + Math.floor((NOW - FLOOR_BLOCK.time) / 480) + 144);
    for (const height of [1, FLOOR_BLOCK.height - 1, heightCeiling(NOW + 2 * HOUR) + 1]) {
      const r = await submitted();
      r.cals.mined = MINED;
      r.cals.minedAt.set(endpoints.calendars[0]!.upgrade[0]!, height);
      r.cals.slow.add(endpoints.calendars[1]!.upgrade[0]!);
      r.clock.now += 2 * HOUR;
      await r.stamper.run();
      expect(r.view.saved, `height ${height}`).toHaveLength(0);
      const item = r.state()!.items[0]!;
      expect(item.branches.map((b) => b.cal)).toEqual([1]);
      expect(item.bad).toEqual([0]);
      expect(item.done).toBeNull();
    }
  });

  it('M3 residual: the build floor is a real block (header, hash and time checked)', () => {
    const header = fromHex(BLOCK_940000.header, 80);
    const hash = toHex(Uint8Array.from(sha256(sha256(header))).reverse());
    expect(hash).toBe(BLOCK_940000.hash);
    // Bytes 68 to 72 are the block's time, little-endian.
    expect(new DataView(header.buffer, header.byteOffset).getUint32(68, true)).toBe(BLOCK_940000.time);
    expect(FLOOR_BLOCK).toEqual({ height: BLOCK_940000.height, time: BLOCK_940000.time });
  });

  it('M3 residual: a batch\'s floor is the height estimated at its submit time (11-minute blocks) less 1,008, never below the build floor', () => {
    expect(estimatedHeight(FLOOR_BLOCK.time + 660 * 3000)).toBe(FLOOR_BLOCK.height + 3000);
    expect(estimatedHeight(FLOOR_BLOCK.time - 10_000)).toBe(FLOOR_BLOCK.height);
    expect(batchFloor(FLOOR_BLOCK.time + 660 * 3000)).toBe(FLOOR_BLOCK.height + 3000 - 1008);
    expect(batchFloor(FLOOR_BLOCK.time + 660 * 500)).toBe(FLOOR_BLOCK.height);
    expect(batchFloor(undefined)).toBe(FLOOR_BLOCK.height);
    // At the Bitcoin pace of 10 minutes, the real height runs above the estimate, so the floor lies below the real chain.
    expect(FLOOR_BLOCK.height + Math.floor(660 * 3000 / 600)).toBeGreaterThan(batchFloor(FLOOR_BLOCK.time + 660 * 3000));
  });

  it('M3 residual: an in-range height from before the batch was submitted is refused; one just after submission is accepted; the submit time is recorded once', async () => {
    const submitAt = FLOOR_BLOCK.time + 660 * 3000;
    // Refused: submitted when the chain was about 3,000 blocks above the build floor, the calendar names 940500 (in the old global range).
    const lie = rig({ mine: [cand(7)] });
    lie.clock.now = submitAt;
    await lie.stamper.enable();
    await settle(lie);
    expect(lie.state()!.items[0]).toMatchObject({ submitted: submitAt });
    lie.cals.mined = 940_500;
    lie.cals.slow.add(endpoints.calendars[1]!.upgrade[0]!);
    lie.clock.now += 2 * HOUR;
    await lie.stamper.run();
    expect(lie.view.saved).toHaveLength(0);
    expect(lie.state()!.items[0]).toMatchObject({ submitted: submitAt, bad: [0], done: null });
    expect(lie.state()!.items[0]!.branches.map((b) => b.cal)).toEqual([1]);
    // Accepted: a realistic height just after submission, and the submit time stays the first one.
    const real = rig({ mine: [cand(7)] });
    real.clock.now = submitAt;
    await real.stamper.enable();
    await settle(real);
    real.cals.mined = estimatedHeight(submitAt) + 5;
    real.clock.now += 2 * HOUR;
    await real.stamper.run();
    expect(real.view.saved).toHaveLength(1);
  });

  it('M3 residual: an item queued before this check, with no submit time, keeps the build floor', async () => {
    const r = await submitted();
    const st = JSON.parse(r.settings.get(timestampsKey('p1'))!);
    expect(st.items[0].submitted).toBe(NOW);
    delete st.items[0].submitted;
    r.settings.set(timestampsKey('p1'), JSON.stringify(st));
    // 940500 is far below this batch's own floor (about 980,000 at NOW), but not below the build floor.
    r.cals.mined = 940_500;
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(1);
    expect(r.state()?.items.find((i) => i.batch === cand(7).batch)).toBeUndefined();
  });

  it('M3 (b): with every calendar barred for a batch and no branch left, the batch is dropped and no timer spins', async () => {
    const r = rig({ mine: [cand(7)] });
    r.cals.down.add(endpoints.calendars[2]!.submit);
    await r.stamper.enable();
    await settle(r);
    r.cals.mined = 1;
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    // Both answering calendars named a block below the floor: their branches are gone, and the third is still to be asked (with backoff).
    expect(r.state()!.items[0]).toMatchObject({ branches: [], bad: [0, 1] });
    r.cals.down.clear();
    r.cals.submitBlock.set(endpoints.calendars[2]!.submit, MINED);
    r.clock.now += 7 * HOUR;
    await r.stamper.run();
    await r.stamper.run();
    // The third answers only with an implausible submission: it fails this round; once it is barred too, nothing is left.
    const item = r.state()!.items[0];
    if (item) {
      expect(item.branches).toEqual([]);
      for (const t of r.timers) expect(t.at - r.clock.now, 'no timer a second away').toBeGreaterThanOrEqual(60);
    }
    const st = JSON.parse(r.settings.get(timestampsKey('p1'))!);
    st.items[0] = { ...st.items[0], bad: [0, 1, 2], branches: [] };
    r.settings.set(timestampsKey('p1'), JSON.stringify(st));
    r.timers.length = 0;
    await r.stamper.run();
    expect(r.state()!.items).toHaveLength(0);
    expect(r.timers.every((t) => t.at - r.clock.now >= 60)).toBe(true);
  });

  it('a batch with one branch and no other calendar left to ask waits for its upgrade, not a retry a second away', async () => {
    const r = rig({ mine: [cand(7)] });
    r.cals.down = new Set([endpoints.calendars[1]!.submit, endpoints.calendars[2]!.submit]);
    await r.stamper.enable();
    await settle(r);
    const st = JSON.parse(r.settings.get(timestampsKey('p1'))!);
    expect(st.items[0].branches.map((b: { cal: number }) => b.cal)).toEqual([0]);
    st.items[0] = { ...st.items[0], bad: [1, 2] };
    r.settings.set(timestampsKey('p1'), JSON.stringify(st));
    r.timers.length = 0;
    r.clock.now += 300;
    await r.stamper.run();
    expect(r.timers).toHaveLength(1);
    expect(r.timers[0]!.at - r.clock.now).toBeGreaterThan(HOUR);
  });

  it('M3 (b): the batch\'s floor itself and a block at the ceiling count', async () => {
    for (const height of [batchFloor(NOW), heightCeiling(NOW + 2 * HOUR)]) {
      const r = await submitted();
      r.cals.mined = height;
      r.clock.now += 2 * HOUR;
      await r.stamper.run();
      expect(r.view.saved, `height ${height}`).toHaveLength(1);
    }
  });

  it('M3 (a): a calendar answering the submission with a Bitcoin attestation is "not yet", and the next one in the list is asked', async () => {
    const r = rig({ mine: [cand(7)] });
    r.cals.submitBlock.set(endpoints.calendars[0]!.submit, MINED);
    await r.stamper.enable();
    await settle(r);
    const item = r.state()!.items[0]!;
    expect(item.branches.map((b) => b.cal)).toEqual([1, 2]);
    expect(item.done).toBeNull();
    expect(r.view.saved).toHaveLength(0);
    // Only calendars answering that way: nothing is kept, and the batch waits with backoff.
    const all = rig({ mine: [cand(8)] });
    for (const c of endpoints.calendars) all.cals.submitBlock.set(c.submit, MINED);
    await all.stamper.enable();
    await settle(all);
    expect(all.state()!.items[0]).toMatchObject({ branches: [], tries: 1 });
    expect(all.view.saved).toHaveLength(0);
  });

  it('Minor 8: an upgrade fragment that costs more than 64 KiB of replay work is refused, as "not yet"', async () => {
    const r = await submitted();
    r.cals.mined = MINED;
    for (const c of endpoints.calendars) r.cals.heavy.add(c.upgrade[0]!);
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    expect(gets(r)).toHaveLength(2);
    expect(r.view.saved).toHaveLength(0);
    expect(r.state()!.items[0]!.branches).toHaveLength(2);
    expect(r.state()!.items[0]!.done).toBeNull();
  });

  it('Minor 3: a complete proof waiting for its day is not written once another tab has turned timestamps off', async () => {
    const r = await submitted();
    r.cals.mined = MINED;
    r.cals.slow.add(endpoints.calendars[1]!.upgrade[0]!);
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    expect(r.state()!.items[0]!.done).not.toBeNull();
    r.settings.delete(timestampsKey('p1'));
    r.clock.now += COMPLETE_WAIT_SEC;
    const asked = r.cals.seen.length;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(0);
    expect(r.cals.seen.length).toBe(asked);
    expect(r.settings.has(timestampsKey('p1'))).toBe(false);
  });

  it('Minor 3: turned off in another tab during the run that would write: nothing is written', async () => {
    const r = await submitted();
    r.cals.mined = MINED;
    r.cals.onRequest = (req) => { if (!req.body) r.settings.delete(timestampsKey('p1')); };
    r.clock.now += 2 * HOUR;
    await r.stamper.run();
    expect(r.view.saved).toHaveLength(0);
  });

  it('Minor 7: when only one calendar answers, the missing second is asked again on later rounds until the 7-day limit', async () => {
    const r = rig({ mine: [cand(7)] });
    r.cals.down = new Set([endpoints.calendars[1]!.submit, endpoints.calendars[2]!.submit]);
    await r.stamper.enable();
    await settle(r);
    expect(r.state()!.items[0]!.branches.map((b) => b.cal)).toEqual([0]);
    expect(posts(r).map((s) => new URL(s.url).origin)).toEqual([0, 1, 2].map((i) => endpoints.calendars[i]!.submit));
    const asked = posts(r).length;
    r.clock.now += 30;
    await r.stamper.run();
    expect(posts(r).length, 'nothing inside the backoff').toBe(asked);
    r.cals.down.delete(endpoints.calendars[2]!.submit);
    r.clock.now += backoffSec(1);
    await r.stamper.run();
    expect(posts(r).slice(asked).map((s) => new URL(s.url).origin), 'the first already answered and is not asked again').toEqual([1, 2].map((i) => endpoints.calendars[i]!.submit));
    expect(r.state()!.items[0]!.branches.map((b) => b.cal)).toEqual([0, 2]);
    // Past the 7 days, a batch with one branch is not submitted again.
    const late = rig({ mine: [cand(8)] });
    late.cals.down = new Set([endpoints.calendars[1]!.submit, endpoints.calendars[2]!.submit]);
    await late.stamper.enable();
    await settle(late);
    const sent = posts(late).length;
    late.clock.now += SUBMIT_GIVE_UP_SEC + 1;
    await late.stamper.run();
    expect(posts(late).length).toBe(sent);
  });

  it('a pending proof with no block after 14 days is given up', async () => {
    const r = await submitted();
    r.clock.now += UPGRADE_GIVE_UP_SEC + 1;
    await r.stamper.run();
    expect(r.state()!.items).toHaveLength(0);
    expect(gets(r)).toHaveLength(0);
  });

  it('a promise naming a host outside the calendar\'s pinned upgrade list is never contacted', async () => {
    expect(upgradeOrigin(0, 'https://alice.btc.calendar.opentimestamps.org')).toBe('https://alice.btc.calendar.opentimestamps.org');
    expect(upgradeOrigin(0, 'https://finney.calendar.eternitywall.com')).toBeNull();
    expect(upgradeOrigin(0, 'https://alice.btc.calendar.opentimestamps.org/x')).toBeNull();
    expect(upgradeOrigin(0, 'http://alice.btc.calendar.opentimestamps.org')).toBeNull();
    expect(upgradeOrigin(0, 'https://evil.example')).toBeNull();
    const r = rig({ mine: [cand(3)] });
    r.cals.pendingUri.set(endpoints.calendars[0]!.submit, 'https://evil.example');
    r.cals.pendingUri.set(endpoints.calendars[1]!.submit, endpoints.calendars[0]!.upgrade[0]!);
    r.cals.pendingUri.set(endpoints.calendars[2]!.submit, 'https://calendar.invalid');
    await r.stamper.enable();
    await settle(r);
    r.clock.now += 3 * HOUR;
    await r.stamper.run();
    for (const s of r.cals.seen) expect(pinned.has(new URL(s.url).origin)).toBe(true);
    expect(gets(r)).toHaveLength(0);
    expect(r.state()!.items[0]!.branches).toHaveLength(0);
  });
});

describe('off, and child profiles', () => {
  it('setting off: no request at all', async () => {
    const r = rig({ mine: [cand(1)] });
    await r.stamper.run();
    r.view.changed();
    await r.stamper.run();
    expect(r.cals.seen).toHaveLength(0);
    expect(await r.stamper.isOn()).toBe(false);
  });

  it('a child profile never reads the setting nor contacts anything, even with a queue stored', async () => {
    const r = rig({ role: 'child', mine: [cand(1)], on: true });
    await r.stamper.enable();
    await r.stamper.run();
    expect(r.cals.seen).toHaveLength(0);
    expect(await r.stamper.isOn()).toBe(false);
  });

  it('turning off aborts what is in flight, deletes the queue, and the late answer neither rewrites it nor saves', async () => {
    const r = rig({ mine: [cand(1)] });
    r.cals.hang = true;
    await r.stamper.enable();
    const running = r.stamper.run();
    await vi.waitFor(() => expect(r.cals.seen.length).toBeGreaterThan(0));
    await r.stamper.disable();
    await running;
    expect(r.settings.has(timestampsKey('p1'))).toBe(false);
    r.cals.hang = false;
    const asked = r.cals.seen.length;
    r.clock.now += 7 * HOUR;
    await r.stamper.run();
    expect(r.cals.seen.length).toBe(asked);
    expect(r.view.saved).toHaveLength(0);
    expect(r.timers).toHaveLength(0);
  });

  it('turning it on again while the old run is still winding down starts a run of its own', async () => {
    const r = rig({ mine: [cand(1)] });
    r.cals.hang = true;
    await r.stamper.enable();
    await vi.waitFor(() => expect(r.cals.seen.length).toBeGreaterThan(0));
    await r.stamper.disable();
    r.cals.hang = false;
    r.cals.seen.length = 0;
    await r.stamper.enable();
    await vi.waitFor(() => expect(r.state()?.items[0]?.branches).toHaveLength(2));
    expect(posts(r)).toHaveLength(2);
  });

  it('turned off in another tab mid-run: no further request, and the queue is not written back', async () => {
    const r = rig({ mine: [cand(1), cand(2), cand(3)] });
    r.cals.onRequest = () => r.settings.delete(timestampsKey('p1'));
    await r.stamper.enable();
    await settle(r);
    expect(r.cals.seen).toHaveLength(1);
    expect(r.settings.has(timestampsKey('p1'))).toBe(false);
  });

  it('a run stopped at its request budget waits at least a minute before the next', async () => {
    const r = rig({ mine: Array.from({ length: 30 }, (_, i) => cand(i + 1)) });
    await r.stamper.enable();
    // Turning it on starts one run by itself; wait for it to stop and set its timer.
    await vi.waitFor(() => expect(r.timers).toHaveLength(1));
    expect(posts(r).length).toBeLessThanOrEqual(MAX_REQUESTS_PER_RUN);
    expect(posts(r).length).toBeGreaterThan(0);
    expect(r.timers[0]!.at - r.clock.now).toBeGreaterThanOrEqual(60);
  });

  it('a read-only tab contacts nothing', async () => {
    const r = rig({ mine: [cand(1)] });
    r.view.writableNow = false;
    await r.stamper.enable();
    await settle(r);
    expect(r.cals.seen).toHaveLength(0);
  });
});

describe('the request rules (platform/browser/calendar-fetch)', () => {
  const ok = (body: Uint8Array, headers: Record<string, string> = {}) => new Response(body as Uint8Array<ArrayBuffer>, { status: 200, headers });
  const req = { url: `${endpoints.calendars[0]!.submit}/digest`, body: new Uint8Array(32), accept: 'application/vnd.opentimestamps.v1', maxBytes: 16, timeoutMs: 20_000 };

  it('posts raw bytes with only Accept, no credentials, no redirect, no referrer, no cache', async () => {
    const seen: RequestInit[] = [];
    const f = calendarFetch((async (_u: string, init: RequestInit) => { seen.push(init); return ok(Uint8Array.of(1, 2)); }) as typeof fetch);
    expect([...(await f(req, new AbortController().signal))]).toEqual([1, 2]);
    expect(seen[0]).toMatchObject({ method: 'POST', headers: { Accept: 'application/vnd.opentimestamps.v1' }, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
    expect(seen[0]!.body).toBeInstanceOf(Uint8Array);
    expect(Object.keys(seen[0]!.headers as object)).toEqual(['Accept']);
  });

  it('refuses an address outside the pinned list or its two paths, before any request', async () => {
    const f = calendarFetch((() => { throw new Error('must not be called'); }) as unknown as typeof fetch);
    const s = new AbortController().signal;
    await expect(f({ ...req, url: 'https://evil.example/digest' }, s)).rejects.toThrow('Address not allowed');
    await expect(f({ ...req, url: `${endpoints.calendars[0]!.submit}/digest?x=1` }, s)).rejects.toThrow('Address not allowed');
    await expect(f({ ...req, url: `${endpoints.calendars[0]!.upgrade[0]}/timestamp/zz`, body: undefined }, s)).rejects.toThrow('Address not allowed');
    await expect(f({ ...req, url: `${endpoints.calendars[0]!.upgrade[0]}/timestamp/abcd` }, s)).rejects.toThrow('Address not allowed');
  });

  it('caps the reply, by its declared length and by what arrives', async () => {
    const big = calendarFetch((async () => ok(new Uint8Array(17))) as unknown as typeof fetch);
    await expect(big(req, new AbortController().signal)).rejects.toThrow('Answer too large');
    const declared = calendarFetch((async () => ok(new Uint8Array(2), { 'content-length': '999999' })) as unknown as typeof fetch);
    await expect(declared(req, new AbortController().signal)).rejects.toThrow('Answer too large');
    const notFound = calendarFetch((async () => new Response('Pending', { status: 404 })) as unknown as typeof fetch);
    await expect(notFound(req, new AbortController().signal)).rejects.toThrow();
  });

  it('gives up after the timeout, and at once when the caller aborts', async () => {
    vi.useFakeTimers();
    const hang = calendarFetch(((_u: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch);
    const timed = hang(req, new AbortController().signal);
    const caught = timed.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await caught).toBe('aborted');
    const stop = new AbortController();
    const aborted = hang(req, stop.signal).catch((e: Error) => e.message);
    stop.abort();
    expect(await aborted).toBe('aborted');
  });
});
