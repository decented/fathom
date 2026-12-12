import { describe, expect, it } from 'vitest';
import { memoryStore } from './memory';
import type { EventRow, ParkedRow, Write } from './store';
import { applyToRows, isEmptyWrite, mergeWrites } from './write';

const ev = (id: string, storedAt = 0): EventRow => ({ id, wire: `w${id}`, kind: 4460, author: 'a', v: null, c: null, authored: false, storedAt });
const k = (id: string, type: 'event' | 'blob' = 'event') => ({ type, id });
const pk = (id: string): ParkedRow => ({ id, wire: `w${id}`, author: 'a', reason: 'new', since: 0, nextRetry: null });

async function state(w: Write[]) {
  const s = memoryStore();
  for (const x of w) await s.commit(x);
  const all = await s.readAll();
  return { events: all.events, parked: all.parked, meta: await s.meta('k') };
}

describe('mergeWrites', () => {
  it('equals committing the two writes in turn', async () => {
    const a: Write = { parked: { put: [pk('1'), pk('2')] }, events: { put: [ev('9')] }, meta: { k: 'a' } };
    const b: Write = { parked: { del: ['1'] }, events: { put: [ev('1'), ev('9', 5)] }, meta: { k: 'b' } };
    expect(await state([mergeWrites(a, b)])).toEqual(await state([a, b]));
    expect(await state([mergeWrites(a, b)])).toEqual({ events: [ev('1'), ev('9', 5)], parked: [pk('2')], meta: 'b' });
  });

  it('a later delete beats an earlier put, and a later put beats an earlier delete', async () => {
    const seed: Write = { events: { put: [ev('x')] } };
    const a: Write = { events: { put: [ev('y')], del: ['x'] } };
    const b: Write = { events: { del: ['y'], put: [ev('x', 7)] } };
    expect(await state([seed, mergeWrites(a, b)])).toEqual(await state([seed, a, b]));
  });

  it('never names an id in both put and del of the result', () => {
    const m = mergeWrites({ events: { del: ['x'], put: [ev('y')] } }, { events: { put: [ev('x')], del: ['y'] } });
    expect(m.events!.put!.map((r) => r.id)).toEqual(['x']);
    expect(m.events!.del).toEqual(['y']);
  });

  it('keeps the barrier rows of both, the later one winning per id', () => {
    const d = (id: string, at: number) => ({ id, type: 'event' as const, author: null, c: null, at });
    const m = mergeWrites({ deleted: { put: [d('1', 1), d('2', 1)] } }, { deleted: { put: [d('1', 2)] } });
    expect(m.deleted!.put).toEqual([d('1', 2), d('2', 1)]);
  });

  it('barrier rows of one id in the two key spaces are two rows: deleting one leaves the other (spec 05 §7)', () => {
    const row = (type: 'event' | 'blob') => ({ id: 'x', type, author: null, c: null, at: 1 });
    const m = mergeWrites({ deleted: { put: [row('event'), row('blob')] } }, { deleted: { del: [k('x', 'blob')] } });
    expect(m.deleted).toEqual({ put: [row('event')], del: [k('x', 'blob')] });
  });

  it('merges barrier deletions like any other part, and counts them as a write', async () => {
    const d = (id: string) => ({ id, type: 'event' as const, author: null, c: null, at: 1 });
    const seed: Write = { deleted: { put: [d('1'), d('2')] } };
    const a: Write = { deleted: { put: [d('3')], del: [k('1')] } };
    const b: Write = { deleted: { del: [k('3')], put: [d('1')] } };
    const ids = async (ws: Write[]) => {
      const s = memoryStore();
      for (const x of ws) await s.commit(x);
      return (await s.deletedRows()).map((r) => r.id);
    };
    expect(await ids([seed, mergeWrites(a, b)])).toEqual(await ids([seed, a, b]));
    expect(await ids([seed, mergeWrites(a, b)])).toEqual(['1', '2']);
    expect(isEmptyWrite({ deleted: { del: [k('1')] } })).toBe(false);
    expect(isEmptyWrite({ deleted: { del: [] } })).toBe(true);
    expect(mergeWrites({ deleted: { del: [k('1')] } }, { deleted: { del: [k('2')] } }).deleted).toEqual({ del: [k('1'), k('2')] });
  });

  it('does not modify its inputs and merges nothing into nothing', () => {
    const a: Write = { events: { put: [ev('1')] } };
    const b: Write = { events: { del: ['1'] } };
    mergeWrites(a, b);
    expect(a).toEqual({ events: { put: [ev('1')] } });
    expect(b).toEqual({ events: { del: ['1'] } });
    expect(isEmptyWrite(mergeWrites({}, {}))).toBe(true);
    expect(isEmptyWrite({ meta: { k: null } })).toBe(false);
    expect(isEmptyWrite({ events: { put: [] } })).toBe(true);
  });
});

describe('applyToRows', () => {
  it('gives what readAll would return after the commit', async () => {
    const seed: Write = { events: { put: [ev('1'), ev('2')] }, parked: { put: [pk('3')] }, blobs: { put: [{ sha256: 'aa', bytes: new Uint8Array(1), servers: {} }] } };
    const w: Write = { events: { del: ['1'], put: [ev('4')] }, parked: { del: ['3'] }, blobs: { del: ['aa'], put: [{ sha256: 'bb', bytes: new Uint8Array(1), servers: {} }] } };
    const s = memoryStore();
    await s.commit(seed);
    const before = await s.readAll();
    await s.commit(w);
    expect(applyToRows(before, w)).toEqual(await s.readAll());
  });
});

it('merged and projected writes keep equal-ref event/blob queues independent', async () => {
  const ref = 'ab'.repeat(32);
  const event = { id: `event:${ref}`, type: 'event' as const, ref, createdAt: 1, relays: {}, needs: [ref] };
  const blob = { id: `blob:${ref}`, type: 'blob' as const, ref, createdAt: 1, relays: {} };
  const a: Write = { outbox: { put: [event, blob] } };
  const b: Write = { outbox: { del: [event.id] } };
  const combined = mergeWrites(a, b);
  expect(combined.outbox).toEqual({ put: [blob], del: [event.id] });
  expect(a.outbox?.put).toEqual([event, blob]);
  const store = memoryStore();
  const before = await store.readAll();
  await store.commit(combined);
  expect(applyToRows(before, combined)).toEqual(await store.readAll());
  expect(await store.outbox()).toEqual([blob]);
});
