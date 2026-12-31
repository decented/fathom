import { describe, expect, it } from 'vitest';
import { keepRelays, notePage, PAGE_LIMIT, pageStop, readPagingProgress, sweep, type PageCursor, type PageRead, type ReadPage } from './catch-up-paging';

const id = (n: number): string => n.toString(16).padStart(64, '0');
/** A relay holding one event a second at these times; it serves newest first, `until` inclusive, and caps a page at `cap`. */
function relay(times: number[], cap = PAGE_LIMIT) {
  const reads: { since: number; until?: number }[] = [];
  let fail = -1;
  const read: ReadPage = async (window) => {
    reads.push({ since: window.since, ...(window.until === undefined ? {} : { until: window.until }) });
    if (reads.length - 1 === fail) return null;
    const page: PageRead = { ids: [], oldest: null, newest: null };
    const served = times.filter(at => at >= window.since && (window.until === undefined || at <= window.until)).sort((a, b) => b - a).slice(0, Math.min(cap, window.limit));
    notePage(page, served.map(at => JSON.stringify({ id: id(at), created_at: at, kind: 4460 })));
    return page;
  };
  return { read, reads, times, failAt(n: number) { fail = n; } };
}
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

it('a ceiling is the first page\'s until on a new sweep only; a resumed sweep keeps its saved point', async () => {
  const fresh = relay([100, 90, 80]), cursor: PageCursor = { since: 0 };
  expect(await sweep(cursor, 0, 1_000, fresh.read, 16, 1_500)).toBe('ended');
  expect(fresh.reads[0]).toEqual({ since: 0, until: 1_500 });
  expect(cursor).toEqual({ since: 100 });
  const resumed = relay([100, 90, 80]);
  await sweep({ since: 0, until: 90, top: 100 }, 0, 1_000, resumed.read, 16, 1_500);
  expect(resumed.reads[0]).toEqual({ since: 0, until: 90 });
  const plain = relay([100]);
  await sweep({ since: 0 }, 0, 1_000, plain.read);
  expect(plain.reads[0]).toEqual({ since: 0 });
});

describe('paged catch-up without NIP-77 (spec 05 §6, M4 task 12a)', () => {
  it('pages back to the lower bound across passes, resuming where the last pass stopped, then reads only what is new', async () => {
    const r = relay(range(1, 300)), cursor: PageCursor = { since: 0 }, seen = new Set<string>();
    const tracked: ReadPage = async (window) => { const page = await r.read(window); page?.ids.forEach(value => seen.add(value)); return page; };
    expect(await sweep(cursor, 0, 1000, tracked, 6)).toBe('more');
    expect(cursor).toEqual({ since: 0, until: 300 - 6 * (PAGE_LIMIT - 1), top: 300 });
    // A reload reads the same cursor back from the sealed value.
    const restored = readPagingProgress(JSON.parse(JSON.stringify({ v: 1, facts: { 'wss://r': cursor }, wraps: {} }))).facts['wss://r']!;
    expect(restored).toEqual(cursor);
    expect(await sweep(restored, 0, 1000, tracked, 6)).toBe('ended');
    expect(seen.size).toBe(300);
    // The last page brought only the boundary event, fewer than the relay's pages hold: nothing is left below it, so no extra page is read.
    expect(r.reads).toHaveLength(11);
    expect(restored).toEqual({ since: 300 });
    r.times.push(...range(301, 310));
    const before = r.reads.length;
    expect(await sweep(restored, 0, 1000, tracked, 6)).toBe('ended');
    expect(r.reads.slice(before)).toEqual([{ since: 300 }]);
    expect(seen.size).toBe(310);
    expect(restored.since).toBe(310);
  });
  it('the time a partial comparison\'s sweep last finished is read back with the cursor, and only as a count', () => {
    const read = (swept: unknown) => readPagingProgress({ v: 1, facts: { 'wss://r': { since: 5, swept } }, wraps: {} }).facts['wss://r']!;
    expect(read(1_000)).toEqual({ since: 5, swept: 1_000 });
    expect(read('soon')).toEqual({ since: 5 });
    expect(read(-1)).toEqual({ since: 5 });
    expect(keepRelays(readPagingProgress({ v: 1, facts: { 'wss://r': { since: 5, swept: 1_000 } }, wraps: {} }), ['wss://r']).facts['wss://r']).toEqual({ since: 5, swept: 1_000 });
  });
  it('a relay that caps pages below the limit is still read to the end; the overlap is taken off the lower bound', async () => {
    const r = relay(range(1, 200), 20), cursor: PageCursor = { since: 150 };
    expect(await sweep(cursor, 100, 1000, r.read, 8)).toBe('ended');
    expect(r.reads[0]).toEqual({ since: 50 });
    expect(r.reads.map(read => read.until)).toEqual([undefined, 181, 162, 143, 124, 105, 86, 67]);
    expect(cursor.since).toBe(200);
  });
  it('a page not read keeps the resume point of the pages before it, and a sweep never sets its bound past now', async () => {
    const r = relay(range(1, 300)), cursor: PageCursor = { since: 0 };
    r.failAt(1);
    expect(await sweep(cursor, 0, 1000, r.read, 8)).toBe('stopped');
    expect(cursor).toEqual({ since: 0, until: 300 - (PAGE_LIMIT - 1), top: 300 });
    const future = relay([5_000]), ahead: PageCursor = { since: 0 };
    expect(await sweep(ahead, 0, 1000, future.read)).toBe('ended');
    expect(ahead.since).toBe(1000);
  });
  it('a page that cannot get below its own second (every event in it at that time) moves on to the second before, so older history is still read', async () => {
    // 100 events at one second, more than a page holds, over 50 older ones: the sweep must not stop at the crowded second.
    const events = [...range(1, 100).map(n => ({ id: id(10_000 + n), at: 500 })), ...range(1, 50).map(at => ({ id: id(at), at }))];
    const reads: { until?: number }[] = [], seen = new Set<string>();
    const read: ReadPage = async (window) => {
      reads.push(window.until === undefined ? {} : { until: window.until });
      const page: PageRead = { ids: [], oldest: null, newest: null };
      const served = events.filter(e => e.at >= window.since && (window.until === undefined || e.at <= window.until)).sort((a, b) => b.at - a.at).slice(0, window.limit);
      notePage(page, served.map(e => JSON.stringify({ id: e.id, created_at: e.at })));
      page.ids.forEach(value => seen.add(value));
      return page;
    };
    const cursor: PageCursor = { since: 0 };
    expect(await sweep(cursor, 0, 1000, read)).toBe('ended');
    expect(reads.map(r => r.until)).toEqual([undefined, 500, 499, 50 - PAGE_LIMIT + 1, 1]);
    expect(range(1, 50).every(at => seen.has(id(at)))).toBe(true);
    // The events at that second past one page cannot be read without NIP-77 (NIP-01 has no offset): the documented limit.
    expect([...seen].filter(value => value >= id(10_001)).length).toBe(PAGE_LIMIT);
    expect(cursor).toEqual({ since: 500 });
  });
  it('a page a bound cut short never supports "nothing older": stuck at its own second it steps to the second before, so older history is still read', async () => {
    // 10 newer events, 40 at one second (more than a page holds) and 50 older; the second page is cut after 8 events, all of them already seen.
    const events = [...range(0, 9).map(n => ({ id: id(1 + n), at: 1010 + n })), ...range(0, 39).map(n => ({ id: id(100 + n), at: 1000 })), ...range(0, 49).map(n => ({ id: id(200 + n), at: 950 + n }))]
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
    const reads: { until?: number }[] = [], seen = new Set<string>();
    const read: ReadPage = async (window) => {
      reads.push(window.until === undefined ? {} : { until: window.until });
      const page: PageRead = { ids: [], oldest: null, newest: null };
      let served = events.filter(e => e.at >= window.since && (window.until === undefined || e.at <= window.until)).slice(0, window.limit);
      if (reads.length === 2) { served = served.slice(0, 8); page.cut = true; }
      notePage(page, served.map(e => JSON.stringify({ id: e.id, created_at: e.at })));
      page.ids.forEach(value => seen.add(value));
      return page;
    };
    const cursor: PageCursor = { since: 0 };
    expect(await sweep(cursor, 0, 2000, read)).toBe('ended');
    expect(reads.map(r => r.until)).toEqual([undefined, 1000, 999, 968, 950]);
    // Every older event was read; the cursor moved to the newest only after the whole history below was read.
    expect(range(0, 49).every(n => seen.has(id(200 + n)))).toBe(true);
    expect(cursor).toEqual({ since: 1019 });
  });
  it('a page a bound cut short counts down to the oldest event the Core took; one that took nothing is not read', () => {
    expect(pageStop({ kind: 'eose' })).toBe('read');
    expect(pageStop({ kind: 'bounded', reason: 'event-limit' })).toBe('read');
    expect(pageStop({ kind: 'bounded', reason: 'queue-limit' })).toBe('cut');
    expect(pageStop({ kind: 'bounded', reason: 'byte-limit' })).toBe('cut');
    expect(pageStop({ kind: 'error', code: 'timeout' } as never)).toBeNull();
    expect(pageStop({ kind: 'refused', reason: 'auth-required' } as never)).toBeNull();
  });
  it('saved progress reads back bounded and total, and only configured relays are kept', () => {
    expect(readPagingProgress(null)).toEqual({ v: 1, facts: {}, wraps: {} });
    expect(readPagingProgress({ v: 2, facts: {} })).toEqual({ v: 1, facts: {}, wraps: {} });
    const raw = { v: 1, facts: { 'wss://a': { since: 5, until: 'x', paged: 7, scope: 'abc' }, 'wss://b': { since: -1 } }, wraps: { 'wss://a': { since: 9, top: 12 } } };
    const progress = readPagingProgress(raw);
    expect(progress).toEqual({ v: 1, facts: { 'wss://a': { since: 5, paged: 7, scope: 'abc' } }, wraps: { 'wss://a': { since: 9, top: 12 } } });
    expect(keepRelays(progress, ['wss://c'])).toEqual({ v: 1, facts: {}, wraps: {} });
    // Progress saved for another device key (a re-key replaced the store), or for none, is not this store's: it reads as empty, bound to this device.
    const mine = 'ee'.repeat(32), other = 'dd'.repeat(32);
    expect(readPagingProgress({ ...raw, device: other }, mine)).toEqual({ v: 1, device: mine, facts: {}, wraps: {} });
    expect(readPagingProgress(raw, mine)).toEqual({ v: 1, device: mine, facts: {}, wraps: {} });
    expect(keepRelays(readPagingProgress({ ...raw, device: mine }, mine), ['wss://a'])).toEqual({ v: 1, device: mine, facts: { 'wss://a': { since: 5, paged: 7, scope: 'abc' } }, wraps: { 'wss://a': { since: 9, top: 12 } } });
    const many = Object.fromEntries(range(1, 40).map(n => [`wss://r${n}`, { since: n }]));
    expect(Object.keys(readPagingProgress({ v: 1, facts: many, wraps: {} }).facts)).toHaveLength(16);
    const page: PageRead = { ids: [], oldest: null, newest: null };
    notePage(page, ['not json', JSON.stringify({ id: 'zz', created_at: 1 }), JSON.stringify({ id: id(1), created_at: 7 })]);
    expect(page).toEqual({ ids: [id(1)], oldest: 7, newest: 7 });
  });
});

describe('who had no end among the notices of removals (spec 05 §6)', () => {
  const A = 'aa'.repeat(32), DEVICE_KEY = 'ee'.repeat(32), saved = (notices: unknown) => ({ v: 1, device: DEVICE_KEY, facts: {}, wraps: {}, notices });
  it('is saved per relay and device: the pages and the time, never how far it was read; only for the relays the family has', () => {
    const read = readPagingProgress(saved({ 'wss://a': { [A]: { since: 7, until: 9, top: 9, rounds: 3, long: 50 }, junk: { since: 0 } }, 'wss://b': { [A]: { since: 0 } } }), DEVICE_KEY);
    expect(read.notices).toEqual({ 'wss://a': { [A]: { since: 0, rounds: 3, long: 50 } }, 'wss://b': { [A]: { since: 0 } } });
    expect(keepRelays(read, ['wss://b']).notices).toEqual({ 'wss://b': { [A]: { since: 0 } } });
    for (const wrong of [null, [], 'x', 5]) expect(readPagingProgress(saved(wrong), DEVICE_KEY).notices).toEqual({});
    // And the relays that gave facts and no notices, for as many passes.
    const mute = readPagingProgress({ ...saved({}), mute: { 'wss://a': { since: 0, rounds: 10, long: 50 }, 'wss://b': { since: 0, rounds: 2 } } }, DEVICE_KEY); expect(mute.mute).toEqual({ 'wss://a': { since: 0, rounds: 10, long: 50 }, 'wss://b': { since: 0, rounds: 2 } }); expect(keepRelays(mute, ['wss://b']).mute).toEqual({ 'wss://b': { since: 0, rounds: 2 } });
    expect(readPagingProgress(saved({ 'wss://a': 3 }), DEVICE_KEY).notices).toEqual({ 'wss://a': {} }); expect(readPagingProgress(saved({}), 'cc'.repeat(32)).notices).toBeUndefined();
  });
});
