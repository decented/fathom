import { describe, expect, it } from 'vitest';
import type { Fathom } from '../core';
import { keepRelays, notePage, PAGE_LIMIT, PAGES_PER_PASS, readPagingProgress, sweep, type PageCursor, type PageRead } from './catch-up-paging';
import { secondReader } from './crowded-second';

// A second that holds more facts than a page (spec 05 §6), over a made-up relay.
const [MUM, DAD, SAM] = ['a', 'b', 'c'].map((c) => c.repeat(64)) as [string, string, string], NOW = 1_700_000_000;
interface Row { by: string; at: number; c: number; id: string }
let serial = 0;
/** The ids follow no order, as real ones don't: which of one second come first is chance. */
const row = (by: string, at: number, c: number): Row => ({ by, at, c, id: ((++serial * 2_654_435_761) % 4_294_967_296).toString(16).padStart(8, '0').padEnd(56, '0') + serial.toString(16).padStart(8, '0') });
const rows = (by: string, at: number, from: number, count: number): Row[] => Array.from({ length: count }, (_, n) => row(by, at, from + n));
const wire = (r: Row): string => JSON.stringify({ id: r.id, pubkey: r.by, created_at: r.at, kind: 4460, tags: [['v', '0'.repeat(32)], ['c', String(r.c)]], content: '', sig: '' });
type Question = { since: number; until?: number; limit: number; authors?: readonly string[]; counters?: readonly number[] };

function relay(held: Row[], o: { cap?: number; counters?: 'refuses' | 'overlooks' | 'gives nothing'; /** Answers this many questions. */ answers?: number; /** Doesn't answer this one. */ silent?: number; /** Rows a page is cut after. */ cut?: (q: Question) => number | undefined } = {}) {
  const got = new Set<string>(), asked: Question[] = [], known = new Map<string, Row>();
  const ask = async (q: Question, observe: (wires: readonly string[]) => void): Promise<'read' | 'cut' | null> => {
    asked.push(q);
    if (asked.length > (o.answers ?? Infinity) || asked.length === o.silent || q.counters && o.counters === 'refuses') return null;
    const all = held.filter((r) => r.at >= q.since && r.at <= (q.until ?? Infinity) && (!q.authors || q.authors.includes(r.by)) && (!q.counters || o.counters !== 'gives nothing') && (!q.counters || o.counters === 'overlooks' || q.counters.includes(r.c)))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, Math.min(q.limit, o.cap ?? Infinity)), cut = o.cut?.(q);
    const given = cut === undefined ? all : all.slice(0, cut);
    for (const r of given) { got.add(r.id); known.set(r.id, r); }
    if (given.length) observe(given.map(wire));
    return cut === undefined || cut >= all.length ? 'read' : 'cut';
  };
  const core = { snapshot: () => ({ ledger: { facts: new Map([...known.values()].map((r) => [r.id, { createdAt: r.at }])), heldFacts: (by: string) => [...known.values()].filter((r) => r.by === by).map((r) => ({ id: r.id, counter: r.c })) } }) } as unknown as Fathom;
  const second = secondReader({ page: ask, devices: async () => [...new Set([MUM, DAD, ...held.map((r) => r.by)])], core: () => core });
  const pass = (cursor: PageCursor, overlap = 0, pages = PAGES_PER_PASS) => sweep(cursor, overlap, NOW, async (span) => {
    const page: PageRead = { ids: [], oldest: null, newest: null }, stop = await ask(span, (wires) => notePage(page, wires));
    if (stop === 'cut') page.cut = true;
    return stop ? page : null;
  }, pages, NOW, second);
  return { asked, held, pass, missing: () => held.filter((r) => !got.has(r.id)).length, options: o };
}

describe('a second that holds more than a page', () => {
  it('is had whole, whoever wrote what in it, and older facts too', async () => {
    const r = relay([...rows(DAD, 100, 1, 40), ...rows(MUM, 500, 10, 45), ...rows(DAD, 500, 41, 3), ...rows(SAM, 500, 1, 20), ...rows(DAD, 900, 44, 5)]), cursor: PageCursor = { since: 0 };
    expect([await r.pass(cursor), r.missing(), cursor]).toEqual(['ended', 0, { since: 900 }]);
  });
  it('is asked about once: a page that holds all of its second brings no question but one', async () => {
    const r = relay([...rows(DAD, 100, 1, 9), ...rows(MUM, 500, 1, 3)]), cursor: PageCursor = { since: 400 };
    expect([await r.pass(cursor), r.missing(), cursor]).toEqual(['ended', 9 - 4, { since: 500 }]);
    expect(r.asked.map(({ since, until, limit }) => [since, until, limit])).toEqual([[400, NOW, PAGE_LIMIT], [400, 500, PAGE_LIMIT], [0, 499, 4], [400, 499, PAGE_LIMIT]]);
    expect(r.asked.some((q) => q.authors)).toBe(false);
  });
  it('is noticed on a relay that gives fewer than were asked for, also where it holds nothing else', async () => {
    for (const more of [[], rows(DAD, 100, 1, 30)]) {
      const r = relay([...more, ...rows(MUM, 500, 1, 33)], { cap: 20 }), cursor: PageCursor = { since: 0 };
      let how = await r.pass(cursor); if (how === 'more') how = await r.pass(cursor);
      expect([how, r.missing(), cursor]).toEqual(['ended', 0, { since: 500 }]);
    }
  });
  it('is had whole of one device too on a relay that gives fewer than were asked for', async () => {
    const r = relay([...rows(MUM, 500, 1, 130), ...rows(DAD, 100, 1, 30)], { cap: 20 }), cursor: PageCursor = { since: 0 };
    let how = await r.pass(cursor); if (how === 'more') how = await r.pass(cursor);
    expect([how, r.missing(), cursor.owed]).toEqual(['ended', 0, undefined]);
  });
  it.each([3, 4, 5, 6])('one question without an answer, the %ith, is asked again at once: what came before it can change what may be asked for', async (silent) => {
    const r = relay([...rows(MUM, 500, 1, 45), ...rows(DAD, 500, 1, 45)], { silent }), cursor: PageCursor = { since: 0 };
    expect([await r.pass(cursor), r.missing(), cursor]).toEqual(['ended', 0, { since: 500 }]);
  });
  it('is noticed where a page is cut short in it, and at the lower bound', async () => {
    const r = relay([...rows(DAD, 100, 1, 5), ...rows(MUM, 500, 1, 30)], { cut: (q) => (q.authors ? undefined : 8) }), cursor: PageCursor = { since: 0 };
    expect([await r.pass(cursor), r.missing()]).toEqual(['ended', 0]);
    const more = relay([...rows(DAD, 100, 1, 12), ...rows(MUM, 500, 1, 30)], { cut: (q) => (!q.authors && (q.until ?? NOW) >= 500 ? 8 : undefined) });
    expect([await more.pass({ since: 0 }), more.missing()]).toEqual(['ended', 0]);
    const low = relay([...rows(MUM, 500, 1, 40), ...rows(DAD, 600, 1, 20)]);
    expect([await low.pass({ since: 500 }), low.missing()]).toEqual(['ended', 0]);
  });
  it('of one device it fetches those between and those past the ones that came, and asks again for what is held only where it doesn\'t know', async () => {
    const r = relay([...rows(MUM, 400, 1, 1), ...rows(MUM, 500, 2, 200), ...rows(MUM, 600, 202, 1)]), cursor: PageCursor = { since: 0 };
    expect([await r.pass(cursor), r.missing()]).toEqual(['ended', 0]);
    const before = r.asked.length;
    expect(await r.pass(cursor, 1_000)).toBe('ended');
    expect(r.asked.slice(before).filter((q) => q.counters)).toEqual([]);
  });
  it('a page of one device\'s counters that is cut short is gone on with', async () => {
    const r = relay(rows(MUM, 500, 1, 60), { cut: (q) => (q.counters ? 5 : undefined) });
    expect([await r.pass({ since: 0 }), r.missing()]).toEqual(['ended', 0]);
  });
  it.each(['refuses', 'overlooks', 'gives nothing'] as const)('where the relay %s at a question by counter, the device is written down with that second, the others are had, and it is asked for again', async (counters) => {
    const r = relay([...rows(MUM, 500, 1, 45), ...rows(DAD, 500, 1, 20), ...rows(DAD, 100, 21, 5)], { counters }), cursor: PageCursor = { since: 0 };
    expect(await r.pass(cursor)).toBe('ended'); expect(cursor).toEqual({ since: 500, owed: { [MUM]: [500] } }); expect(r.missing()).toBe(45 - PAGE_LIMIT);
    r.held.push(...rows(DAD, 90_000, 26, 1)); expect(await r.pass(cursor)).toBe('ended'); expect(cursor).toEqual({ since: 90_000, owed: { [MUM]: [500] } });
    delete r.options.counters; expect(await r.pass(cursor)).toBe('ended'); expect([cursor, r.missing()]).toEqual([{ since: 90_000 }, 0]);
  });
  it('is never at its end while the devices in it haven\'t each been asked for: it goes on from there', async () => {
    const r = relay([...rows(MUM, 500, 1, 45), ...rows(DAD, 500, 1, 45)], { answers: 3 }), cursor: PageCursor = { since: 0 };
    expect(await r.pass(cursor)).toBe('stopped'); expect(cursor).toEqual({ since: 0, until: 500, top: 500 });
    delete r.options.answers; expect([await r.pass(cursor), r.missing(), cursor]).toEqual(['ended', 0, { since: 500 }]);
  });
  it('one device\'s wild counters cost it alone, and few questions', async () => {
    const r = relay([...Array.from({ length: 40 }, (_, n) => row(SAM, 500, 1 + n * 1_000_000)), ...rows(MUM, 500, 1, 3), ...rows(DAD, 100, 1, 3)]), cursor: PageCursor = { since: 0 };
    expect(await r.pass(cursor)).toBe('ended'); expect(cursor).toEqual({ since: 500, owed: { [SAM]: [500] } }); expect(r.asked.length).toBeLessThan(10);
    expect(r.held.filter((x) => x.by !== SAM).length + 40 - r.missing()).toBeGreaterThanOrEqual(6 + PAGE_LIMIT - 6);
  });
  it('one device\'s many questions take none from the next one\'s', async () => {
    const r = relay([...Array.from({ length: 40 }, (_, n) => row(MUM, 500, 1 + n * 30)), ...rows(DAD, 500, 1, 900)]), cursor: PageCursor = { since: 0 };
    let how = await r.pass(cursor); if (how === 'more') how = await r.pass(cursor);
    expect([how, r.missing(), cursor]).toEqual(['ended', 0, { since: 500 }]);
  });
  it('the questions about crowded seconds count as pages of the pass', async () => {
    const r = relay(Array.from({ length: 12 }, (_, n) => rows(MUM, 500 + n, 1 + n * 40, 40)).flat()), cursor: PageCursor = { since: 0 };
    expect(await r.pass(cursor)).toBe('more'); expect(r.asked.length).toBeLessThan(PAGES_PER_PASS + 10);
    let how = 'more'; for (let n = 0; n < 20 && how === 'more'; n++) how = await r.pass(cursor);
    expect([how, r.missing()]).toEqual(['ended', 0]);
  });
  it('what is no longer on the relay, or alone there, isn\'t owed any more, and no counters are asked for', async () => {
    const r = relay(rows(DAD, 500, 1, 1)), cursor: PageCursor = { since: 0, owed: { [MUM]: [500], [DAD]: [500] } };
    expect([await r.pass(cursor), cursor, r.asked.some((q) => q.counters)]).toEqual(['ended', { since: 500 }, false]);
  });
  it('keeps 16 seconds of a device, and then that there are more', async () => {
    const held = Array.from({ length: 20 }, (_, n) => rows(MUM, 500 + n, 1 + n * 40, 40)).flat(), r = relay(held, { counters: 'refuses' }), cursor: PageCursor = { since: 0 };
    let how = 'more'; for (let n = 0; n < 40 && how === 'more'; n++) how = await r.pass(cursor);
    expect([how, cursor.owed![MUM]!.length, cursor.owed![MUM]!.at(-1)]).toEqual(['ended', 17, 0]);
    delete r.options.counters; expect(await r.pass(cursor)).toBe('ended'); expect(cursor.owed).toEqual({ [MUM]: [0] });
  });
  it('what is owed is read back after a reopening, a saved form without it as before, and nonsense is left out', () => {
    const saved = { v: 1, facts: { 'wss://a': { since: 5, owed: { [MUM]: [500, 0], [DAD]: [], nobody: [1], [SAM]: ['x'] } }, 'wss://b': { since: 7, scope: 'old' }, 'wss://c': { since: 8, owed: [] } }, wraps: {}, authors: { 'wss://a': { tiers: 't', read: { [DAD]: { since: 1, owed: { [DAD]: [9] } } } } } };
    const read = readPagingProgress(saved);
    expect(read).toEqual({ v: 1, facts: { 'wss://a': { since: 5, owed: { [MUM]: [500, 0] } }, 'wss://b': { since: 7, scope: 'old' }, 'wss://c': { since: 8 } }, wraps: {}, authors: { 'wss://a': { tiers: 't', read: { [DAD]: { since: 1, owed: { [DAD]: [9] } } } } } });
    expect(keepRelays(read, ['wss://a']).facts).toEqual({ 'wss://a': { since: 5, owed: { [MUM]: [500, 0] } } });
  });
});
