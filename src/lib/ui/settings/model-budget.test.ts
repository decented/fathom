import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import type { ProfileSession } from '../../app/runtime';
import type { SaveRequest } from '../../core';
import { accountUsage, budgetAvailable, estimateTokens } from './model-budget';

// Spec 12 §2: a soft daily budget per person. 50,000 tokens a day for a child unless a guardian changes it, unlimited for adults, counted from the
// response's usage or estimated as characters / 4. At the limit AI rests until local midnight and the question tree carries on.
function family(policy: Record<string, unknown> | null = { ai_enabled: true }) {
  const s = scenario();
  s.standardFamily();
  if (policy) s.fact('mumPhone', 'sam', 'own', { type: 'child.policy', op: 'create', item: itemId(45), set: policy });
  return s;
}
const use = (s: ReturnType<typeof family>, tokens: number, day = '2026-12-01') =>
  s.fact('samPhone', 'sam', 'own', {
    type: 'settings',
    op: 'create',
    item: itemId(46),
    set: { style: 'captain', ['ai_usage_' + s.fx.devices.samPhone.pubkey]: { day, tokens } },
  });
const day = '2026-12-01';

describe('daily budget', () => {
  it('lets a child who has never used AI start: no usage record means nothing used', () => {
    const s = family();
    expect(budgetAvailable(snapshotOf(s), s.fx.people.sam.pubkey, day)).toBe(true);
    // The default is 50,000 tokens, with no budget written.
    use(s, 49_999);
    expect(budgetAvailable(snapshotOf(s), s.fx.people.sam.pubkey, day)).toBe(true);
  });
  it('rests at the guardian-set limit and starts again the next local day', () => {
    const s = family({ ai_enabled: true, budget_tokens: 8 });
    const sam = s.fx.people.sam.pubkey;
    use(s, 7);
    expect(budgetAvailable(snapshotOf(s), sam, day)).toBe(true);
    const full = family({ ai_enabled: true, budget_tokens: 8 });
    use(full, 8);
    expect(budgetAvailable(snapshotOf(full), sam, day)).toBe(false);
    expect(budgetAvailable(snapshotOf(full), sam, '2026-12-02')).toBe(true);
  });
  it('rests at the default of 50,000 tokens', () => {
    const s = family();
    use(s, 50_000);
    expect(budgetAvailable(snapshotOf(s), s.fx.people.sam.pubkey, day)).toBe(false);
  });
  it('is off for a child with AI off, a zero budget, or no policy at all', () => {
    const sam = (s: ReturnType<typeof family>) => s.fx.people.sam.pubkey;
    const off = family({ ai_enabled: false });
    expect(budgetAvailable(snapshotOf(off), sam(off), day)).toBe(false);
    const zero = family({ ai_enabled: true, budget_tokens: 0 });
    expect(budgetAvailable(snapshotOf(zero), sam(zero), day)).toBe(false);
    const none = family(null);
    expect(budgetAvailable(snapshotOf(none), sam(none), day)).toBe(false);
  });
  it('is unlimited for adults, whatever the amounts recorded against them', () => {
    const s = family();
    const { mum, dad } = s.fx.people;
    s.fact('mumPhone', 'mum', 'private', {
      type: 'settings',
      op: 'create',
      item: itemId(47),
      set: { style: 'journal', ['ai_usage_' + s.fx.devices.mumPhone.pubkey]: { day, tokens: 9_000_000 } },
    });
    for (const adult of [mum, dad]) expect(budgetAvailable(snapshotOf(s), adult.pubkey, day)).toBe(true);
    expect(budgetAvailable(snapshotOf(scenario()), 'f'.repeat(64), day)).toBe(true);
  });
  it('estimates characters divided by four, rounded up and at least 1, when the provider reports no usage', () => {
    expect(estimateTokens(undefined, 1001)).toBe(251);
    expect(estimateTokens(undefined, 4000)).toBe(1000);
    expect(estimateTokens(undefined, 0)).toBe(1);
    expect(estimateTokens(12, 4000)).toBe(12);
    expect(estimateTokens(0, 4000)).toBe(0);
  });
  it('is enforced at dispatch: the gate closes once the reply has been counted', async () => {
    const s = family({ ai_enabled: true, budget_tokens: 10 });
    const sam = s.fx.people.sam.pubkey;
    // The same check the dispatch callback makes before the request leaves the device, then again for the next one.
    const dispatch = () => budgetAvailable(snapshotOf(s), sam, day);
    const session = {
      profile: { person: sam, device: s.fx.devices.samPhone.pubkey },
      closed: false,
      snapshot: () => snapshotOf(s),
      fathom: () => ({
        saveMany: async (requests: SaveRequest[]) => {
          for (const r of requests) s.fact('samPhone', 'sam', r.tierName as 'own', r.content);
          return { ok: true };
        },
      }),
    } as unknown as ProfileSession;
    expect(dispatch()).toBe(true);
    await accountUsage(session, estimateTokens(undefined, 24), day);
    expect(dispatch()).toBe(true);
    await accountUsage(session, 4, day);
    expect(dispatch()).toBe(false);
  });
});
