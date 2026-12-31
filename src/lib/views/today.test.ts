import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc, withCreatedAt } from '../../../test/fixtures/views';
import { dayPlan, today } from './today';

describe('today (spec 15 §2)', () => {
  it('gathers what is due or overdue, the active projects and whether today is logged', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const add = (n: number, title: string, deadline: unknown) =>
      s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: itemId(n), op: 'create', set: { title, owner: mum, deadline } });
    add(1, 'overdue', { kind: 'hard', date: '2026-10-10' });
    add(2, 'due today', { kind: 'soft', date: '2026-10-15' });
    add(3, 'next week', { kind: 'hard', date: '2026-10-20' });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(10), op: 'create', set: { title: 'On', owner: mum, status: 'active', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'project', item: itemId(11), op: 'create', set: { title: 'Off', owner: mum, status: 'done', deadline: { kind: 'none' } } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(20), op: 'create', set: { date: '2026-10-15', mode: 'write', text: 'today' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(21), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'yesterday' } });
    const t = today(snapshotOf(s), mum, { nowSec: utc(2026, 10, 15), tz: 'UTC' }, mum);
    expect(t.date).toBe('2026-10-15');
    expect(t.overdue.map((x) => x.title)).toEqual(['overdue']);
    expect(t.dueToday.map((x) => x.title)).toEqual(['due today']);
    expect(t.activeProjects.map((x) => x.title)).toEqual(['On']);
    expect(t.loggedToday).toBe(1);
    expect(t.firstEntryAt).not.toBeNull();
  });

  it('shows the latest entry’s title, or its first written line, and places marks by the actual day of writing', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const clock = { nowSec: utc(2026, 10, 15, 12), tz: 'UTC' };
    const previous = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(30), op: 'create', set: { date: '2026-10-14', mode: 'write', text: 'A backdated entry' } });
    const latest = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(31), op: 'create', set: { date: '2026-10-15', mode: 'write', title: 'A different title', text: 'First line\nSecond line' } });
    const snap = withCreatedAt(snapshotOf(s), { [previous.id]: clock.nowSec - 3600, [latest.id]: clock.nowSec - 60 });
    const view = today(snap, mum, clock, mum);
    expect(view.latestEntry).toEqual({ id: itemId(31), line: 'A different title', createdAt: clock.nowSec - 60 });
    const untitled = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(32), op: 'create', set: { date: '2026-10-15', mode: 'write', text: 'First line\nSecond line' } });
    expect(today(withCreatedAt(snapshotOf(s), { [previous.id]: clock.nowSec - 3600, [latest.id]: clock.nowSec - 60, [untitled.id]: clock.nowSec - 30 }), mum, clock, mum).latestEntry?.line).toBe('First line');
    expect([...view.writtenToday].sort((a, b) => a - b)).toEqual([clock.nowSec - 3600, clock.nowSec - 60]);
    expect(view.loggedToday).toBe(1);
  });

  it('keeps participant-less plans and my plans, splitting at the exclusive finish instant', () => {
    const rows = [
      { id: 'others', occurrence: { participants: ['b'], endInstant: 15000 } },
      { id: 'all-day', occurrence: {} },
      { id: 'next', occurrence: { participants: ['b', 'a'], endInstant: 11000 } },
      { id: 'finished', occurrence: { participants: [], endInstant: 10000 } },
    ];
    const day = dayPlan(rows, 'a', 10);
    expect(day.events.map(row => row.id)).toEqual(['all-day', 'next', 'finished']);
    expect(day.stillToCome.map(row => row.id)).toEqual(['all-day', 'next']);
    expect(day.soFar.map(row => row.id)).toEqual(['finished']);
  });

  it('has no first entry time for a person who has not written', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    expect(today(snapshotOf(s), mum, { nowSec: utc(2026, 10, 15), tz: 'UTC' }, mum).firstEntryAt).toBeNull();
  });
});
