import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import type { Rng } from '../../core';
import { deleteHabitRequest, editHabitRequest, habitCheckRequests, habitStatusRequest, newHabitRequest } from './habit-requests';

// What the Habits screens save (spec 08 §7, 06 §4).
const rng: Rng = { bytes: (n) => new Uint8Array(n).fill(7) };

function build() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const sam = s.fx.people.sam.pubkey;
  const habit = (n: number, owner: 'mum' | 'sam' = 'mum', status = 'active') =>
    s.fact(owner === 'mum' ? 'mumPhone' : 'samPhone', owner, owner === 'mum' ? 'private' : 'own', { type: 'habit', item: itemId(n), op: 'create', set: { title: 'Push-ups', owner: owner === 'mum' ? mum : sam, per_week: 7, status } });
  const check = (n: number, habitN: number, date: string) => s.fact('mumPhone', 'mum', 'private', { type: 'habit.check', item: itemId(n), op: 'create', set: { habit_id: itemId(habitN), date } });
  return { s, mum, sam, habit, check };
}

describe('habit requests', () => {
  it('a new habit is active, trimmed, and sits in the person\'s own tier: private for an adult, own for a child', () => {
    const { s, mum, sam } = build();
    const snap = snapshotOf(s);
    expect(newHabitRequest(snap, mum, itemId(1), { title: '  Push-ups ', perWeek: 3 })).toEqual({
      vaultOwner: mum,
      tierName: 'private',
      content: { type: 'habit', item: itemId(1), op: 'create', set: { title: 'Push-ups', owner: mum, per_week: 3, status: 'active' } },
    });
    expect(newHabitRequest(snap, sam, itemId(2), { title: 'Reading', perWeek: 99 })).toMatchObject({ vaultOwner: sam, tierName: 'own', content: { set: { per_week: 7 } } });
  });

  it('an edit carries only what changed, and nothing when nothing did', () => {
    const { s, mum, habit } = build();
    habit(1);
    const snap = snapshotOf(s);
    expect(editHabitRequest(snap, mum, itemId(1), { title: 'Push-ups', perWeek: 7 })).toBeNull();
    expect(editHabitRequest(snap, mum, itemId(1), { title: 'Sit-ups', perWeek: 7 })?.content).toEqual({ type: 'habit', item: itemId(1), op: 'edit', set: { title: 'Sit-ups' } });
    expect(editHabitRequest(snap, mum, itemId(1), { title: 'Push-ups', perWeek: 2 })?.content.set).toEqual({ per_week: 2 });
    expect(editHabitRequest(snap, mum, itemId(9), { title: 'Gone', perWeek: 2 })).toBeNull();
  });

  it('a field the form left as it opened is not put back over a change made elsewhere', () => {
    const { s, mum, habit } = build();
    habit(1);
    // The form opened with these; the habit was then changed on another device.
    const base = { title: 'Push-ups', perWeek: 7, minutes: 15, start: '' };
    s.fact('mumPhone', 'mum', 'private', { type: 'habit', item: itemId(1), op: 'edit', set: { per_week: 5, minutes: 30, start: '07:30' } });
    const snap = snapshotOf(s);
    expect(editHabitRequest(snap, mum, itemId(1), base, base)).toBeNull();
    expect(editHabitRequest(snap, mum, itemId(1), { ...base, title: 'Sit-ups' }, base)?.content.set).toEqual({ title: 'Sit-ups' });
    expect(editHabitRequest(snap, mum, itemId(1), { ...base, perWeek: 2, minutes: 45, start: '08:00' }, base)?.content.set).toEqual({ per_week: 2, minutes: 45, start: '08:00' });
  });

  it('stopping and starting again are edits of the status; deleting is the tombstone', () => {
    const { s, mum, habit } = build();
    habit(1);
    const snap = snapshotOf(s);
    expect(habitStatusRequest(snap, mum, itemId(1), 'active')).toBeNull();
    expect(habitStatusRequest(snap, mum, itemId(1), 'archived')?.content).toEqual({ type: 'habit', item: itemId(1), op: 'edit', set: { status: 'archived' } });
    expect(deleteHabitRequest(snap, mum, itemId(1))).toEqual({ vaultOwner: mum, tierName: 'private', content: { type: 'habit', item: itemId(1), op: 'tombstone' } });
    expect(deleteHabitRequest(snap, mum, itemId(9))).toBeNull();
  });

  it('a day done is one new check in the habit\'s tier, and none when the day already has one', () => {
    const { s, mum, habit, check } = build();
    habit(1);
    check(10, 1, '2023-11-13');
    const snap = snapshotOf(s);
    const [made, ...rest] = habitCheckRequests(snap, mum, itemId(1), '2023-11-14', true, rng);
    expect(rest).toEqual([]);
    expect(made).toMatchObject({ vaultOwner: mum, tierName: 'private', content: { type: 'habit.check', op: 'create', set: { habit_id: itemId(1), date: '2023-11-14' } } });
    expect(made!.content.item).toMatch(/^[0-9a-f]{32}$/);
    expect(habitCheckRequests(snap, mum, itemId(1), '2023-11-13', true, rng)).toEqual([]);
    expect(habitCheckRequests(snap, mum, itemId(9), '2023-11-14', true, rng)).toEqual([]);
  });

  it('taking a day back tombstones every check of that day, and only that day', () => {
    const { s, mum, habit, check } = build();
    habit(1);
    check(10, 1, '2023-11-13');
    check(11, 1, '2023-11-13');
    check(12, 1, '2023-11-12');
    const snap = snapshotOf(s);
    expect(habitCheckRequests(snap, mum, itemId(1), '2023-11-13', false, rng).map((r) => r.content)).toEqual([
      { type: 'habit.check', item: itemId(10), op: 'tombstone' },
      { type: 'habit.check', item: itemId(11), op: 'tombstone' },
    ]);
    expect(habitCheckRequests(snap, mum, itemId(1), '2023-11-10', false, rng)).toEqual([]);
  });
});
