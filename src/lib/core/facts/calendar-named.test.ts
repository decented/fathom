import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { authorityFor, tombstoneCreatorFree, type AuthorityContext, type TierName } from './authority';
import { validateFactFields } from './fields';
import { foldItem, type EffectiveOp, type FoldInput, type ItemState } from './fold';

// Named calendars (spec 09 §14): the `cal.calendar` fact's field shapes, its own authority row, and the optional `calendar` field of `cal.event`.
const ITEM = 'ab'.repeat(16);
const AUDIENCE = 'ef'.repeat(16);
const OWNER = 'aa'.repeat(32);
const vault = { owner: OWNER, child: false };
const AT = 1_700_000_000;
const make = (type: 'cal.calendar' | 'cal.event', op: 'create' | 'edit', set: Record<string, unknown>): FactContent => ({ v: 1, l: '1', type, item: ITEM, op, set });
const calendar = { name: 'Swimming', audience: AUDIENCE };
const event = { summary: 'A visit', start: { date: '2026-10-18' }, audience: AUDIENCE, status: 'confirmed' };
const ok = (c: FactContent, child = false) => validateFactFields(c, { owner: OWNER, child }, AT);

describe('cal.calendar field shapes', () => {
  it('accepts a minimal create, a full create and partial edits', () => {
    expect(ok(make('cal.calendar', 'create', calendar))).toBe(true);
    expect(ok(make('cal.calendar', 'create', { ...calendar, name: 'x'.repeat(60), shared: true }))).toBe(true);
    expect(ok(make('cal.calendar', 'edit', { name: 'Renamed' }))).toBe(true);
    expect(ok(make('cal.calendar', 'edit', { audience: 'cd'.repeat(16) }))).toBe(true);
  });
  it('needs a name of 1 to 60 characters and an audience id on create', () => {
    expect(ok(make('cal.calendar', 'create', { audience: AUDIENCE }))).toBe(false);
    expect(ok(make('cal.calendar', 'create', { name: 'Swimming' }))).toBe(false);
    expect(ok(make('cal.calendar', 'create', { ...calendar, name: '' }))).toBe(false);
    expect(ok(make('cal.calendar', 'create', { ...calendar, name: 'x'.repeat(61) }))).toBe(false);
    expect(ok(make('cal.calendar', 'create', { ...calendar, audience: 'nope' }))).toBe(false);
    expect(ok(make('cal.calendar', 'edit', { name: null }))).toBe(false);
    expect(ok(make('cal.calendar', 'edit', { audience: null }))).toBe(false);
  });
  it('allows `shared` to be true or absent, and cleared by an edit; never false or another type', () => {
    expect(ok(make('cal.calendar', 'edit', { shared: null }))).toBe(true);
    expect(ok(make('cal.calendar', 'create', { ...calendar, shared: null }))).toBe(false);
    expect(ok(make('cal.calendar', 'create', { ...calendar, shared: false }))).toBe(false);
    expect(ok(make('cal.calendar', 'create', { ...calendar, shared: 'true' }))).toBe(false);
  });
  it('ignores unknown keys, like other feature facts (06 §3)', () => {
    expect(ok(make('cal.calendar', 'create', { ...calendar, colour: 'red' }))).toBe(true);
  });
});

describe('cal.event calendar field', () => {
  it('is optional, an item id, and cleared by an edit with null', () => {
    expect(ok(make('cal.event', 'create', event))).toBe(true);
    expect(ok(make('cal.event', 'create', { ...event, calendar: ITEM }))).toBe(true);
    expect(ok(make('cal.event', 'edit', { calendar: ITEM }))).toBe(true);
    expect(ok(make('cal.event', 'edit', { calendar: null }))).toBe(true);
    expect(ok(make('cal.event', 'create', { ...event, calendar: null }))).toBe(false);
    expect(ok(make('cal.event', 'create', { ...event, calendar: 'Swimming' }))).toBe(false);
    expect(ok(make('cal.event', 'edit', { calendar: 7 }))).toBe(false);
  });
});

const devices: Record<string, string> = { mumPhone: 'mum', dadPhone: 'dad', childPhone: 'child', guestPhone: 'guest' };
const family = { managing: 'mum', guardians: new Set(['mum', 'dad']), children: new Set(['child']) };
const context = (vaultOwner = 'mum', tierName: TierName = 'audience'): AuthorityContext => ({ vaultOwner, tierName, family, personOfDevice: (device) => devices[device] ?? null });
const fact = (author: string, op: FactContent['op'] = 'create', id = author + op, l = '1', set: Record<string, unknown> = {}): FoldInput => ({ id, author, content: { v: 1, l, type: 'cal.calendar', item: ITEM, op, ...(op === 'create' || op === 'edit' ? { set } : {}) } });
const state = (fields: Record<string, unknown> = {}): ItemState => ({ type: 'cal.calendar', item: ITEM, fields, creatorFactId: 'origin', createDevices: ['mumPhone'], tombstoned: false, done: false, doneCites: [], factIds: ['origin'], lastL: '1' });
const allowed = (author: string, op: EffectiveOp, ctx = context(), fields: Record<string, unknown> = {}, set: Record<string, unknown> = {}) =>
  authorityFor(ctx)(fact(author, op === 'replace' ? 'create' : op, undefined, '1', set), op, op === 'create' ? null : state(fields)).ok;

describe('cal.calendar authority', () => {
  it('only a guardian-bound device of the vault owner creates a calendar', () => {
    expect(allowed('mumPhone', 'create')).toBe(true);
    for (const author of ['dadPhone', 'childPhone', 'guestPhone', 'unknownPhone']) expect(allowed(author, 'create')).toBe(false);
  });
  it.each(['replace', 'edit', 'tombstone'] as const)('any family guardian may %s a calendar; a child device or a stranger may not', (op) => {
    for (const author of ['mumPhone', 'dadPhone']) expect(allowed(author, op)).toBe(true);
    for (const author of ['childPhone', 'guestPhone', 'unknownPhone']) expect(allowed(author, op)).toBe(false);
  });
  it('drops a calendar in a child vault, whoever writes it, and in any tier but the audience tier', () => {
    for (const op of ['create', 'replace', 'edit', 'tombstone'] as const) {
      for (const author of ['mumPhone', 'dadPhone', 'childPhone']) expect(allowed(author, op, context('child')), `${author} ${op} in a child's vault`).toBe(false);
      for (const tier of ['own', 'keepers', 'private', 'family'] as const) expect(allowed('mumPhone', op, context('mum', tier)), `${op} in ${tier}`).toBe(false);
      for (const owner of ['guest', 'unknown']) expect(allowed('mumPhone', op, context(owner)), `${op} in ${owner}'s vault`).toBe(false);
    }
  });
  it('refuses a tombstone while `shared` is set, and allows it once the flag is cleared', () => {
    expect(allowed('mumPhone', 'tombstone', context(), { name: 'Swimming', audience: AUDIENCE, shared: true })).toBe(false);
    expect(allowed('dadPhone', 'tombstone', context(), { shared: true })).toBe(false);
    expect(authorityFor(context())(fact('mumPhone', 'tombstone'), 'tombstone', state({ shared: true })).ok).toBe(false);
    expect(allowed('mumPhone', 'tombstone', context(), { name: 'Swimming', audience: AUDIENCE })).toBe(true);
    // The fold reads the refusal: the calendar stays alive.
    const facts = [fact('mumPhone', 'create', 'origin', '1', { ...calendar, shared: true }), fact('mumPhone', 'tombstone', 'gone', '2')];
    const kept = foldItem(facts, authorityFor(context()));
    expect(kept.refused).toEqual([{ id: 'gone', reason: 'not-authorised:tombstone' }]);
    expect(kept.state?.tombstoned).toBe(false);
    const cleared = foldItem([...facts.slice(0, 1), fact('mumPhone', 'edit', 'unshare', '2', { shared: null }), fact('mumPhone', 'tombstone', 'gone', '3')], authorityFor(context()));
    expect(cleared.refused).toEqual([]);
    expect(cleared.state?.tombstoned).toBe(true);
  });
  it('lets only a device of the vault owner set or clear `shared`', () => {
    expect(allowed('mumPhone', 'edit', context(), {}, { shared: true })).toBe(true);
    expect(allowed('mumPhone', 'edit', context(), { shared: true }, { shared: null })).toBe(true);
    expect(allowed('dadPhone', 'edit', context(), {}, { shared: true })).toBe(false);
    expect(allowed('dadPhone', 'edit', context(), { shared: true }, { shared: null })).toBe(false);
    expect(allowed('dadPhone', 'replace', context(), {}, { name: 'x', audience: AUDIENCE, shared: true })).toBe(false);
    expect(allowed('dadPhone', 'edit', context(), {}, { name: 'Renamed' })).toBe(true);
  });
  it('a tombstone by a guardian holds whatever the creators were, so no later create overturns it', () => {
    for (const author of ['mumPhone', 'dadPhone']) expect(tombstoneCreatorFree(context(), 'cal.calendar', author)).toBe(true);
    expect(tombstoneCreatorFree(context(), 'cal.calendar', 'childPhone')).toBe(false);
    expect(tombstoneCreatorFree(context('child'), 'cal.calendar', 'mumPhone')).toBe(false);
  });
});
