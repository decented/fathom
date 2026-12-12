import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { authorityFor, type AuthorityContext, type TierName } from './authority';
import { EXACT_SHAPE_TYPES, validateFactFields } from './fields';
import { foldItem, type EffectiveOp, type FoldInput, type ItemState } from './fold';
import { readCalShare } from './cal-share';

// Private shared calendars (spec 09 B.1): the `cal.share` fact's exact shape and its own authority row.
const ITEM = 'ab'.repeat(16);
const CAL = 'cd'.repeat(16);
const OWNER = 'aa'.repeat(32);
const SK = '11'.repeat(32);
const KEY = '22'.repeat(32);
const DEVICE = 'dd'.repeat(32);
const AT = 1_700_000_000;
const share = { calendar: CAL, sk: SK, keys: { '1': KEY }, n: 1, relays: ['wss://relay.example'], state: 'on', publisher: DEVICE };
const make = (op: 'create' | 'edit', set: Record<string, unknown>): FactContent => ({ v: 1, l: '1', type: 'cal.share', item: ITEM, op, set });
const ok = (c: FactContent, child = false) => validateFactFields(c, { owner: OWNER, child }, AT);

describe('cal.share exact shape', () => {
  it('is an exact-shape type', () => expect(EXACT_SHAPE_TYPES.has('cal.share')).toBe(true));
  it('accepts a whole create and partial edits of the mutable keys', () => {
    expect(ok(make('create', share))).toBe(true);
    expect(ok(make('create', { ...share, keys: { '1': KEY, '2': '33'.repeat(32) }, n: 2, relays: ['wss://a.example', 'wss://b.example', 'wss://c.example'] }))).toBe(true);
    for (const state of ['on', 'paused', 'stopped', 'compromised']) expect(ok(make('edit', { state }))).toBe(true);
    expect(ok(make('edit', { publisher: 'ee'.repeat(32) }))).toBe(true);
    expect(ok(make('edit', { keys: { '1': KEY, '2': KEY }, n: 2 }))).toBe(true);
    expect(ok(make('edit', { relays: ['wss://relay.example'] }))).toBe(true);
  });
  it('refuses an unknown key, a missing key on create, and an edit of the calendar or the calendar key', () => {
    expect(ok(make('create', { ...share, title: 'Swimming' }))).toBe(false);
    for (const key of Object.keys(share)) expect(ok(make('create', Object.fromEntries(Object.entries(share).filter(([k]) => k !== key)))), key).toBe(false);
    expect(ok(make('edit', { calendar: CAL }))).toBe(false);
    expect(ok(make('edit', { sk: SK }))).toBe(false);
    expect(ok(make('edit', {}))).toBe(false);
    expect(ok(make('edit', { state: null }))).toBe(false);
  });
  it('checks every field', () => {
    const bad: Record<string, unknown>[] = [
      { calendar: 'nope' }, { sk: 'zz'.repeat(32) }, { sk: '00'.repeat(32) }, { sk: 'ff'.repeat(32) }, { keys: {} }, { keys: { '0': KEY } }, { keys: { '01': KEY } },
      { keys: { '1': 'short' } }, { n: 0 }, { n: 1.5 }, { n: 2 }, { relays: [] }, { relays: ['https://relay.example'] }, { relays: ['wss://a.example', 'wss://a.example'] },
      { relays: ['wss://a.example', 'wss://b.example', 'wss://c.example', 'wss://d.example'] }, { relays: ['wss://Relay.Example/'] }, { state: 'off' }, { publisher: 'nope' },
      { keys: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i + 1), KEY])) },
    ];
    for (const change of bad) expect(ok(make('create', { ...share, ...change })), JSON.stringify(change)).toBe(false);
    // n without its key, in a set that carries both.
    expect(ok(make('edit', { keys: { '1': KEY }, n: 2 }))).toBe(false);
  });
  it('reads a whole folded share, and nothing from a partial one', () => {
    expect(readCalShare(share)).toEqual(share);
    expect(readCalShare({ ...share, n: 2 })).toBeUndefined();
    expect(readCalShare({})).toBeUndefined();
  });
});

const devices: Record<string, string> = { mumPhone: 'mum', mumTablet: 'mum', dadPhone: 'dad', childPhone: 'child' };
const family = { managing: 'mum', guardians: new Set(['mum', 'dad']), children: new Set(['child']) };
const context = (vaultOwner = 'mum', tierName: TierName = 'private'): AuthorityContext => ({ vaultOwner, tierName, family, personOfDevice: (device) => devices[device] ?? null });
const fact = (author: string, op: FactContent['op'], id: string, l: string, set?: Record<string, unknown>): FoldInput => ({ id, author, content: { v: 1, l, type: 'cal.share', item: ITEM, op, ...(set ? { set } : {}) } });
const state = (): ItemState => ({ type: 'cal.share', item: ITEM, fields: share, creatorFactId: 'origin', createDevices: ['mumPhone'], tombstoned: false, done: false, doneCites: [], factIds: ['origin'], lastL: '1' });
const allowed = (author: string, op: EffectiveOp, ctx = context()) => authorityFor(ctx)(fact(author, op === 'replace' ? 'create' : op, 'x', '2', op === 'tombstone' ? undefined : share), op, op === 'create' ? null : state()).ok;

describe('cal.share authority', () => {
  it.each(['create', 'replace', 'edit', 'tombstone'] as const)('only an owner device may %s', (op) => {
    for (const author of ['mumPhone', 'mumTablet']) expect(allowed(author, op), author).toBe(true);
    for (const author of ['dadPhone', 'childPhone', 'strangerPhone']) expect(allowed(author, op), author).toBe(false);
  });
  it('lives only in the private tier, never in a child vault', () => {
    for (const op of ['create', 'replace', 'edit', 'tombstone'] as const) {
      for (const tier of ['own', 'keepers', 'family', 'audience'] as const) expect(allowed('mumPhone', op, context('mum', tier)), `${op} in ${tier}`).toBe(false);
      expect(allowed('mumPhone', op, context('child', 'own'))).toBe(false);
      expect(allowed('childPhone', op, context('child', 'private'))).toBe(false);
    }
  });
  it('a tombstone clears the key material from the folded state (B.1)', () => {
    const folded = foldItem([fact('mumPhone', 'create', 'origin', '1', share), fact('mumTablet', 'tombstone', 'gone', '2')], authorityFor(context()));
    expect(folded.state?.tombstoned).toBe(true);
    expect(folded.state?.fields).toEqual({});
    expect(JSON.stringify(folded.state)).not.toContain(SK);
    expect(JSON.stringify(folded.state)).not.toContain(KEY);
  });
});
