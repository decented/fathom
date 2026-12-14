import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { hiddenParts, todayPartRequest } from './parts';

// Which parts of Today a person hides (spec 15 §2), kept in their `settings` fact.
function build() {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.people.mum.pubkey;
  const settings = (set: Record<string, unknown>) => s.fact('mumPhone', 'mum', 'private', { type: 'settings', item: itemId(1), op: 'create', set });
  return { s, mum, settings };
}

describe('the parts of Today', () => {
  it('hides nothing until asked, and starts a person with no settings on the style in use', () => {
    const { s, mum } = build();
    const snap = snapshotOf(s);
    expect(hiddenParts(snap, mum).size).toBe(0);
    expect(todayPartRequest(snap, mum, 'projects', true, 'captain', () => itemId(9))).toBeNull();
    expect(todayPartRequest(snap, mum, 'projects', false, 'worklog', () => itemId(9))).toEqual({
      vaultOwner: mum, tierName: 'private', content: { type: 'settings', item: itemId(9), op: 'create', set: { style: 'worklog', today_hidden: ['projects'] } },
    });
  });
  it('changes one part and keeps the rest, names it does not know among them', () => {
    const { s, mum, settings } = build();
    settings({ style: 'captain', today_hidden: ['projects', 'something-newer'] });
    const snap = snapshotOf(s);
    expect(hiddenParts(snap, mum).has('projects')).toBe(true);
    expect(todayPartRequest(snap, mum, 'habits', false, 'captain', () => itemId(9))?.content).toEqual({ type: 'settings', item: itemId(1), op: 'edit', set: { today_hidden: ['projects', 'something-newer', 'habits'] } });
    expect(todayPartRequest(snap, mum, 'projects', true, 'captain', () => itemId(9))?.content.set).toEqual({ today_hidden: ['something-newer'] });
  });
  it('a child\'s own settings sit in their own tier', () => {
    const { s } = build();
    expect(todayPartRequest(snapshotOf(s), s.fx.people.sam.pubkey, 'plan', false, 'captain', () => itemId(9))?.tierName).toBe('own');
  });
});
