import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import type { Snapshot } from '../pipeline/rebuild';
import { losingFacts, purgeIds, shownFacts } from './dropped';
import { buildLedger } from './ledger';
import { buildModel } from './model';

// What a move's purge names (spec 05 §7): what the item shows, what an earlier move dropped and a share that lost to another, never what another device wrote for the item's earlier readers.

const ITEM = '20'.repeat(16), PURGES = ['21', '22', '23'].map((x) => x.repeat(16));
const entry = (text: string) => ({ date: '2026-01-01', mode: 'write', text });

function world() {
  const s = scenario(); s.standardFamily(); const mum = s.fx.people.mum.pubkey; let n = 0;
  const write = (tier: 'private' | 'family', op: 'create' | 'edit', text: string, device: 'mumPhone' | 'dadPhone' = 'mumPhone') => s.fact(device, 'mum', tier, { type: 'entry', item: ITEM, op, set: op === 'create' ? entry(text) : { text } }).id;
  const purge = (tier: 'private' | 'family', ids: string[], device: 'mumPhone' | 'dadPhone' = 'mumPhone') => s.fact(device, 'mum', tier, { type: 'purge', item: PURGES[n++]!, op: 'create', set: { item: ITEM, ids } }).id;
  const snap = (): Snapshot => { const input = s.input([...s.events]), ledger = buildLedger(input); return { records: input.records as Snapshot['records'], ledger, model: buildModel(ledger), highWater: '0' }; };
  return { write, purge, snap, names: () => purgeIds(snap(), mum, ITEM, 'entry'), losing: () => losingFacts(snap(), mum, ITEM, 'entry').map((f) => f.id), shown: () => shownFacts(snap(), mum, ITEM, 'entry').map((f) => f.id) };
}

describe('what a purge names', () => {
  it('the present tier\'s facts from the latest `create` on, not a fact written for the earlier readers, whichever side of it that sorts', () => {
    const w = world(), first = w.write('private', 'create', 'first'); w.write('private', 'edit', 'unseen, sorts before');
    const shared = w.write('family', 'create', 'shared'); w.write('private', 'edit', 'unseen, sorts after'); const kept = w.write('family', 'edit', 'shared on');
    w.purge('family', [first]);
    expect([w.names(), w.shown()]).toEqual([[first, shared, kept], [shared, kept]]);
  });

  it('a share that lost to another and what was written on it, which would come back once the winning one is gone', () => {
    const w = world(), first = w.write('private', 'create', 'first'), losing = w.write('family', 'create', 'losing'), on = w.write('family', 'edit', 'written on it'); w.purge('family', [first]); const winning = w.write('family', 'create', 'winning'); w.purge('family', [first]);
    expect(w.names()).toEqual([first, losing, on, winning]); expect(w.losing()).toEqual([losing, on]);
  });

  it('not a take-back that lost to another: only the person reads the tier it is in, and nothing carries its words', () => {
    const w = world(), first = w.write('private', 'create', 'first'), shared = w.write('family', 'create', 'shared'); w.purge('family', [first]);
    const losing = w.write('private', 'create', 'losing'); w.purge('private', [first, shared]); const winning = w.write('private', 'create', 'winning'); w.purge('private', [first, shared]);
    expect(w.names()).toEqual([first, shared, winning]); expect(w.names()).not.toContain(losing); expect(w.losing()).toEqual([]);
  });

  it('nothing of the family tier that another person\'s device put there', () => {
    const w = world(); w.write('private', 'create', 'first'); const forged = w.write('family', 'edit', 'forged', 'dadPhone'); w.write('family', 'create', 'shared');
    expect(w.names()).not.toContain(forged); expect(w.losing()).toEqual([]);
  });

  it('again what an earlier move dropped, whose purge stopped counting when the item moved on', () => {
    const w = world(), first = w.write('private', 'create', 'first'), edit = w.write('private', 'edit', 'private'), shared = w.write('family', 'create', 'shared'), one = w.purge('family', [first, edit]), back = w.write('private', 'create', 'back');
    // A purge that named only what it saw shown: 0.4.0's, or one made after the first facts were erased on its own device.
    w.purge('private', [shared]);
    expect(w.snap().model.status.get(one)).toEqual({ kind: 'refused', reason: 'purge-wrong-tier' });
    expect(w.names()).toEqual([shared, first, edit, back]);
  });

  it('nothing on the word of a purge its writer had no right to', () => {
    const w = world(), first = w.write('private', 'create', 'first'), shared = w.write('family', 'create', 'shared'), late = w.write('private', 'edit', 'unseen');
    w.purge('family', [first]); w.purge('family', [late, shared], 'dadPhone');
    expect(w.names()).toEqual([first, shared]);
  });
});
