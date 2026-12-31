import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { editBlockRequest } from './day-plan-requests';

// Changing a block of the day (spec 08 §8) writes only what the person changed since the form opened (07 §6).
describe('editing a block against the values its form opened with', () => {
  it('a field left as it opened is not put back over a change made elsewhere', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'plan.block', item: itemId(1), op: 'create', set: { date: '2023-11-14', kind: 'other', order: 1000, title: 'Lunch', start: '12:00' } });
    const base = { title: 'Lunch', start: '12:00', minutes: 30 };
    s.fact('mumPhone', 'mum', 'private', { type: 'plan.block', item: itemId(1), op: 'edit', set: { title: 'Late lunch', start: '13:00', minutes: 45 } });
    const snap = snapshotOf(s);
    expect(editBlockRequest(snap, mum, itemId(1), base, base)).toBeNull();
    expect(editBlockRequest(snap, mum, itemId(1), { ...base, minutes: 20 }, base)?.content.set).toEqual({ minutes: 20 });
    expect(editBlockRequest(snap, mum, itemId(1), { ...base, start: null, title: 'Picnic' }, base)?.content.set).toEqual({ start: null, title: 'Picnic' });
  });
});
