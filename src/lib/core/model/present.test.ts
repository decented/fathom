import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { shuffled } from '../../../../test/shuffle';
import type { VerifiedEvent } from '../events/event';
import { buildLedger } from './ledger';
import { buildModel, itemKey } from './model';

// What an item shows (spec 06 §3 "What an item shows"): the latest `create` and the later facts of the same tier. Everything else about the item stays with the full fold.

const ITEM = '20'.repeat(16), PURGE = '21'.repeat(16);
const entry = (text: string) => ({ date: '2026-01-01', mode: 'write', text });

function family() {
  const s = scenario(); s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const model = (events: readonly VerifiedEvent[] = s.events) => buildModel(buildLedger(s.input([...events])));
  const todo = (title: string) => ({ title, owner: mum, deadline: { kind: 'none' } });
  /** The same facts without those of Mum's private tier: what the other adult's device holds. */
  const others = () => s.events.filter((e) => !e.tags.some((t) => t.includes(s.fx.vaults.mum.tiers.private!)));
  return { s, mum, model, todo, others };
}

describe('what an item shows', () => {
  it('is its present tier\'s text, while the full fold still says which facts count, which wait and which are refused', () => {
    const { s, mum, model } = family();
    const first = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: entry('first') });
    const shared = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: entry('shared') });
    const late = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'private', title: 'private' } });
    const forged = s.fact('dadPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'not Dad\'s to change' } });
    const kept = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'edit', set: { title: 'for all' } });
    const m = model(), r = m.items.get(itemKey(mum, ITEM, 'entry'))!.result;
    expect(r.state).toMatchObject({ fields: { ...entry('shared'), title: 'for all' }, factIds: [shared.id, kept.id], creatorFactId: first.id });
    expect([r.held, r.refused, r.ignored]).toEqual([[], [{ id: forged.id, reason: 'not-authorised:edit' }], []]);
    expect([first, shared, late, kept, forged].map((f) => m.acceptedFactIds.has(f.id))).toEqual([true, true, true, true, false]);
    for (let n = 0; n < 8; n++) expect(model(shuffled(s.events, `shown-${n}`)).items.get(itemKey(mum, ITEM, 'entry'))!.result).toEqual(r);
  });

  it('keeps an edit that waits for its erased `create` among the held ones', () => {
    const { s, mum } = family();
    const first = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: entry('first') });
    const before = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'private' } });
    const shared = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: entry('shared') });
    s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: PURGE, op: 'create', set: { item: ITEM, ids: [first.id] } });
    const m = buildModel(buildLedger(s.input())), r = m.items.get(itemKey(mum, ITEM, 'entry'))!.result;
    expect([r.state?.factIds, r.held, [...m.deleted]]).toEqual([[shared.id], [{ id: before.id, reason: 'no-create' }], [first.id]]);
  });

  it('is done only by a tick from the latest `create` on, on the person\'s own device and on the other adult\'s alike', () => {
    const { s, mum, model, todo, others } = family();
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'create', set: todo('Dig') });
    const first = s.fact('mumPhone', 'mum', 'family', { type: 'todo', item: ITEM, op: 'create', set: todo('Dig') });
    const tick = s.fact('mumPhone', 'mum', 'family', { type: 'todo', item: ITEM, op: 'tick' });
    const second = s.fact('mumPhone', 'mum', 'family', { type: 'todo', item: ITEM, op: 'create', set: todo('Dig here') });
    const shown = (events: readonly VerifiedEvent[]) => model(events).items.get(itemKey(mum, ITEM, 'todo'))!.result.state;
    for (const events of [s.events, others()]) expect(shown(events)).toMatchObject({ done: false, doneCites: [], fields: todo('Dig here'), factIds: [first.id, tick.id, second.id] });
    s.fact('mumPhone', 'mum', 'family', { type: 'todo', item: ITEM, op: 'tick', cites: [PURGE] });
    s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'untick' });
    for (const events of [s.events, others()]) expect(shown(events)).toMatchObject({ done: true, doneCites: [PURGE] });
  });

  it('leaves a deleted item as the full fold has it, whichever tier the deletion is in', () => {
    const { s, mum, model } = family();
    const first = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: entry('first') });
    const shared = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: ITEM, op: 'create', set: entry('shared') });
    const gone = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' });
    const m = model(), state = m.items.get(itemKey(mum, ITEM, 'entry'))!.result.state;
    expect(state).toMatchObject({ tombstoned: true, factIds: [first.id, shared.id, gone.id] });
    expect(m.deleted).toEqual(new Set([first.id, shared.id]));
  });
});
