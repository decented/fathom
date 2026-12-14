import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { authorityFor, type AuthorityContext, type TierName } from './authority';
import { validateFactFields } from './fields';
import { foldItem, type FoldInput } from './fold';
import type { FactType } from './types';

// The day plan (spec 08 §8, 06 §4): `plan.block`, one thing in a person's plan for a day; a habit's length and usual start; and what Today hides.
const ITEM = 'ab'.repeat(16);
const REF = 'cd'.repeat(16);
const OWNER = 'aa'.repeat(32);
const AT = 1_700_000_000;
const make = (type: FactType, op: 'create' | 'edit', set: Record<string, unknown>): FactContent => ({ v: 1, l: '1', type, item: ITEM, op, set });
const ok = (c: FactContent) => validateFactFields(c, { owner: OWNER, child: false }, AT);
const block = { date: '2023-11-14', kind: 'project', ref_id: REF, order: 1000 };

describe('plan.block field shapes', () => {
  it('accepts each kind, with or without a time and a length, on any day', () => {
    for (const kind of ['habit', 'todo', 'project']) expect(ok(make('plan.block', 'create', { ...block, kind })), kind).toBe(true);
    expect(ok(make('plan.block', 'create', { date: '2030-01-01', kind: 'other', title: 'Lunch', order: -1, start: '12:30', minutes: 45, done: false }))).toBe(true);
  });
  it('names a habit, a to-do or a project by id, and anything else by title', () => {
    expect(ok(make('plan.block', 'create', { ...block, ref_id: undefined }))).toBe(false);
    expect(ok(make('plan.block', 'create', { date: block.date, kind: 'other', order: 1 }))).toBe(false);
    expect(ok(make('plan.block', 'create', { ...block, kind: 'other', title: 'Lunch' }))).toBe(false);
    expect(ok(make('plan.block', 'create', { ...block, kind: 'event' }))).toBe(false);
  });
  it('never changes what it stands for, and can lose its time and length', () => {
    expect(ok(make('plan.block', 'edit', { start: null, minutes: null }))).toBe(true);
    expect(ok(make('plan.block', 'edit', { done: true }))).toBe(true);
    expect(ok(make('plan.block', 'edit', { kind: 'todo' }))).toBe(false);
    expect(ok(make('plan.block', 'edit', { ref_id: REF }))).toBe(false);
    expect(ok(make('plan.block', 'edit', { title: null }))).toBe(false);
  });
  it('refuses a time that is not a time, and a length outside a day', () => {
    for (const start of ['24:00', '9:00', '09:60', 900]) expect(ok(make('plan.block', 'create', { ...block, start })), String(start)).toBe(false);
    for (const minutes of [0, 1441, 1.5, '15']) expect(ok(make('plan.block', 'create', { ...block, minutes })), String(minutes)).toBe(false);
  });
});

const devices: Record<string, string> = { phone: 'child', mumPhone: 'mum', dadPhone: 'dad' };
const family = { managing: 'mum', guardians: new Set(['mum', 'dad']), children: new Set(['child']) };
const context = (vaultOwner: string, tierName: TierName): AuthorityContext => ({ vaultOwner, tierName, family, personOfDevice: (d) => devices[d] ?? null });
const fact = (author: string, op: FactContent['op'], l: string, set: Record<string, unknown> = {}): FoldInput => ({
  id: `${author}-${op}-${l}`,
  author,
  content: { v: 1, l, type: 'plan.block', item: ITEM, op, ...(op === 'tombstone' ? {} : { set }) },
});
const refused = (facts: FoldInput[], ctx: AuthorityContext) => foldItem(facts, authorityFor(ctx)).refused.map((x) => x.id);

describe('plan.block authority: only the person themselves plans their day', () => {
  it('a child plans their own day, and a guardian does not change it', () => {
    const facts = [fact('phone', 'create', '1', block), fact('mumPhone', 'edit', '2', { done: true }), fact('mumPhone', 'tombstone', '3'), fact('phone', 'edit', '4', { start: '09:00' })];
    expect(refused(facts, context('child', 'own'))).toEqual(['mumPhone-edit-2', 'mumPhone-tombstone-3']);
    expect(refused([fact('mumPhone', 'create', '1', block)], context('child', 'own'))).toEqual(['mumPhone-create-1']);
  });
  it('an adult\'s plan sits in their private tier and is theirs alone', () => {
    expect(refused([fact('mumPhone', 'create', '1', block), fact('mumPhone', 'tombstone', '2')], context('mum', 'private'))).toEqual([]);
    expect(refused([fact('mumPhone', 'create', '1', block)], context('mum', 'family'))).toEqual(['mumPhone-create-1']);
    expect(refused([fact('dadPhone', 'create', '1', block)], context('mum', 'private'))).toEqual(['dadPhone-create-1']);
  });
});

describe('a habit\'s length and usual start, and what Today hides', () => {
  const habit = { title: 'Push-ups', owner: OWNER, per_week: 7, status: 'active' };
  it('takes either, both or neither, and clears them', () => {
    expect(ok(make('habit', 'create', { ...habit, minutes: 1, start: '07:30' }))).toBe(true);
    expect(ok(make('habit', 'edit', { minutes: null, start: null }))).toBe(true);
    expect(ok(make('habit', 'create', { ...habit, minutes: 0 }))).toBe(false);
    expect(ok(make('habit', 'create', { ...habit, start: 'morning' }))).toBe(false);
  });
  it('takes a short list of names, known or not, each once', () => {
    expect(ok(make('settings', 'edit', { today_hidden: ['projects', 'something-newer'] }))).toBe(true);
    expect(ok(make('settings', 'edit', { today_hidden: [] }))).toBe(true);
    expect(ok(make('settings', 'edit', { today_hidden: ['projects', 'projects'] }))).toBe(false);
    expect(ok(make('settings', 'edit', { today_hidden: 'projects' }))).toBe(false);
  });
});
