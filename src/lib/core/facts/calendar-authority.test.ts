import { describe, expect, it } from 'vitest';
import { shuffled } from '../../../../test/shuffle';
import type { FactContent } from './content';
import { authorisePurge, authorityFor, tombstoneCreatorFree, type AuthorityContext, type TierName } from './authority';
import { foldItem, type EffectiveOp, type FoldInput, type ItemState } from './fold';

const ITEM = 'ab'.repeat(16);
const SERIES = 'cd'.repeat(16);
const devices: Record<string, string> = { mumPhone: 'mum', dadPhone: 'dad', childPhone: 'child', guestPhone: 'guest' };
const family = { managing: 'mum', guardians: new Set(['mum', 'dad']), children: new Set(['child']) };
const context = (vaultOwner = 'mum', tierName: TierName = 'audience'): AuthorityContext => ({ vaultOwner, tierName, family, personOfDevice: (device) => devices[device] ?? null });
const fact = (type: 'cal.event' | 'cal.override', author: string, op: FactContent['op'] = 'create', id = author + op, l = '1', set: Record<string, unknown> = {}): FoldInput => ({ id, author, content: { v: 1, l, type, item: ITEM, op, ...(op === 'create' || op === 'edit' ? { set } : {}) } });
const state = (type: 'cal.event' | 'cal.override'): ItemState => ({ type, item: ITEM, fields: {}, creatorFactId: 'origin', createDevices: ['mumPhone'], tombstoned: false, done: false, doneCites: [], factIds: ['origin'], lastL: '1' });
const allowed = (type: 'cal.event' | 'cal.override', author: string, op: EffectiveOp, ctx = context()) => authorityFor(ctx)(fact(type, author, op === 'replace' ? 'create' : op), op, op === 'create' ? null : state(type)).ok;

describe('calendar authority (06 §4, 09 §2/6)', () => {
  it('only a guardian bound to the vault owner may first-create a calendar event', () => {
    expect(allowed('cal.event', 'mumPhone', 'create')).toBe(true);
    expect(allowed('cal.event', 'dadPhone', 'create')).toBe(false);
    expect(allowed('cal.event', 'childPhone', 'create')).toBe(false);
    expect(allowed('cal.event', 'guestPhone', 'create')).toBe(false);
    expect(allowed('cal.event', 'unknownPhone', 'create')).toBe(false);
  });
  it.each(['replace', 'edit', 'tombstone'] as const)('any family guardian may %s an event, while children and other devices cannot', (op) => {
    for (const author of ['mumPhone', 'dadPhone']) expect(allowed('cal.event', author, op)).toBe(true);
    for (const author of ['childPhone', 'guestPhone', 'unknownPhone']) expect(allowed('cal.event', author, op)).toBe(false);
  });
  it.each(['create', 'replace', 'edit', 'tombstone'] as const)('any family guardian may %s an override in a guardian vault', (op) => {
    for (const author of ['mumPhone', 'dadPhone']) expect(allowed('cal.override', author, op)).toBe(true);
    for (const author of ['childPhone', 'guestPhone', 'unknownPhone']) expect(allowed('cal.override', author, op)).toBe(false);
  });
  it('calendar facts belong only in guardian audience tiers, never child or unknown-adult vaults', () => {
    for (const type of ['cal.event', 'cal.override'] as const) for (const op of ['create', 'replace', 'edit', 'tombstone'] as const) {
      for (const tier of ['own', 'keepers', 'private', 'family'] as const) expect(allowed(type, 'mumPhone', op, context('mum', tier))).toBe(false);
      for (const owner of ['child', 'guest', 'unknown']) expect(allowed(type, 'mumPhone', op, context(owner))).toBe(false);
    }
  });
  it('guardians may purge calendar history or author a stable lone tombstone; children may not', () => {
    for (const type of ['cal.event', 'cal.override'] as const) for (const author of ['mumPhone', 'dadPhone', 'childPhone']) {
      const purge: FoldInput = { id: 'purge', author, content: { v: 1, l: '2', type: 'purge', item: SERIES, op: 'create', set: { item: ITEM, ids: ['ee'.repeat(32)] } } };
      expect(authorisePurge(context(), purge, state(type)).ok).toBe(author !== 'childPhone');
      expect(tombstoneCreatorFree(context(), type, author)).toBe(author !== 'childPhone');
    }
  });
});

describe('calendar creator prepass and adversarial fold order', () => {
  it('a forged earlier nonowner create never becomes a valid genesis, even with a real owner create later', () => {
    const facts = [
      fact('cal.event', 'dadPhone', 'create', 'forged', '1', { summary: 'Forged earlier item' }),
      fact('cal.event', 'childPhone', 'tombstone', 'child-delete', '2'),
      fact('cal.event', 'mumPhone', 'create', 'origin', '10', { summary: 'Owner event' }),
      fact('cal.event', 'dadPhone', 'create', 'replacement', '11', { summary: 'Guardian replacement' }),
      fact('cal.event', 'childPhone', 'edit', 'child-edit', '12', { summary: 'Child edit' }),
    ];
    const expected = foldItem(facts, authorityFor(context()));
    expect(expected.refused).toEqual([{ id: 'forged', reason: 'not-authorised:create' }, { id: 'child-delete', reason: 'not-authorised:tombstone' }, { id: 'child-edit', reason: 'not-authorised:edit' }]);
    expect(expected.state).toMatchObject({ creatorFactId: 'origin', createDevices: ['mumPhone', 'dadPhone'], fields: { summary: 'Guardian replacement' }, tombstoned: false });
    for (let n = 0; n < 20; n++) expect(foldItem(shuffled(facts, `calendar-creators-${n}`), authorityFor(context()))).toEqual(expected);
  });
  it('owner creators after a guardian tombstone remain in the prepass without resurrecting the item', () => {
    const facts = [fact('cal.event', 'dadPhone', 'tombstone', 'deleted', '1'), fact('cal.event', 'mumPhone', 'create', 'late-origin', '2', { summary: 'Later owner create' })];
    const result = foldItem(facts, authorityFor(context()));
    expect(result.state).toMatchObject({ creatorFactId: '', createDevices: ['mumPhone'], tombstoned: true, factIds: ['deleted'] });
    expect(result.ignored).toEqual(['late-origin']);
    expect(result.refused).toEqual([]);
  });
  it('cold restore refuses another guardian replacement when its authenticated owner origin is absent', () => {
    const origin = fact('cal.event', 'mumPhone', 'create', 'origin', '1', { summary: 'Owner event' });
    const replacement = fact('cal.event', 'dadPhone', 'create', 'replacement', '2', { summary: 'Guardian replacement' });
    expect(foldItem([origin, replacement], authorityFor(context())).state?.fields.summary).toBe('Guardian replacement');
    const cold = foldItem([replacement], authorityFor(context()));
    expect(cold.state).toBeNull();
    expect(cold.refused).toEqual([{ id: 'replacement', reason: 'not-authorised:create' }]);
  });
  it('a cal.override creator can be either guardian; an event of another type cannot supply origin authority', () => {
    const override = fact('cal.override', 'dadPhone', 'create', 'override', '1', { event_id: SERIES, recurrence_id: '2026-10-18', status: 'cancelled' });
    expect(foldItem([override], authorityFor(context())).state?.createDevices).toEqual(['dadPhone']);
    const otherType = { ...fact('cal.event', 'mumPhone', 'create', 'other-type', '1'), content: { ...fact('cal.event', 'mumPhone').content, type: 'project' as const, set: {} } };
    const event = fact('cal.event', 'dadPhone', 'create', 'bad-event', '2', { summary: 'No calendar origin' });
    // The model groups by type; neither a different type's owner create nor any claim in set can grant calendar create rights.
    expect(foldItem([event], authorityFor(context())).state).toBeNull();
    expect(foldItem([otherType], authorityFor(context())).state).toBeNull(); // project is in the wrong tier
  });
});
