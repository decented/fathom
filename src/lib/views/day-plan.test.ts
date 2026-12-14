import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc } from '../../../test/fixtures/views';
import type { Rng, SaveRequest } from '../core';
import { addBlockRequest, editBlockRequest, moveBlockRequests, removeBlockRequests, splitBlockRequests } from '../ui/plan/day-plan-requests';
import { dayDone, dayPlan, lanesOf, minuteOf, timeOf } from './day-plan';

// A person's plan for today (spec 08 §8), and what planning saves. The scenario signs on Tuesday 14 November 2023.
const TODAY = '2023-11-14';
const clock = { nowSec: utc(2023, 11, 14), tz: 'UTC' };
let n = 0;
const rng: Rng = { bytes: (k) => new Uint8Array(k).fill(++n) };

function build() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const fact = (type: string, i: number, set: Record<string, unknown>, op = 'create') => s.fact('mumPhone', 'mum', 'private', { type, item: itemId(i), op, set } as never);
  const habit = (i: number, title: string, per_week: number, more: Record<string, unknown> = {}) => fact('habit', i, { title, owner: mum, per_week, status: 'active', ...more });
  const check = (i: number, h: number, date: string) => fact('habit.check', i, { habit_id: itemId(h), date });
  const todo = (i: number, title: string, date?: string) => fact('todo', i, { title, owner: mum, deadline: date ? { kind: 'soft', date } : { kind: 'none' } });
  const project = (i: number, title: string) => fact('project', i, { title, owner: mum, deadline: { kind: 'none' }, status: 'active', shared: false });
  const block = (i: number, kind: string, ref: number | null, more: Record<string, unknown> = {}) =>
    fact('plan.block', i, { date: TODAY, kind, order: i * 1000, ...(ref === null ? {} : { ref_id: itemId(ref) }), ...more });
  const plan = () => dayPlan(snapshotOf(s), mum, clock, mum);
  return { s, mum, fact, habit, check, todo, project, block, plan };
}

describe('what is ready to add', () => {
  it('a daily habit waits until it is planned or done; its own length and usual start come with it', () => {
    const w = build();
    w.habit(1, 'Push-ups', 7, { minutes: 5, start: '07:30' });
    w.habit(2, 'Reading', 7);
    expect(w.plan().ready.habits).toMatchObject([{ title: 'Push-ups', minutes: 5, start: '07:30', canAdd: true }, { title: 'Reading', minutes: 15, start: null }]);
    w.block(10, 'habit', 1);
    w.check(11, 2, TODAY);
    expect(w.plan().ready.habits).toEqual([]);
  });

  it('a habit for so many days a week counts down as it is planned, and planning is not doing', () => {
    const w = build();
    w.habit(1, 'Bike ride', 2);
    expect(w.plan().ready.habits).toMatchObject([{ left: 2, doneThisWeek: 0, planned: false, canAdd: true }]);
    w.block(10, 'habit', 1);
    expect(w.plan().ready.habits).toMatchObject([{ left: 1, doneThisWeek: 0, planned: true, canAdd: false }]);
    expect(w.plan().untimed).toMatchObject([{ title: 'Bike ride', done: false }]);
    w.check(11, 1, TODAY);
    expect(w.plan().ready.habits).toMatchObject([{ left: 1, doneThisWeek: 1, planned: false, doneToday: true, canAdd: false }]);
    expect(w.plan().untimed).toMatchObject([{ done: true }]);
    w.check(12, 1, '2023-11-13');
    expect(w.plan().ready.habits).toEqual([]);
  });

  it('to-dos leave when they are planned; a project can have time set aside again and again', () => {
    const w = build();
    w.todo(1, 'Late', '2023-11-10');
    w.todo(2, 'Some day');
    w.project(3, 'Treehouse');
    w.block(10, 'todo', 1);
    w.block(11, 'project', 3);
    const p = w.plan();
    expect(p.ready.due).toEqual([]);
    expect(p.ready.otherTodos.map((r) => r.title)).toEqual(['Some day']);
    expect(p.ready.projects.map((r) => r.title)).toEqual(['Treehouse']);
  });
});

describe('the plan', () => {
  it('puts timed things in time order and the rest in the person\'s order; another day\'s, and things whose to-do or habit is gone, are left out', () => {
    const w = build();
    w.block(10, 'other', null, { title: 'Lunch', start: '12:00', minutes: 45 });
    w.block(11, 'other', null, { title: 'Walk', start: '08:00' });
    w.block(13, 'other', null, { title: 'Second', order: 2 });
    w.block(12, 'other', null, { title: 'First', order: 1 });
    w.block(14, 'other', null, { title: 'Yesterday', date: '2023-11-13' });
    w.block(15, 'habit', 99);
    const p = w.plan();
    expect(p.timed.map((b) => [b.title, b.start, b.minutes])).toEqual([['Walk', '08:00', 30], ['Lunch', '12:00', 45]]);
    expect(p.untimed.map((b) => b.title)).toEqual(['First', 'Second']);
  });

  it('a habit planned on two devices is one thing, and taking it out takes out both', () => {
    const w = build();
    w.habit(1, 'Push-ups', 7);
    w.block(10, 'habit', 1);
    w.block(11, 'habit', 1);
    expect(w.plan().untimed).toHaveLength(1);
    expect(removeBlockRequests(snapshotOf(w.s), w.mum, itemId(10)).map((r) => r.content.item).sort()).toEqual([itemId(10), itemId(11)].sort());
  });

  it('what the day held: done things by name, and the rest as planned', () => {
    const w = build();
    w.habit(1, 'Push-ups', 7);
    w.check(2, 1, TODAY);
    w.project(3, 'Treehouse');
    w.block(10, 'project', 3, { done: true });
    w.block(11, 'other', null, { title: 'Lunch' });
    expect(dayDone(snapshotOf(w.s), w.mum, clock, w.mum)).toEqual({ done: ['Push-ups', 'Treehouse'], planned: ['Lunch'] });
  });
});

describe('what planning saves', () => {
  const set = (r: SaveRequest | null | undefined) => r?.content.set;
  it('adds after what is there, in the person\'s own tier; a habit goes in once', () => {
    const w = build();
    w.habit(1, 'Push-ups', 7);
    w.block(10, 'habit', 1, { order: 500 });
    const snap = snapshotOf(w.s);
    expect(addBlockRequest(snap, w.mum, TODAY, itemId(20), { kind: 'habit', refId: itemId(1) })).toBeNull();
    expect(addBlockRequest(snap, w.mum, TODAY, itemId(20), { kind: 'other', title: '  ' })).toBeNull();
    expect(addBlockRequest(snap, w.mum, TODAY, itemId(20), { kind: 'other', title: ' Lunch ', start: '12:00', minutes: 45 })).toEqual({
      vaultOwner: w.mum, tierName: 'private',
      content: { type: 'plan.block', item: itemId(20), op: 'create', set: { date: TODAY, kind: 'other', order: 1500, title: 'Lunch', start: '12:00', minutes: 45 } },
    });
  });

  it('edits only what changed, and null takes the time away', () => {
    const w = build();
    w.block(10, 'other', null, { title: 'Lunch', start: '12:00' });
    const snap = snapshotOf(w.s);
    expect(editBlockRequest(snap, w.mum, itemId(10), { start: '12:00', title: 'Lunch', done: false })).toBeNull();
    expect(set(editBlockRequest(snap, w.mum, itemId(10), { start: null, minutes: 20 }))).toEqual({ start: null, minutes: 20 });
  });

  it('moving swaps two neighbours, stops at the ends, and renumbers when two devices used one place', () => {
    const w = build();
    for (const i of [10, 11, 12]) w.block(i, 'other', null, { title: `T${i}` });
    const snap = snapshotOf(w.s);
    const list = w.plan().untimed;
    expect(moveBlockRequests(snap, w.mum, list, itemId(10), -1)).toEqual([]);
    expect(moveBlockRequests(snap, w.mum, list, itemId(11), -1).map((r) => [r!.content.item, set(r)])).toEqual([[itemId(11), { order: 10000 }], [itemId(10), { order: 11000 }]]);
    const same = list.map((b) => ({ ...b, order: 7 }));
    expect(moveBlockRequests(snap, w.mum, same, itemId(12), -1).map((r) => [r!.content.item, set(r)])).toEqual([[itemId(10), { order: 1000 }], [itemId(12), { order: 2000 }], [itemId(11), { order: 3000 }]]);
  });

  it('cuts project time in two, one part after the other; a habit stays whole', () => {
    const w = build();
    w.habit(1, 'Push-ups', 7);
    w.project(3, 'Treehouse');
    w.block(10, 'project', 3, { start: '09:00', minutes: 90 });
    w.block(11, 'habit', 1);
    const snap = snapshotOf(w.s);
    const p = w.plan();
    const [first, second] = splitBlockRequests(snap, w.mum, TODAY, p.timed[0]!, rng);
    expect(set(first)).toEqual({ minutes: 45 });
    expect(set(second)).toEqual({ date: TODAY, kind: 'project', ref_id: itemId(3), order: 10001, minutes: 45, start: '09:45' });
    expect(splitBlockRequests(snap, w.mum, TODAY, p.untimed[0]!, rng)).toEqual([]);
  });
});

describe('times and lanes', () => {
  it('reads and writes minutes, held inside the day', () => {
    expect(minuteOf('09:05')).toBe(545);
    expect([timeOf(545), timeOf(-5), timeOf(5000)]).toEqual(['09:05', '00:00', '23:59']);
  });
  it('sets overlapping things side by side and gives the rest the full width', () => {
    const lanes = lanesOf([{ key: 'a', start: 60, end: 120 }, { key: 'b', start: 90, end: 150 }, { key: 'c', start: 120, end: 140 }, { key: 'd', start: 150, end: 160 }]);
    expect(lanes.get('a')).toEqual({ lane: 0, lanes: 2 });
    expect(lanes.get('b')).toEqual({ lane: 1, lanes: 2 });
    expect(lanes.get('c')).toEqual({ lane: 0, lanes: 2 });
    expect(lanes.get('d')).toEqual({ lane: 0, lanes: 1 });
  });
});
