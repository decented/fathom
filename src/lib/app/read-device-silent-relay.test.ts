import { render } from 'svelte/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Fathom } from '../core';
import ReadingLine from '../ui/settings/ReadingLine.svelte';
import { readDevice, watchDevice } from './read-device';
import type { FamilySync } from './runtime-ports';

// What the question before a removal says of the reading (spec 02 §4 "Read before the cut") where a relay of the family is away: over made-up relays that hold real lists of events.

const DEVICE = 'd1'.repeat(32), PERSON = 'aa'.repeat(32), T = 1_700_000_000, START = 1_800_000_000;
const ev = (counter: number, at: number) => ({ id: counter.toString(16).padStart(64, '0'), pubkey: DEVICE, created_at: at, kind: 4460, tags: [['v', '0'.repeat(32)], ['c', String(counter)]], content: '', sig: '' });
interface Relay { events: ReturnType<typeof ev>[]; /** Answers from this second of the reading on. */ from?: number; fails?: 'quick' | 'timeout'; /** Gives what it has and then breaks off, until this second of the reading. */ breaks?: number }
beforeEach(() => { vi.useFakeTimers({ now: START * 1000 }); });
afterEach(() => { vi.useRealTimers(); });

function world(relays: Relay[]) {
  const got = new Set<number>(); // the counters that reached this device
  const f = { keyAccessRevision: 'k', outbox: () => ({ read: async () => ({ configuration: { relays: relays.map((_, i) => ({ id: `wss://r${i}.example` })) } }) }),
    snapshot: () => ({ ledger: { record: { eventId: 'v1' }, facts: new Map(), chainFor: () => [], heldFacts: () => [] } }) } as unknown as Fathom;
  const now = () => Math.floor(Date.now() / 1000);
  const sync = {
    clock: { nowSeconds: now }, familyRead: () => ({ read: true, behind: [], part: [] }), recheck: () => undefined,
    schedule: (ms: number, fn: () => void) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); },
    receive: (o: { relayIndex: number; since: number; until: number; limit: number; counters?: readonly number[] }, observe: (w: readonly string[]) => void) => {
      const r = relays[o.relayIndex]!, at = now() - START;
      const done = (stop: object, ms = 50) => ({ result: new Promise((yes) => setTimeout(() => yes({ kind: 'finished', summary: { stop } }), ms)), settled: Promise.resolve(), cancel() {} });
      if (at < (r.from ?? 0)) return r.fails === 'timeout' ? done({ kind: 'error', code: 'timeout' }, 15_000) : done({ kind: 'error', code: 'connection' });
      const page = r.events.filter((e) => e.created_at >= o.since && e.created_at <= o.until && (!o.counters || o.counters.includes(Number(e.tags[1]![1])))).sort((a, b) => b.created_at - a.created_at).slice(0, o.limit);
      for (const e of page) got.add(Number(e.tags[1]![1]));
      if (page.length) observe(page.map((e) => JSON.stringify(e)));
      return done(at < (r.breaks ?? 0) ? { kind: 'error', code: 'connection' } : page.length === o.limit ? { kind: 'bounded', reason: 'event-limit' } : { kind: 'eose' });
    },
  } as unknown as FamilySync;
  const look = () => readDevice({ sync, fathom: () => f }, { device: DEVICE, person: PERSON });
  const said: string[] = [];
  /** The question is on the screen from now on: `said` is every line it comes to show. */
  const open = () => watchDevice(sync, DEVICE, (how, relays) => {
    const html = render(ReadingLine, { props: { how, relays, count: 0, device: 'Phone', family: relays } }).body;
    said.push((/<div role="status"[^>]*>(.*?)<\/div>/s.exec(html)?.[1] ?? '').replace(/<[^>]+>/g, ' ').trim());
  });
  return { look, got, said, open, pass: (sec: number) => vi.advanceTimersByTimeAsync(sec * 1000) };
}
const wrote = (n: number) => Array.from({ length: n }, (_, i) => ev(i + 1, T + i * 60));
const ALL = 'Fathom has now read everything it has sent. Anything it wrote and hasn’t sent yet will be hidden.', SHORT = 'What Phone wrote lately may be lost. Fathom hasn’t read all of it yet.';
const SILENT = 'Fathom has read all it could get. wss://r1.example didn’t answer, so what Phone sent only there may be lost.';

it('a relay that is away for 20 seconds, and alone holds what the device wrote last, is waited for', async () => {
  const w = world([{ events: wrote(5) }, { events: wrote(10), from: 20 }]);
  expect(w.look()).toBe('reading');
  let first = '';
  for (let s = 1; s <= 60 && first === ''; s++) { await w.pass(1); if (w.look() === 'read') first = `${w.got.size} of 10`; }
  expect(first).toBe('10 of 10');
});
it.each(['quick', 'timeout'] as const)('one that gives nothing at all (%s) is waited for as long as the reading may take, and named then: never that all is read', async (fails) => {
  const w = world([{ events: wrote(5) }, { events: wrote(10), from: 100_000, fails }]);
  expect(w.look()).toBe('reading'); w.open();
  await w.pass(119); expect([w.look(), w.said]).toEqual(['reading', []]);
  await w.pass(2); expect(w.look()).toBe('silent');
  await w.pass(180); expect([w.got.size, w.said]).toEqual([5, [SILENT]]); // five of the ten are on that relay alone, and it is said once
});
it.each(['quick', 'timeout'] as const)('one that comes back (%s) while the question is still open is read, and the line changes', async (fails) => {
  const w = world([{ events: wrote(5) }, { events: wrote(600), from: 150, fails }]);
  w.look(); w.open();
  await w.pass(149); expect(w.said).toEqual([SILENT]);
  // Its first pages are here and not its end: neither that it didn't answer, nor that all is read.
  for (let s = 0; s < 60 && w.said.length === 1; s++) await w.pass(1);
  expect([w.said.at(-1), w.got.size < 600, w.look()]).toEqual([SHORT, true, 'unread']);
  await w.pass(60); expect([w.look(), w.got.size, w.said]).toEqual(['read', 600, [SILENT, SHORT, ALL]]);
});
it('one that gave something and broke off isn\'t one that didn\'t answer', async () => {
  const w = world([{ events: wrote(5) }, { events: wrote(10), breaks: 150 }]);
  w.look(); w.open();
  await w.pass(121); expect([w.look(), w.said]).toEqual(['unread', [SHORT]]);
  await w.pass(60); expect([w.look(), w.said]).toEqual(['read', [SHORT, ALL]]);
});
it('several that give nothing are all named, and none that comes back', async () => {
  const w = world([{ events: wrote(5) }, { events: [], from: 100_000 }, { events: wrote(5), from: 200 }]);
  w.look(); w.open();
  await w.pass(121); expect(w.said).toEqual(['Fathom has read all it could get. wss://r1.example and wss://r2.example didn’t answer, so what Phone sent only to them may be lost.']);
  await w.pass(120); expect(w.said.slice(1)).toEqual([SILENT]);
});
it('a relay with pages of its own of 32, all of them: all is read', async () => {
  const w = world([{ events: wrote(100) }]); w.look(); await w.pass(5); expect([w.look(), w.got.size]).toEqual(['read', 100]);
});
