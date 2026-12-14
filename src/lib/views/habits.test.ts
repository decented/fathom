import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc } from '../../../test/fixtures/views';
import { habitGrid, habitRecent, habitRuns, habits } from './habits';

// The scenario signs its facts on 2023-11-14, a Tuesday; the Monday-start week is 13 to 19 November.
const TODAY = '2023-11-14';
const clock = { nowSec: utc(2023, 11, 14), tz: 'UTC' };

describe('habitRuns (spec 08 §7)', () => {
  it('counts days in a row up to today for a habit done every day', () => {
    expect(habitRuns(['2023-11-12', '2023-11-13', '2023-11-14'], 7, TODAY).streak).toEqual({ count: 3, unit: 'day' });
  });
  it('keeps the run going while today is still open, and ends it only after a whole day is missed', () => {
    expect(habitRuns(['2023-11-11', '2023-11-12', '2023-11-13'], 7, TODAY).streak.count).toBe(3);
    expect(habitRuns(['2023-11-10', '2023-11-11', '2023-11-12'], 7, TODAY).streak.count).toBe(0);
  });
  it('remembers the longest run, wherever it was', () => {
    const days = ['2023-10-01', '2023-10-02', '2023-10-03', '2023-10-04', '2023-11-13', '2023-11-14'];
    expect(habitRuns(days, 7, TODAY)).toEqual({ streak: { count: 2, unit: 'day' }, best: { count: 4, unit: 'day' } });
  });
  it('counts a day once however many times it is given, and nothing for no days', () => {
    expect(habitRuns(['2023-11-14', '2023-11-14'], 7, TODAY).streak.count).toBe(1);
    expect(habitRuns([], 7, TODAY)).toEqual({ streak: { count: 0, unit: 'day' }, best: { count: 0, unit: 'day' } });
  });
  it('counts weeks in a row that reached the number, for a habit done so many days a week', () => {
    // Weeks of 30 Oct and 6 Nov each have three days; this week (13 Nov) has one so far.
    const days = ['2023-10-30', '2023-11-01', '2023-11-03', '2023-11-06', '2023-11-07', '2023-11-12', '2023-11-14'];
    expect(habitRuns(days, 3, TODAY)).toEqual({ streak: { count: 2, unit: 'week' }, best: { count: 2, unit: 'week' } });
    // Once this week reaches three it joins the run.
    expect(habitRuns([...days, '2023-11-13', '2023-11-15'], 3, '2023-11-15').streak.count).toBe(3);
  });
  it('a week that fell short ends a weekly run once it is over', () => {
    const days = ['2023-10-23', '2023-10-25', '2023-10-27', '2023-10-30', '2023-11-13', '2023-11-14'];
    expect(habitRuns(days, 3, TODAY)).toEqual({ streak: { count: 0, unit: 'week' }, best: { count: 1, unit: 'week' } });
  });
  it('weeks follow the first day of the week the person chose', () => {
    // Sunday 12 November belongs to the week of the 12th when weeks start on Sunday, and to the week before when they start on Monday.
    const days = ['2023-11-05', '2023-11-12'];
    expect(habitRuns(days, 1, TODAY, 0).streak.count).toBe(2);
    expect(habitRuns(days, 1, TODAY, 1).streak.count).toBe(2);
    expect(habitRuns(['2023-11-12'], 1, TODAY, 0).streak.count).toBe(1);
    expect(habitRuns(['2023-11-05'], 1, TODAY, 1).streak.count).toBe(0);
  });
});

describe('the days drawn (spec 08 §7)', () => {
  it('the strip is the last seven days, ending today', () => {
    const strip = habitRecent(['2023-11-08', '2023-11-14'], TODAY);
    expect(strip.map((d) => d.date)).toEqual(['2023-11-08', '2023-11-09', '2023-11-10', '2023-11-11', '2023-11-12', '2023-11-13', '2023-11-14']);
    expect(strip.map((d) => d.done)).toEqual([true, false, false, false, false, false, true]);
  });
  it('the matrix is whole calendar weeks, the last holding today, with the days still to come marked', () => {
    const grid = habitGrid(['2023-11-13'], TODAY, 2);
    expect(grid.map((week) => week[0]!.date)).toEqual(['2023-11-06', '2023-11-13']);
    expect(grid[1]!.map((d) => d.done)).toEqual([true, false, false, false, false, false, false]);
    expect(grid[1]!.map((d) => d.ahead)).toEqual([false, false, true, true, true, true, true]);
    expect(habitGrid([], TODAY, 2, 0)[1]![0]!.date).toBe('2023-11-12');
  });
});

describe('habits (spec 08 §7)', () => {
  function build() {
    const s = scenario();
    s.standardFamily();
    const person = (who: 'mum' | 'sam') => s.fx.people[who].pubkey;
    const tier = (who: 'mum' | 'sam') => (who === 'mum' ? 'private' : 'own');
    const habit = (n: number, title: string, perWeek: number, owner: 'mum' | 'sam' = 'mum', by: 'mumPhone' | 'samPhone' = owner === 'mum' ? 'mumPhone' : 'samPhone', status = 'active') =>
      s.fact(by, owner, tier(owner), { type: 'habit', item: itemId(n), op: 'create', set: { title, owner: person(owner), per_week: perWeek, status } });
    const check = (n: number, habitN: number, date: string, owner: 'mum' | 'sam' = 'mum') =>
      s.fact(owner === 'mum' ? 'mumPhone' : 'samPhone', owner, tier(owner), { type: 'habit.check', item: itemId(n), op: 'create', set: { habit_id: itemId(habitN), date } });
    const undo = (n: number, owner: 'mum' | 'sam' = 'mum') => s.fact(owner === 'mum' ? 'mumPhone' : 'samPhone', owner, tier(owner), { type: 'habit.check', item: itemId(n), op: 'tombstone' });
    return { s, person, habit, check, undo };
  }

  it('lists a person\'s habits in the order they were made, with today, this week and the run', () => {
    const { s, person, habit, check } = build();
    habit(1, 'Push-ups', 7);
    habit(2, 'Bike ride', 2);
    check(10, 1, '2023-11-12');
    check(11, 1, '2023-11-13');
    check(12, 1, '2023-11-14');
    check(13, 2, '2023-11-13');
    const list = habits(snapshotOf(s), person('mum'), clock, person('mum'));
    expect(list.active.map((h) => h.title)).toEqual(['Push-ups', 'Bike ride']);
    const [pushUps, ride] = list.active;
    expect(pushUps).toMatchObject({ perWeek: 7, doneToday: true, doneThisWeek: 2, streak: { count: 3, unit: 'day' }, days: ['2023-11-12', '2023-11-13', '2023-11-14'] });
    expect(ride).toMatchObject({ perWeek: 2, doneToday: false, doneThisWeek: 1, streak: { count: 0, unit: 'week' } });
    expect(pushUps!.can).toEqual({ edit: true, delete: true, tick: true });
  });

  it('a day taken back is no longer done, and a day ticked on two devices is one day', () => {
    const { s, person, habit, check, undo } = build();
    habit(1, 'Push-ups', 7);
    check(10, 1, '2023-11-14');
    check(11, 1, '2023-11-14');
    check(12, 1, '2023-11-13');
    undo(12);
    const [row] = habits(snapshotOf(s), person('mum'), clock, person('mum')).active;
    expect(row!.days).toEqual(['2023-11-14']);
    expect(row!.streak.count).toBe(1);
  });

  it('a stopped habit moves to its own list, keeps its days and takes no new ones', () => {
    const { s, person, habit, check } = build();
    habit(1, 'Push-ups', 7, 'mum', 'mumPhone', 'archived');
    check(10, 1, '2023-11-13');
    const list = habits(snapshotOf(s), person('mum'), clock, person('mum'));
    expect(list.active).toEqual([]);
    expect(list.archived[0]).toMatchObject({ title: 'Push-ups', days: ['2023-11-13'], can: { tick: false } });
  });

  it('a guardian sees a child\'s habits and who set them, but only the child ticks', () => {
    const { s, person, habit, check } = build();
    habit(1, 'Reading', 7, 'sam', 'mumPhone');
    habit(2, 'Drums', 3, 'sam');
    check(10, 1, '2023-11-14', 'sam');
    const snap = snapshotOf(s);
    const asMum = habits(snap, person('sam'), clock, person('mum')).active;
    expect(asMum.map((h) => [h.title, h.doneToday, h.can.tick, h.can.edit])).toEqual([['Reading', true, false, true], ['Drums', false, false, true]]);
    const asSam = habits(snap, person('sam'), clock, person('sam')).active;
    expect(asSam[0]!.addedBy?.name).toBe(snap.ledger.record.guardians.find((g) => g.pubkey === person('mum'))!.name);
    // The child ticks both, changes their own, and cannot change the one a guardian set.
    expect(asSam.map((h) => [h.can.tick, h.can.edit, h.can.delete])).toEqual([[true, false, false], [true, true, true]]);
    expect(habits(snap, person('mum'), clock, person('mum')).active).toEqual([]);
  });

  it('a check for another person\'s habit, or for no habit, counts nowhere', () => {
    const { s, person, habit, check } = build();
    habit(1, 'Push-ups', 7);
    check(10, 1, '2023-11-14', 'sam');
    check(11, 9, '2023-11-14');
    expect(habits(snapshotOf(s), person('mum'), clock, person('mum')).active[0]!.days).toEqual([]);
  });
});
