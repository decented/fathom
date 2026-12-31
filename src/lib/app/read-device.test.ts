import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fathom } from '../core';
import { askAgain, forgetReading, readDevice, silentRelays, waitForDevice, watchDevice } from './read-device';
import type { FamilySync } from './runtime-ports';

// Reading what a device wrote before it is removed (spec 02 §4 "Read before the cut"), over made-up relays: each answers a page of ids, or nothing.

const DEVICE = 'd1'.repeat(32), PERSON = 'aa'.repeat(32);
/** `part`: a page full with one second alone, and no answer to a question by counter. `whole`: with one. */
type Answer = 'end' | 'more' | 'silent' | 'hangs' | 'part' | 'whole';
const fact = (counter: number): string => JSON.stringify({ id: counter.toString(16).padStart(64, '0'), pubkey: DEVICE, created_at: 1_700_000_000, kind: 4460, tags: [['v', '0'.repeat(32)], ['c', String(counter)]], content: '', sig: '' });
const wire = (at: number): string => JSON.stringify({ id: at.toString(16).padStart(64, '0'), created_at: at });
beforeEach(() => { vi.useFakeTimers({ now: 1_800_000_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

function world(answers: Answer[]) {
  const held: { counter: number; content: object | null }[] = [], asked: { relay: number; authors: readonly string[] | undefined }[] = [], state = { rechecks: 0, key: 'k1', closed: false, batches: 0 };
  let at = 1_700_000_000;
  const f = { get keyAccessRevision() { return state.key; }, outbox: () => ({ read: async () => ({ configuration: { relays: answers.map((_, i) => ({ id: `wss://r${i}.example` })) } }) }),
    snapshot: () => ({ ledger: { record: { eventId: 'v1' }, chainFor: () => (state.batches ? [{ range: [1, state.batches] }] : []), heldFacts: () => held } }) } as unknown as Fathom;
  const sync: FamilySync = {
    clock: { nowSeconds: () => Math.floor(Date.now() / 1000) }, familyRead: () => ({ read: true, behind: [], part: [] }), recheck: () => { state.rechecks++; },
    schedule: (ms, fn) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); },
    receive: ((o: { relayIndex: number; authors?: readonly string[]; counters?: readonly number[]; since: number; until: number }, observe: (wires: readonly string[]) => void) => {
      asked.push({ relay: o.relayIndex, authors: o.authors });
      const how = answers[o.relayIndex]!, stop = (s: object) => Promise.resolve({ kind: 'finished', summary: { stop: s } });
      if (how === 'more') { at--; observe([wire(at)]); }
      if (how === 'part' && o.counters) return { result: stop({ kind: 'error', code: 'timeout' }), settled: Promise.resolve(), cancel() {} };
      if ((how === 'part' || how === 'whole') && o.since <= 1_700_000_000 && o.until >= 1_700_000_000) observe((o.counters ?? Array.from({ length: 32 }, (_, n) => n + 1)).filter((c) => c <= 40).map(fact));
      return { result: how === 'hangs' ? new Promise(() => undefined) : how === 'silent' ? stop({ kind: 'error', code: 'timeout' }) : stop({ kind: 'eose' }), settled: Promise.resolve(), cancel() {} };
    }) as unknown as FamilySync['receive'],
  };
  const look = () => readDevice({ sync, fathom: () => { if (state.closed) throw new Error('closed'); return f; } }, { device: DEVICE, person: PERSON });
  return { sync, look, held, asked, state, answers, pass: (sec: number) => vi.advanceTimersByTimeAsync(sec * 1000) };
}

describe('reading what a device wrote before it is removed', () => {
  it('is over as soon as every relay has given it to the end, asked for that device alone', async () => {
    const w = world(['end', 'end']);
    expect(w.look()).toBe('reading'); await w.pass(1);
    expect(w.look()).toBe('read'); expect(w.state.rechecks).toBe(1);
    expect(w.asked).toEqual([{ relay: 0, authors: [DEVICE] }, { relay: 1, authors: [DEVICE] }]);
  });
  it.each(['silent', 'hangs'] as const)('a relay that is %s holds nothing up for longer than its two minutes', async (how) => {
    const w = world(['end', how]);
    w.look(); await w.pass(119); expect(w.look()).toBe('reading');
    await w.pass(2); expect(w.look()).toBe('silent'); expect(silentRelays(w.sync, DEVICE)).toEqual(['wss://r1.example']);
  });
  it('every relay is asked before one is named, also where another holds the round up', async () => {
    const w = world(['end', 'hangs', 'silent']);
    w.look(); await w.pass(121); expect(silentRelays(w.sync, DEVICE)).toEqual(['wss://r1.example', 'wss://r2.example']);
  });
  it('one that gave nothing is asked again after its time too, until it is read or the question is answered', async () => {
    const w = world(['end', 'silent']); w.look(); await w.pass(121); expect(w.look()).toBe('silent');
    w.answers[1] = 'more'; await w.pass(31); expect([w.look(), silentRelays(w.sync, DEVICE)]).toEqual(['unread', []]);
    w.answers[1] = 'end'; await w.pass(31); expect([w.look(), silentRelays(w.sync, DEVICE)]).toEqual(['read', []]);
    const x = world(['end', 'silent']); x.look(); await x.pass(121); forgetReading(x.sync, DEVICE); const n = x.asked.length; await x.pass(300); expect(x.asked.length).toBe(n);
  });
  it('after "Wait" the question comes again once the time is over, also where a relay still gives nothing', async () => {
    const w = world(['end', 'silent']); w.look(); waitForDevice(w.sync, DEVICE); await w.pass(119); expect(w.look()).toBe('waits');
    await w.pass(2); expect(w.look()).toBe('silent'); expect(w.state.rechecks).toBe(1);
  });
  it('a relay that goes on giving more ends the wait after two minutes, not read', async () => {
    const w = world(['end', 'more']);
    w.look(); await w.pass(119); expect(w.look()).toBe('reading');
    await w.pass(1); expect(w.look()).toBe('unread'); expect(w.state.rechecks).toBe(1);
  });
  it('a relay that can\'t give all of what it wrote in one second: not read, whatever another one gave; one that can: read', async () => {
    const w = world(['part', 'end']); expect(w.look()).toBe('reading'); await w.pass(121); expect(w.look()).toBe('unread'); w.answers[0] = 'whole'; await w.pass(31); expect(w.look()).toBe('read');
    const x = world(['whole']); expect(x.look()).toBe('reading'); await x.pass(1); expect(x.look()).toBe('read');
  });
  it('no relay that answers: not read', async () => {
    const w = world(['silent', 'silent']);
    w.look(); await w.pass(120); expect(w.look()).toBe('unread');
  });
  it('waiting goes on reading and asks nothing until it is at its end, or the person asks', async () => {
    const w = world(['silent']);
    w.look(); await w.pass(120); waitForDevice(w.sync, DEVICE); expect(w.look()).toBe('waits');
    askAgain(w.sync, DEVICE); expect(w.look()).toBe('unread'); waitForDevice(w.sync, DEVICE);
    w.answers[0] = 'end'; await w.pass(31); expect(w.look()).toBe('read');
  });
  it('waiting holds from the first moment, not only once the time is over', async () => {
    const w = world(['silent']);
    expect(w.look()).toBe('reading'); waitForDevice(w.sync, DEVICE); expect(w.look()).toBe('waits');
    await w.pass(60); expect(w.look()).toBe('waits'); askAgain(w.sync, DEVICE); expect(w.look()).toBe('reading');
    waitForDevice(w.sync, DEVICE); w.answers[0] = 'end'; await w.pass(31); expect(w.look()).toBe('read');
  });
  it('the open question is told once when the time is over and once when all is read, also where that was before it listened, and nothing after it is closed', async () => {
    const w = world(['silent']), heard: string[] = [], late: string[] = [], gone: string[] = [];
    w.look(); const stop = watchDevice(w.sync, DEVICE, (how) => heard.push(how)); watchDevice(w.sync, DEVICE, (how) => gone.push(how))();
    await w.pass(60); expect(heard).toEqual([]); await w.pass(61); expect(heard).toEqual(['short']);
    w.answers[0] = 'end'; await w.pass(31); expect(heard).toEqual(['short', 'read']);
    watchDevice(w.sync, DEVICE, (how) => late.push(how)); expect([late, gone]).toEqual([['read'], []]); stop();
  });
  it('something it wrote after its last batch that can\'t be opened yet keeps it unread, until the key is there', async () => {
    const w = world(['end']); w.state.batches = 3; w.held.push({ counter: 4, content: null });
    w.look(); await w.pass(60); expect(w.look()).toBe('reading');
    w.held[0]!.content = {}; w.state.key = 'k2'; const before = w.asked.length; await w.pass(11);
    expect(w.look()).toBe('read'); expect(w.asked.length).toBeGreaterThan(before); // asked again under what can be read now
  });
  it('one inside its last batch that can\'t be opened doesn\'t', async () => {
    const w = world(['end']); w.state.batches = 3; w.held.push({ counter: 2, content: null });
    w.look(); await w.pass(1); expect(w.look()).toBe('read');
  });
  it('stops with the session', async () => {
    const w = world(['more']); w.look(); await w.pass(5); w.state.closed = true; const n = w.asked.length;
    await w.pass(300); expect(w.asked.length).toBeLessThanOrEqual(n + 16); expect(w.state.rechecks).toBe(0);
  });
});
