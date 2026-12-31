import { describe, expect, it } from 'vitest';
import { FINITE_RECEIVE_MAX_AUTHORS } from '../core/sync/finite-receive-types';
import { PAGE_LIMIT, PAGES_PER_PASS, type PageRead } from './catch-up-paging';
import { LONG_SWEEP_SEC } from './facts-by-author';
import { noticesVerdict, NOTICE_ROUNDS, NOTICE_TURN_SEC, readNotices, type Apart, type NoAnswer, type NoticeRelay } from './notice-reading';

// The notices of removals on one relay, asked for from the beginning every time (spec 05 §6).

const NOW = 1_800_000_000, A = 'aa'.repeat(32), B = 'bb'.repeat(32), T = 'ee'.repeat(32);
type Row = { by: string; at: number; id: string };
const rows = (by: string, count: number, from: number): Row[] => Array.from({ length: count }, (_, n) => ({ by, at: from + n, id: `${by.slice(0, 2)}${n.toString(16).padStart(62, '0')}` }));
/** A relay as NIP-01 says: newest first, then the lower id, at most `limit`, or `most` where it gives fewer. `fails`: from which question on it no longer answers. */
function relay(held: Row[], o: { fails?: number; most?: number } = {}) {
  const asked: { authors: readonly string[]; since: number; until?: number }[] = [], got = new Set<string>();
  const pass = (apart: Apart, authors: readonly string[], alive = () => true, rest: readonly string[] = []) => readNotices(apart, { authors, rest, now: () => NOW, alive, async page(who, span): Promise<PageRead | null> {
    if (o.fails !== undefined && asked.length >= o.fails) return null;
    asked.push({ authors: who, since: span.since, ...(span.until === undefined ? {} : { until: span.until }) });
    const page = held.filter((row) => who.includes(row.by) && row.at >= span.since && row.at <= (span.until ?? Infinity)).sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, Math.min(span.limit, o.most ?? Infinity));
    for (const row of page) got.add(row.id);
    return { ids: page.map((row) => row.id), oldest: page.at(-1)?.at ?? null, newest: page[0]?.at ?? null };
  } });
  return { asked, got, pass };
}

describe('reading a relay\'s notices', () => {
  it('asks for all devices in one question, back to the beginning, and does so again every time', async () => {
    const held = [...rows(A, 3, NOW - 90), ...rows(B, 2, NOW - 80)], r = relay(held), state = new Map() as Apart, first = await r.pass(state, [A, B]);
    expect(first).toEqual({ ended: new Set([A, B]), answered: true }); expect(r.got.size).toBe(5); expect(r.asked.every(({ authors, since }) => authors.length === 2 && since === 0)).toBe(true);
    // One written long ago and sent only now lies far below what was read before.
    held.push({ by: A, at: NOW - 3 * 86400, id: 'late'.padEnd(64, '0') }); const before = r.asked.length; await r.pass(state, [A, B]);
    expect(r.got).toContain('late'.padEnd(64, '0')); expect(r.asked[before]!.since).toBe(0); expect(r.asked[before]!.until).toBeGreaterThanOrEqual(NOW);
  });
  it('asks one by one, a page each in turn, only where the question for all has no end: what one device wrote holds up nobody else', async () => {
    const held = [...rows(T, 5000, NOW - 5000), ...rows(A, 3, 1000), ...rows(B, 40, 2000)], r = relay(held), state = new Map() as Apart, first = await r.pass(state, [A, B, T]);
    expect(first.answered).toBe(true); expect(first.ended).toEqual(new Set([A, B])); expect([...r.got].filter((id) => !id.startsWith('ee'))).toHaveLength(43);
    const alone = r.asked.slice(PAGES_PER_PASS).map(({ authors }) => authors); expect(alone.every((authors) => authors.length === 1)).toBe(true); expect(alone.slice(0, 4).map(([who]) => who)).toEqual([A, B, T, A]);
    // T has no end after ten pages, and stays by itself; the others are asked for together again.
    expect([...state.keys()]).toEqual([T]); expect(state.get(T)!.rounds).toBe(NOTICE_ROUNDS);
    const before = r.asked.length, again = await r.pass(state, [A, B, T]); expect(again.ended).toEqual(new Set([A, B])); expect(r.asked[before]!.authors).toEqual([A, B]); expect(r.asked.length - before).toBeLessThanOrEqual(NOTICE_ROUNDS + 5);
    // It goes on where it was with T, so all of it is read in time.
    let whole = false; for (let pass = 0; pass < 30 && !whole; pass++) whole = (await r.pass(state, [A, B, T])).ended.has(T);
    expect(whole).toBe(true); expect(r.got.size).toBe(5043); expect([...state.keys()]).toEqual([T]);
    // Once read to its end it is read from the beginning again, so one that T sent late is found too.
    const late = 'late'.padEnd(64, '0'); held.push({ by: T, at: 500, id: late }); for (let pass = 0; pass < 30 && !r.got.has(late); pass++) await r.pass(state, [A, B, T]); expect(r.got).toContain(late);
  });
  it('finds a notice that shares its second with more of another device\'s than a page holds, however few the relay gives at a time', async () => {
    for (const most of [PAGE_LIMIT, 5]) {
      // T's have the lower ids, so they come first in every page that holds the second.
      const flood = Array.from({ length: PAGE_LIMIT + 8 }, (_, n) => ({ by: T, at: 1000, id: `00${n.toString(16).padStart(62, '0')}` })), r = relay([...flood, { by: A, at: 1000, id: 'ff'.repeat(32) }, ...rows(B, 3, 2000)], { most }), state = new Map() as Apart, first = await r.pass(state, [A, B, T]);
      expect(r.got).toContain('ff'.repeat(32)); expect(first.answered).toBe(true); expect([...first.ended]).toEqual(expect.arrayContaining([A, B]));
    }
  });
  it('counts a second fuller than a page as read for nobody but the device that filled it, among the keys of waiting hellos too', async () => {
    const flood = Array.from({ length: PAGE_LIMIT + 8 }, (_, n) => ({ by: T, at: 1000, id: `00${n.toString(16).padStart(62, '0')}` })), r = relay([...flood, { by: A, at: 1000, id: 'ff'.repeat(32) }]), { ended } = await r.pass(new Map() as Apart, [B], undefined, [A, T]);
    expect(ended).toEqual(new Set([A, B, T])); expect(r.asked.some(({ authors }) => authors.length === 1 && authors[0] === A)).toBe(true); expect(r.got).toContain('ff'.repeat(32));
  });
  it('asks nobody by itself for a second that a page holds whole', async () => {
    for (const held of [rows(A, 1, 1000), [...rows(A, 1, 1000), ...rows(B, 2, 1000).map((row) => ({ ...row, at: 1000 })), ...rows(T, 1, 3000)]]) { const r = relay(held), first = await r.pass(new Map() as Apart, [A, B, T]); expect(first.ended).toEqual(new Set([A, B, T])); expect(r.got.size).toBe(held.length); expect(r.asked.every(({ authors }) => authors.length === 3)).toBe(true); }
  });
  it('counts nobody as read where the relay stops answering, and starts from the beginning the next time', async () => {
    const held = rows(A, PAGE_LIMIT * 2, NOW - 500), state = new Map() as Apart, cut = relay(held, { fails: 1 });
    expect(await cut.pass(state, [A, B])).toEqual({ ended: new Set(), answered: false });
    const r = relay(held); expect((await r.pass(state, [A, B])).ended).toEqual(new Set([A, B])); expect(r.got.size).toBe(PAGE_LIMIT * 2);
  });
  it('counts nobody as read once it is told to stop', async () => {
    const state = new Map() as Apart; expect(await relay(rows(A, 2, 5)).pass(state, [A], () => false)).toEqual({ ended: new Set(), answered: false });
  });
  it('asks one by one where there are more devices than one question may name', async () => {
    const many = Array.from({ length: FINITE_RECEIVE_MAX_AUTHORS + 1 }, (_, n) => n.toString(16).padStart(64, '0')), r = relay([]), state = new Map() as Apart;
    expect((await r.pass(state, many)).ended.size).toBe(many.length); expect(r.asked.every(({ authors }) => authors.length === 1)).toBe(true);
  });
});

describe('a relay on which one device\'s notices can\'t be read', () => {
  const S = '55'.repeat(32);
  /** Every question that would bring something of T's ends without a page, as after a notice no reader takes. `sec`: how long a page of T's takes. */
  function odd(o: { answers?: (who: readonly string[], n: number) => PageRead | NoAnswer | undefined; sec?: number } = {}) {
    const asked: (readonly string[])[] = [], state = new Map() as Apart; let now = NOW;
    const pass = (authors: readonly string[], doubted = false) => readNotices(state, { authors, self: S, doubted, now: () => now, alive: () => true, async page(who): Promise<PageRead | NoAnswer> {
      asked.push(who); if (who.includes(T)) now += o.sec ?? 0;
      const own = o.answers?.(who, asked.length); if (own !== undefined) return own;
      return who.includes(T) ? null : { ids: [], oldest: null, newest: null };
    } });
    return { asked, state, pass };
  }
  it('is still read for all the others: this device\'s own, asked for alone, show that the relay is there', async () => {
    const r = odd(), first = await r.pass([A, T, B]);
    expect(first).toEqual({ ended: new Set([A, B]), answered: true }); expect(r.asked.slice(0, 3)).toEqual([[A, T, B], [S], [A]]);
    expect([...r.state.keys()]).toEqual([T]); expect(r.state.get(T)).toMatchObject({ rounds: NOTICE_ROUNDS, long: NOW });
  });
  it('is left after two questions where it doesn\'t answer those either, and after one for which there was no free place; nothing is counted against anybody', async () => {
    const gone = odd({ answers: () => null }); expect(await gone.pass([A, T])).toEqual({ ended: new Set(), answered: false, out: 'fails' }); expect(gone.asked).toEqual([[A, T], [S]]); expect(gone.state.size).toBe(0);
    // Asked again later, for this device's own first.
    expect((await gone.pass([A, T], true)).answered).toBe(false); expect(gone.asked.slice(2)).toEqual([[S]]);
    const full = odd({ answers: () => 'busy' }); expect(await full.pass([A, T])).toEqual({ ended: new Set(), answered: false, out: 'busy' }); expect(full.asked).toHaveLength(1);
  });
  it('that falls silent midway is asked for each by itself the next time, those asked least first; a page that failed is a round for that device', async () => {
    let up = true; const r = odd({ answers: (who, n) => (n === 1 ? { ids: ['1'.repeat(64)], oldest: 9, newest: 9 } : up ? undefined : null) });
    up = false; expect((await r.pass([T, A])).answered).toBe(false); expect([...r.state].map(([who, own]) => [who, own.rounds])).toEqual([[T, 0], [A, 0]]);
    up = true; let left = 3; const later = odd({ answers: () => (left-- > 0 ? undefined : null) }); later.state.set(T, { cursor: { since: 0 }, rounds: 0 }); later.state.set(A, { cursor: { since: 0 }, rounds: 0 }); later.state.set(B, { cursor: { since: 0 }, rounds: 0 });
    expect(await later.pass([T, A, B])).toEqual({ ended: new Set([A]), answered: false }); expect(later.asked).toEqual([[T], [S], [A], [B], [S]]); expect(later.state.get(T)!.rounds).toBe(1);
    left = 99; later.asked.splice(0); later.state.get(B)!.rounds = 0; expect((await later.pass([T, B])).ended).toEqual(new Set([B])); expect(later.asked[0]).toEqual([B]);
  });
  it('gives the others their turn though one device takes the whole minute: who wasn\'t asked has no round, and goes first the next time', async () => {
    const r = odd({ sec: NOTICE_TURN_SEC }), first = await r.pass([T, A]);
    expect(first).toEqual({ ended: new Set(), answered: true }); expect([...r.state].map(([who, own]) => [who, own.rounds])).toEqual([[T, 0], [A, 0]]);
    const second = await r.pass([T, A]); expect(second.ended).toEqual(new Set()); expect([r.state.get(T)!.rounds, r.state.get(A)!.rounds]).toEqual([1, 0]);
    r.asked.splice(0); const third = await r.pass([T, A]); expect(third.ended).toEqual(new Set([A])); expect(r.asked).toEqual([[A], [T]]);
    for (let pass = 0; pass < NOTICE_ROUNDS; pass++) await r.pass([T, A]); expect(r.state.get(T)!.long).toBeGreaterThan(NOW); expect(r.state.has(A)).toBe(false);
  });
  it('asks for the keys of waiting hellos a few at a time, all in one pass, so that what one brought spoils few questions', async () => {
    const waiting = Array.from({ length: 40 }, (_, n) => (n + 1).toString(16).padStart(64, '0')), asked: (readonly string[])[] = [], state = new Map() as Apart;
    const page = async (who: readonly string[]) => { asked.push(who); return who.includes(waiting[20]!) ? null : { ids: [], oldest: null, newest: null }; };
    const { ended } = await readNotices(state, { authors: [A, B], rest: waiting, self: S, page, now: () => NOW, alive: () => true });
    expect(asked.slice(0, 5).map((who) => who.length)).toEqual([2, 16, 16, 1, 8]); expect(ended).toEqual(new Set([A, B, ...waiting.filter((_, n) => n !== 20)])); expect([...state.keys()]).toEqual([waiting[20]]);
    // Where the minute is over before all were asked for, each is asked for by itself the next time, and none has had a round.
    let now = NOW; const slow = new Map() as Apart; const first = await readNotices(slow, { authors: [A, B], rest: waiting, self: S, now: () => now, alive: () => true, async page() { now += NOTICE_TURN_SEC; return { ids: [], oldest: null, newest: null }; } });
    expect(first.ended).toEqual(new Set([A, B])); expect(slow.size).toBe(40); expect([...slow.values()].every(({ rounds }) => rounds === 0)).toBe(true);
  });
});

describe('whether the notices are read (spec 04 §5)', () => {
  const at = (says: NoticeRelay['says'], ended: string[], long: string[] = [], since = NOW): NoticeRelay => ({ says, ended: new Set(ended), apart: new Map(long.map((who) => [who, { cursor: { since: 0 }, rounds: NOTICE_ROUNDS, long: since }])), whole: { since: 0 }, since: NOW });
  /** One that gives no notices: what it does with facts, and since when it counts as one that never will. */
  const failed = (facts: boolean | undefined, long?: number, since = NOW): NoticeRelay => ({ ...at('fails', []), since, ...(facts === undefined ? {} : { facts }), whole: { since: 0, ...(long === undefined ? {} : { long }) } });
  const says = (relays: (NoticeRelay | undefined)[], authors = [A, T], now = NOW) => { const { read, behind } = noticesVerdict(relays, authors, now); return read ? behind : 'no'; };
  it('takes every device\'s end on every relay that answers; one not asked yet holds everything', () => {
    expect(says([at('answers', [A, T])])).toEqual([]); expect(says([at('answers', [A])])).toBe('no'); expect(says([at('answers', [A, T]), at('answers', [A])])).toBe('no');
    expect(says([at('answers', [A, T]), undefined])).toBe('no'); expect(says([at('answers', [A, T]), at('new', [])])).toBe('no'); expect(says([at('answers', [A, T])], [A, T, B])).toBe('no'); expect(says([])).toBe('no');
  });
  it('leaves out a relay that gives neither facts nor notices, or not within a minute, but not where every one is like that', () => {
    expect(says([at('answers', [A, T]), failed(false)])).toEqual([]); expect(says([at('answers', [A, T]), failed(false)], [A, T, B])).toBe('no'); expect(says([failed(false)])).toBe('no'); expect(says([failed(false), failed(false)])).toBe('no');
    expect(says([at('answers', [A, T]), failed(undefined)])).toBe('no'); expect(says([at('answers', [A, T]), failed(undefined)], [A, T], NOW + NOTICE_TURN_SEC - 1)).toBe('no'); expect(says([at('answers', [A, T]), failed(undefined)], [A, T], NOW + NOTICE_TURN_SEC)).toEqual([]);
    // The minute counts from the question for facts: with others before it, it may not have been asked for any yet.
    const unasked = failed(undefined); delete unasked.since; expect(says([at('answers', [A, T]), unasked], [A, T], NOW + 500)).toBe('no');
  });
  it('waits for one that gives facts but no notices until it counts as never giving any; where all are left out and one of them for that, nothing waits', () => {
    expect(says([at('answers', [A, T]), failed(true)])).toBe('no'); expect(says([at('answers', [A, T]), failed(true)], [A, T], NOW + 500)).toBe('no'); expect(says([failed(true)])).toBe('no');
    expect(says([at('answers', [A, T]), failed(true, NOW)])).toEqual([]); expect(says([failed(true, NOW)])).toEqual([]); expect(says([failed(true, NOW), failed(false)])).toEqual([]); expect(says([failed(true, NOW), failed(true)])).toBe('no'); expect(says([failed(true, NOW), at('new', [])])).toBe('no');
    expect(says([failed(true, NOW)], [A, T], NOW + LONG_SWEEP_SEC)).toBe('no');
    // A clock set back since doesn't make a day longer.
    expect(says([failed(true, NOW + 2 * LONG_SWEEP_SEC)])).toBe('no'); expect(says([at('answers', [A], [T], NOW + 2 * LONG_SWEEP_SEC)])).toBe('no');
    // Once it answers again it counts again.
    expect(says([{ ...failed(true, NOW), says: 'answers' }])).toBe('no');
  });
  it('waits for nobody whose notices have no end: another relay\'s end does for it, and with none it gets no keys itself', () => {
    expect(says([at('answers', [A], [T]), at('answers', [A, T])])).toEqual([]); expect(says([at('answers', [A], [T]), at('answers', [A])])).toBe('no');
    expect(says([at('answers', [A], [T])])).toEqual([T]); expect(says([at('answers', [A], [T]), failed(false)])).toEqual([T]);
    expect(says([at('answers', [A], [T])], [A, T], NOW + LONG_SWEEP_SEC)).toBe('no');
  });
});
