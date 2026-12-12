import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc, withCreatedAt } from '../../../test/fixtures/views';
import { calendarView } from './calendar';
import { todoById } from './todo-by-id';
import { DONE_VISIBLE_SEC, todoGroup, todos } from './todos';

// 2026-10-15 is a Thursday; the Monday-start week ends Sunday 2026-10-18.
const NOW = utc(2026, 10, 15, 12, 0);
const clock = { nowSec: NOW, tz: 'UTC' };
const deadline = (date: string, time?: string) => ({ kind: 'hard', date, ...(time ? { time } : {}) });

describe('todoGroup (spec 08 §1, §3)', () => {
  it('puts a deadline in Overdue, Today, This week, Later or No deadline', () => {
    const g = (d: ReturnType<typeof deadline> | { kind: 'none' }) => todoGroup(d as never, clock);
    expect(g({ kind: 'none' })).toBe('none');
    expect(g(deadline('2026-10-14'))).toBe('overdue');
    expect(g(deadline('2026-10-15'))).toBe('today'); // no time: by the end of the day
    expect(g(deadline('2026-10-15', '23:59'))).toBe('today');
    expect(g(deadline('2026-10-15', '11:59'))).toBe('overdue');
    expect(g(deadline('2026-10-15', '12:00'))).toBe('today');
    expect(g(deadline('2026-10-16'))).toBe('week');
    expect(g(deadline('2026-10-18'))).toBe('week'); // Sunday closes the week
    expect(g(deadline('2026-10-19'))).toBe('later');
  });

  it("uses the clock's zone for 'today' and the week, and a deadline's own zone for overdue", () => {
    // 12:00 UTC is 01:00 on the 16th in Auckland (UTC+13 in October).
    expect(todoGroup(deadline('2026-10-15') as never, { nowSec: NOW, tz: 'Pacific/Auckland' })).toBe('overdue');
    expect(todoGroup(deadline('2026-10-16') as never, { nowSec: NOW, tz: 'Pacific/Auckland' })).toBe('today');
    // 12:00 UTC is 05:00 in Los Angeles: a 09:00 deadline there is still ahead, though 09:00 has gone in UTC.
    const la = { kind: 'hard', date: '2026-10-15', time: '09:00', tz: 'America/Los_Angeles' };
    expect(todoGroup(la as never, clock)).toBe('today');
    expect(todoGroup({ ...la, tz: 'Not/AZone' } as never, clock)).toBe('overdue');
  });

  it('a week that starts on Sunday ends on Saturday', () => {
    expect(todoGroup(deadline('2026-10-17') as never, clock, 0)).toBe('week');
    expect(todoGroup(deadline('2026-10-18') as never, clock, 0)).toBe('later');
  });
});

describe('todos (spec 08 §3)', () => {
  function build() {
    const s = scenario();
    s.standardFamily();
    const add = (n: number, title: string, d: unknown, by: 'mumPhone' | 'samPhone' = 'mumPhone', owner: 'mum' | 'sam' = 'mum') =>
      s.fact(by, owner, owner === 'mum' ? 'private' : 'own', { type: 'todo', item: itemId(n), op: 'create', set: { title, owner: s.fx.people[owner].pubkey, deadline: d } });
    return { s, add };
  }

  it('groups open to-dos; inside a group nearest deadline first, then oldest creation (l)', () => {
    const { s, add } = build();
    add(1, 'later b', deadline('2026-11-02'));
    add(2, 'none', { kind: 'none' });
    add(3, 'overdue', deadline('2026-10-01'));
    add(4, 'today afternoon', deadline('2026-10-15', '16:00'));
    add(5, 'today no time', deadline('2026-10-15'));
    add(6, 'today morning-ish', deadline('2026-10-15', '13:00'));
    add(7, 'week', deadline('2026-10-17'));
    add(8, 'later a', deadline('2026-11-02'));
    add(9, 'none too', { kind: 'none' });
    const mum = s.fx.people.mum.pubkey;
    const l = todos(snapshotOf(s), mum, clock, mum);
    const t = (rows: { title: string }[]) => rows.map((r) => r.title);
    expect(t(l.overdue)).toEqual(['overdue']);
    expect(t(l.today)).toEqual(['today morning-ish', 'today afternoon', 'today no time']);
    expect(t(l.week)).toEqual(['week']);
    expect(t(l.later)).toEqual(['later b', 'later a']);
    expect(t(l.none)).toEqual(['none', 'none too']);
    expect(l.overdue[0]!.group).toBe('overdue');
  });

  it('orders timed tasks by when they are due, including tasks without a stored zone', () => {
    const { s, add } = build();
    add(1, '16:00 UTC', { ...deadline('2026-10-15', '09:00'), tz: 'America/Los_Angeles' });
    add(2, '13:00 UTC', deadline('2026-10-15', '14:00')); // viewer in London
    add(3, '13:30 UTC', { ...deadline('2026-10-15', '13:30'), tz: 'UTC' });
    const mum = s.fx.people.mum.pubkey;
    const result = todos(snapshotOf(s), mum, { ...clock, tz: 'Europe/London' }, mum);
    expect(result.today.map(row => row.title)).toEqual(['13:00 UTC', '13:30 UTC', '16:00 UTC']);
  });

  it('keeps done to-dos for 7 days from the tick, newest tick first, then moves them to history', () => {
    const { s, add } = build();
    const mum = s.fx.people.mum.pubkey;
    for (const n of [1, 2, 3]) add(n, `t${n}`, { kind: 'none' });
    const t1 = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'tick' });
    const t2 = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick', cites: [itemId(40)] });
    const t3 = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'tick' });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'untick' });
    const snap = withCreatedAt(snapshotOf(s), { [t1.id]: NOW - DONE_VISIBLE_SEC - 1, [t2.id]: NOW - 3600, [t3.id]: NOW - 10 });
    const l = todos(snap, mum, clock, mum);
    expect(l.done.map((r) => r.title)).toEqual(['t2']);
    expect(l.done[0]!.doneCites).toEqual([itemId(40)]);
    expect(l.history.map((r) => r.title)).toEqual(['t1']);
    expect(l.none.map((r) => r.title)).toEqual(['t3']); // unticked again: open
    // Exactly 7 days is already out of the list.
    const edge = withCreatedAt(snapshotOf(s), { [t1.id]: NOW - DONE_VISIBLE_SEC, [t2.id]: NOW - DONE_VISIBLE_SEC + 1 });
    const e = todos(edge, mum, clock, mum);
    expect(e.done.map((r) => r.title)).toEqual(['t2']);
    expect(e.history.map((r) => r.title)).toEqual(['t1']);
  });

  it('a re-issued tick counts from its `at`, not its signed time (spec 06 §4, 08 §4)', () => {
    const { s, add } = build();
    const mum = s.fx.people.mum.pubkey;
    for (const n of [1, 2]) add(n, `t${n}`, { kind: 'none' });
    // Both ticks are signed "now"; the scenario signs at 1_700_000_000, so `at` is earlier than that.
    const old = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'tick', at: 1_699_000_000 });
    const recent = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick', at: 1_699_999_000 });
    const snap = withCreatedAt(snapshotOf(s), { [old.id]: NOW, [recent.id]: NOW });
    expect(snap.ledger.status.get(old.id)).toEqual({ kind: 'accepted' });
    const l = todos(snap, mum, { nowSec: 1_699_999_000 + 3600, tz: 'UTC' }, mum);
    expect(l.done.map((r) => [r.title, r.doneAt])).toEqual([['t2', 1_699_999_000]]);
    expect(l.history.map((r) => [r.title, r.doneAt])).toEqual([['t1', 1_699_000_000]]);
  });

  it('refuses a tick whose `at` is later than its created_at (bad-fields)', () => {
    const { s, add } = build();
    add(1, 't1', { kind: 'none' });
    const bad = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'tick', at: 1_700_000_001 });
    const snap = snapshotOf(s);
    expect(snap.ledger.status.get(bad.id)).toEqual({ kind: 'refused', reason: 'bad-fields' });
    expect(todos(snap, s.fx.people.mum.pubkey, clock, s.fx.people.mum.pubkey).none.map((r) => r.title)).toEqual(['t1']);
  });

  it('orders the Done section by the tick, not by the to-do', () => {
    const { s, add } = build();
    const mum = s.fx.people.mum.pubkey;
    add(1, 'first made', { kind: 'none' });
    add(2, 'second made', { kind: 'none' });
    const a = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick' });
    const b = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'tick' });
    // The earlier tick carries the later signed time: order is still by l.
    const l = todos(withCreatedAt(snapshotOf(s), { [a.id]: NOW - 10, [b.id]: NOW - 20 }), mum, clock, mum);
    expect(l.done.map((r) => r.title)).toEqual(['first made', 'second made']);
  });

  it("shows 'Added by' for a guardian's to-do on a child's list, with the buttons the viewer may use", () => {
    const { s, add } = build();
    const { sam, mum } = { sam: s.fx.people.sam.pubkey, mum: s.fx.people.mum.pubkey };
    add(1, 'from mum', { kind: 'none' }, 'mumPhone', 'sam');
    add(2, 'own', { kind: 'none' }, 'samPhone', 'sam');
    const snap = snapshotOf(s);
    const asSam = todos(snap, sam, clock, sam).none;
    expect(asSam.map((r) => [r.title, r.addedBy?.name ?? null, r.can.edit, r.can.tick])).toEqual([
      ['from mum', 'Mum', false, true],
      ['own', null, true, true],
    ]);
    expect(todos(snap, sam, clock, mum).none.map((r) => [r.can.edit, r.can.delete, r.can.tick])).toEqual([
      [true, true, false],
      [true, true, false],
    ]);
  });

  it('hides tombstoned to-dos and other people\'s lists', () => {
    const { s, add } = build();
    add(1, 'gone', { kind: 'none' });
    add(2, 'sam only', { kind: 'none' }, 'samPhone', 'sam');
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(1), op: 'tombstone' });
    const mum = s.fx.people.mum.pubkey;
    const l = todos(snapshotOf(s), mum, clock, mum);
    expect(Object.values(l).flat()).toEqual([]);
  });

  it('ignores created_at for order: creation order is by l', () => {
    const { s, add } = build();
    const a = add(1, 'made first', { kind: 'none' });
    const b = add(2, 'made second', { kind: 'none' });
    const mum = s.fx.people.mum.pubkey;
    const snap = withCreatedAt(snapshotOf(s), { [a.id]: 900, [b.id]: 100 });
    expect(todos(snap, mum, clock, mum).none.map((r) => r.title)).toEqual(['made first', 'made second']);
  });
});

describe('todoById (the calendar deadline link opens one to-do)', () => {
  function build() {
    const s = scenario();
    s.standardFamily();
    const add = (n: number, title: string, d: unknown) =>
      s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(n), op: 'create', set: { title, owner: s.fx.people.mum.pubkey, deadline: d } });
    return { s, add };
  }

  it('finds an open to-do, a recently done one and one done long ago, by owner and id', () => {
    const { s, add } = build();
    const mum = s.fx.people.mum.pubkey;
    for (const n of [1, 2, 3]) add(n, `t${n}`, deadline('2026-10-20'));
    const t2 = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(2), op: 'tick' });
    const t3 = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(3), op: 'tick' });
    const snap = withCreatedAt(snapshotOf(s), { [t2.id]: NOW - 60, [t3.id]: NOW - DONE_VISIBLE_SEC - 60 });
    expect(todoById(snap, mum, itemId(1), clock, mum)).toMatchObject({ title: 't1', done: false, group: 'later' });
    expect(todoById(snap, mum, itemId(2), clock, mum)).toMatchObject({ title: 't2', done: true });
    expect(todoById(snap, mum, itemId(3), clock, mum)).toMatchObject({ title: 't3', done: true });
  });

  it('is null for an id that does not exist, or one that belongs to another owner', () => {
    const { s, add } = build();
    const { mum, sam } = { mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey };
    add(1, 't1', { kind: 'none' });
    const snap = snapshotOf(s);
    expect(todoById(snap, mum, itemId(9), clock, mum)).toBeNull();
    expect(todoById(snap, sam, itemId(1), clock, mum)).toBeNull();
  });
  it("is null for a to-do this viewer's tiers do not read, as the calendar hides it", () => {
    const { s, add } = build();
    const { mum, sam } = { mum: s.fx.people.mum.pubkey, sam: s.fx.people.sam.pubkey };
    add(1, 'mum private', deadline('2026-10-20')); // a guardian's private tier: only mum reads it
    const snap = snapshotOf(s);
    expect(todoById(snap, mum, itemId(1), clock, mum)).toMatchObject({ title: 'mum private' });
    expect(calendarView(snap, sam, { view: 'month', date: '2026-10-20', tz: 'UTC' }).deadlines).toEqual([]); // the calendar already hides it from sam
    expect(todoById(snap, mum, itemId(1), clock, sam)).toBeNull();
  });
});

it('groups timed deadlines on the same viewer day as Calendar when midnight separates the zones', () => {
  const here = { nowSec: utc(2026, 10, 18, 12), tz: 'UTC' };
  // Auckland Monday morning is still Sunday in UTC. Los Angeles Sunday evening is already Monday.
  expect(todoGroup({ kind: 'hard', date: '2026-10-19', time: '09:00', tz: 'Pacific/Auckland' }, here)).toBe('today');
  expect(todoGroup({ kind: 'hard', date: '2026-10-18', time: '22:00', tz: 'America/Los_Angeles' }, here)).toBe('later');
});

it('orders local deadlines on early Gregorian dates without mapping them to the 1900s', () => {
  const here = { nowSec: Date.parse('0099-01-01T12:00:00Z') / 1000, tz: 'UTC' };
  expect(todoGroup({ kind: 'hard', date: '0099-01-01' }, here)).toBe('today');
  expect(todoGroup({ kind: 'hard', date: '0099-01-10' }, here)).toBe('later');
});
