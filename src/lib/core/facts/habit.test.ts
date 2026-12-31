import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { authorityFor, type AuthorityContext, type TierName } from './authority';
import { validateFactFields } from './fields';
import { foldItem, type FoldInput } from './fold';
import type { FactType } from './types';

// Habits (spec 08 §7, 06 §4): the `habit` fact, and `habit.check`, one day it was done.
const ITEM = 'ab'.repeat(16);
const HABIT = 'cd'.repeat(16);
const OWNER = 'aa'.repeat(32);
// 2023-11-14T22:13:20Z
const AT = 1_700_000_000;
const make = (type: FactType, op: 'create' | 'edit', set: Record<string, unknown>): FactContent => ({ v: 1, l: '1', type, item: ITEM, op, set });
const ok = (c: FactContent, at = AT) => validateFactFields(c, { owner: OWNER, child: false }, at);
const habit = { title: 'Push-ups', owner: OWNER, per_week: 7, status: 'active' };
const check = { habit_id: HABIT, date: '2023-11-14' };

describe('habit field shapes', () => {
  it('accepts a create with every required key, and partial edits', () => {
    expect(ok(make('habit', 'create', habit))).toBe(true);
    expect(ok(make('habit', 'create', { ...habit, per_week: 1, status: 'archived', title: 'x'.repeat(120) }))).toBe(true);
    expect(ok(make('habit', 'edit', { title: 'Sit-ups' }))).toBe(true);
    expect(ok(make('habit', 'edit', { per_week: 3 }))).toBe(true);
    expect(ok(make('habit', 'edit', { status: 'archived' }))).toBe(true);
  });
  it('needs a title of 1 to 120 characters, the vault owner, 1 to 7 days a week and a known status', () => {
    for (const key of ['title', 'owner', 'per_week', 'status']) expect(ok(make('habit', 'create', { ...habit, [key]: undefined })), key).toBe(false);
    expect(ok(make('habit', 'create', { ...habit, title: '' }))).toBe(false);
    expect(ok(make('habit', 'create', { ...habit, title: 'x'.repeat(121) }))).toBe(false);
    expect(ok(make('habit', 'create', { ...habit, owner: 'bb'.repeat(32) }))).toBe(false);
    for (const n of [0, 8, 2.5, '3', -1]) expect(ok(make('habit', 'create', { ...habit, per_week: n })), String(n)).toBe(false);
    expect(ok(make('habit', 'create', { ...habit, status: 'done' }))).toBe(false);
    expect(ok(make('habit', 'edit', { per_week: null }))).toBe(false);
    expect(ok(make('habit', 'edit', { title: null }))).toBe(false);
  });
});

describe('habit.check field shapes', () => {
  it('needs the habit id and a real date', () => {
    expect(ok(make('habit.check', 'create', check))).toBe(true);
    expect(ok(make('habit.check', 'create', { date: check.date }))).toBe(false);
    expect(ok(make('habit.check', 'create', { habit_id: HABIT }))).toBe(false);
    expect(ok(make('habit.check', 'create', { ...check, habit_id: 'push-ups' }))).toBe(false);
    expect(ok(make('habit.check', 'create', { ...check, date: '2023-02-30' }))).toBe(false);
  });
  it('lets a day be filled in afterwards, and up to the day after the signed time for zones ahead of UTC, but never further ahead', () => {
    expect(ok(make('habit.check', 'create', { ...check, date: '2023-11-01' }))).toBe(true);
    expect(ok(make('habit.check', 'create', { ...check, date: '2023-11-15' }))).toBe(true);
    expect(ok(make('habit.check', 'create', { ...check, date: '2023-11-16' }))).toBe(false);
    expect(ok(make('habit.check', 'create', { ...check, date: '2024-01-01' }))).toBe(false);
  });
  it('is refused, and nothing throws, when the signed time is outside the dates there are', () => {
    for (const at of [8.64e12, 1e15, Number.MAX_SAFE_INTEGER, -1e15, -Number.MAX_SAFE_INTEGER]) expect(ok(make('habit.check', 'create', check), at), String(at)).toBe(false);
    // The last signed time whose bound is still a date: from the year 10000 on the bound reads `+010000-…`, which sorts below every ordinary date.
    expect(ok(make('habit.check', 'create', check), 8.64e12 - 86_400)).toBe(false);
  });
  it('has no edit: a check is made and taken back, never changed', () => {
    const facts: FoldInput[] = [
      { id: 'a', author: 'phone', content: { v: 1, l: '1', type: 'habit.check', item: ITEM, op: 'create', set: check } },
      { id: 'b', author: 'phone', content: { v: 1, l: '2', type: 'habit.check', item: ITEM, op: 'tombstone' } },
    ];
    const folded = foldItem(facts, authorityFor(context('child', 'own')));
    expect(folded.state?.tombstoned).toBe(true);
  });
});

const devices: Record<string, string> = { phone: 'child', mumPhone: 'mum', dadPhone: 'dad', siblingPhone: 'sibling' };
const family = { managing: 'mum', guardians: new Set(['mum', 'dad']), children: new Set(['child', 'sibling']) };
function context(vaultOwner: string, tierName: TierName): AuthorityContext {
  return { vaultOwner, tierName, family, personOfDevice: (device) => devices[device] ?? null };
}
const fact = (type: FactType, author: string, op: FactContent['op'], l: string, set: Record<string, unknown> = {}): FoldInput => ({
  id: `${author}-${op}-${l}`,
  author,
  content: { v: 1, l, type, item: ITEM, op, ...(op === 'create' || op === 'edit' ? { set } : {}) },
});
const accepted = (facts: FoldInput[], ctx: AuthorityContext) => {
  const r = foldItem(facts, authorityFor(ctx));
  return { state: r.state, refused: r.refused.map((x) => x.id) };
};

describe('habit authority', () => {
  it('a child makes and changes their own habit; a guardian can too, and a sibling cannot', () => {
    const own = accepted([fact('habit', 'phone', 'create', '1', habit), fact('habit', 'phone', 'edit', '2', { title: 'Sit-ups' })], context('child', 'own'));
    expect(own.refused).toEqual([]);
    expect(own.state?.fields.title).toBe('Sit-ups');
    expect(accepted([fact('habit', 'mumPhone', 'create', '1', habit)], context('child', 'own')).refused).toEqual([]);
    expect(accepted([fact('habit', 'siblingPhone', 'create', '1', habit)], context('child', 'own')).state).toBeNull();
  });
  it('a habit a guardian set is the guardian\'s to change or delete, not the child\'s', () => {
    const r = accepted([fact('habit', 'mumPhone', 'create', '1', habit), fact('habit', 'phone', 'edit', '2', { per_week: 1 }), fact('habit', 'phone', 'tombstone', '3')], context('child', 'own'));
    expect(r.refused).toEqual(['phone-edit-2', 'phone-tombstone-3']);
    expect(r.state?.fields.per_week).toBe(7);
    expect(accepted([fact('habit', 'mumPhone', 'create', '1', habit), fact('habit', 'dadPhone', 'tombstone', '2')], context('child', 'own')).state?.tombstoned).toBe(true);
  });
  it('an adult\'s habit sits in their private tier and is theirs alone', () => {
    expect(accepted([fact('habit', 'mumPhone', 'create', '1', habit)], context('mum', 'private')).refused).toEqual([]);
    expect(accepted([fact('habit', 'mumPhone', 'create', '1', habit)], context('mum', 'family')).state).toBeNull();
    expect(accepted([fact('habit', 'dadPhone', 'create', '1', habit)], context('mum', 'private')).state).toBeNull();
  });
});

describe('habit.check authority', () => {
  it('only the person themselves says they did it, and only they take it back', () => {
    const child = context('child', 'own');
    expect(accepted([fact('habit.check', 'phone', 'create', '1', check)], child).refused).toEqual([]);
    expect(accepted([fact('habit.check', 'mumPhone', 'create', '1', check)], child).state).toBeNull();
    const undone = accepted([fact('habit.check', 'phone', 'create', '1', check), fact('habit.check', 'mumPhone', 'tombstone', '2'), fact('habit.check', 'phone', 'tombstone', '3')], child);
    expect(undone.refused).toEqual(['mumPhone-tombstone-2']);
    expect(undone.state?.tombstoned).toBe(true);
  });
});
