import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { insecureSeededRng } from '../ports';
import { newDeviceKey } from '../events/fact-event';
import { MAX_CONTENT_CHARS } from '../facts/content';
import type { FactType } from '../facts/types';
import type { Snapshot } from '../pipeline/rebuild';
import { keptRequests } from './kept';
import { buildLedger } from './ledger';
import { buildModel } from './model';

// What a take-back keeps in private of the shares it ends (spec 05 §7): what only a losing one held, named by its mark.

const ITEM = '20'.repeat(16), PURGES = ['21', '22', '23'].map((x) => x.repeat(16));
type By = 'mumPhone' | 'mumLaptop';
function world(type: 'entry' | 'todo' = 'entry') {
  const laptop = newDeviceKey(insecureSeededRng('kept laptop')), s = scenario({ mumLaptop: { key: laptop, owner: 'mum' } }); s.standardFamily(); s.bindChild('mumPhone', laptop); const mum = s.fx.people.mum.pubkey; let n = 0;
  const base = type === 'entry' ? { date: '2026-01-01', mode: 'write' } : { title: 'Dig', owner: mum, deadline: { kind: 'none' } };
  const write = (tier: 'private' | 'family', op: 'create' | 'edit' | 'tick' | 'untick', set?: Record<string, unknown>, by: By = 'mumPhone') => s.fact(by === 'mumLaptop' ? laptop : by, 'mum', tier, { type: type as FactType, item: ITEM, op, ...(set || op === 'create' ? { set: op === 'create' ? { ...base, ...set } : set! } : {}) }).id;
  const purge = (tier: 'private' | 'family', ids: string[]) => s.fact('mumPhone', 'mum', tier, { type: 'purge', item: PURGES[n++]!, op: 'create', set: { item: ITEM, ids } }).id;
  const snap = (): Snapshot => { const input = s.input([...s.events]), ledger = buildLedger(input); return { records: input.records as Snapshot['records'], ledger, model: buildModel(ledger), highWater: '0' }; };
  return { mum, write, purge, snap, kept: () => keptRequests(snap(), mum, ITEM, type).map((r) => { expect([r.vaultOwner, r.tierName, r.content.item]).toEqual([mum, 'private', ITEM]); return [r.content.op, r.content.set, ...(r.content.cites ? [r.content.cites] : [])]; }) };
}

describe('of an entry', () => {
  it('one edit for each losing share, with what neither the entry shows nor one of its versions said, and nothing for a share in step', () => {
    const w = world(), first = w.write('private', 'create', { text: 'first' });
    const one = w.write('family', 'create', { text: 'one', title: 'One', project_ids: ['a1'.repeat(16)] }, 'mumLaptop'), two = w.write('family', 'create', { text: 'two', title: 'Day' }, 'mumLaptop'); w.write('family', 'edit', { date: '2026-02-02' }, 'mumLaptop');
    w.write('family', 'create', { text: 'shown', title: 'Day' }); w.purge('family', [first]);
    expect(w.kept()).toEqual([['edit', { text: 'one', title: 'One', project_ids: ['a1'.repeat(16)], on: one }], ['edit', { text: 'two', date: '2026-02-02', on: two }]]);
    const s = world(); s.write('private', 'create', { text: 'first' }); s.write('family', 'create', { text: 'shown' }); s.write('family', 'edit', { text: 'on' }); expect(s.kept()).toEqual([]);
  });

  it('nothing for equal words, also once the entry has been edited on, or for a field that was cleared', () => {
    const w = world(); w.write('private', 'create', { text: 'same' }); w.write('family', 'create', { text: 'same' }, 'mumLaptop'); w.write('family', 'edit', { title: null }, 'mumLaptop'); w.write('family', 'create', { text: 'same' }); w.write('family', 'edit', { text: 'later' });
    expect(w.kept()).toEqual([]);
  });

  it('every value a field had, also one its own device wrote over: another device\'s may have stood in between', () => {
    const w = world(); w.write('private', 'create', { text: 'first' }); const losing = w.write('family', 'create', { text: 'one' }, 'mumLaptop'); w.write('family', 'edit', { title: 'Cleared' }, 'mumLaptop'); w.write('family', 'edit', { title: null }, 'mumLaptop');
    w.write('family', 'edit', { text: 'two' }, 'mumLaptop'); w.write('family', 'edit', { text: 'one' }, 'mumLaptop'); w.write('family', 'edit', { text: 'three' }, 'mumLaptop'); w.write('family', 'create', { text: 'shown' });
    expect(w.kept()).toEqual([['edit', { text: 'one', title: 'Cleared', on: losing }], ['edit', { text: 'two', on: losing }], ['edit', { text: 'three', on: losing }]]);
  });

  it('both texts when two devices wrote on the losing share, since one may not have seen the other\'s', () => {
    const w = world(); w.write('private', 'create', { text: 'first' }); const losing = w.write('family', 'create', { text: 'laptop' }, 'mumLaptop'); w.write('family', 'edit', { text: 'phone' }); w.write('family', 'create', { text: 'shown' });
    expect(w.kept()).toEqual([['edit', { text: 'laptop', on: losing }], ['edit', { text: 'phone', on: losing }]]);
  });

  it('the words though a private edit from before the losing share has them too: that share\'s own purge may be on its way. Not when a later one has them', () => {
    const w = world(); w.write('private', 'create', { text: 'first' }); w.write('private', 'edit', { text: 'laptop' }, 'mumLaptop'); const losing = w.write('family', 'create', { text: 'laptop' }, 'mumLaptop'); w.write('family', 'create', { text: 'shown' });
    expect(w.kept()).toEqual([['edit', { text: 'laptop', on: losing }]]);
    w.write('private', 'edit', { text: 'laptop' }, 'mumLaptop'); expect(w.kept()).toEqual([]);
  });

  it('what was written for the family on a share that was taken back meanwhile, with the mark of the share that ends now', () => {
    const w = world(), first = w.write('private', 'create', { text: 'first' }), shared = w.write('family', 'create', { text: 'shared' }); w.purge('family', [first]);
    w.write('private', 'create', { text: 'back' }); w.purge('private', [first, shared]); w.write('family', 'edit', { text: 'for the family' }, 'mumLaptop');
    expect(w.kept()).toEqual([]);
    const again = w.write('family', 'create', { text: 'again' }); expect(w.kept()).toEqual([['edit', { text: 'for the family', on: again }]]);
  });

  it('in two edits what would not fit in one', () => {
    const w = world(), long = 'x'.repeat(100_000), turns = Array.from({ length: 12 }, () => ({ from: 'person', text: 'y'.repeat(9000) }));
    // Each fits by itself, as it did when it was written; both in one fact would be over the cap.
    expect(((long.length + 12 * 9000) * 4) / 3).toBeGreaterThan(MAX_CONTENT_CHARS);
    w.write('private', 'create'); const losing = w.write('family', 'create', { text: long }, 'mumLaptop'); w.write('family', 'edit', { turns }, 'mumLaptop'); w.write('family', 'create');
    expect(w.kept()).toEqual([['edit', { text: long, on: losing }], ['edit', { turns, on: losing }]]);
  });
});

it('of a to-do: a tick only the losing share had, as a tick with its time', () => {
  const w = world('todo'); w.write('private', 'create'); const losing = w.write('family', 'create', {}, 'mumLaptop'); const ticked = w.write('family', 'tick', undefined, 'mumLaptop'); w.write('family', 'create');
  expect(w.kept()).toEqual([['tick', { on: losing }]]); expect(keptRequests(w.snap(), w.mum, ITEM, 'todo')[0]!.content.at).toBe(w.snap().ledger.facts.get(ticked)!.createdAt); w.write('family', 'tick'); expect(w.kept()).toEqual([]);
});
