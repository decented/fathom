import { describe, expect, it } from 'vitest';
import { openFact } from '../../src/lib/core/events/seal';
import { resolveFamilyRecord } from '../../src/lib/core/family/record';
import { makeFixtureFamily } from './family';

describe('fixture family', () => {
  const fx = makeFixtureFamily();

  it('is deterministic', () => {
    expect(makeFixtureFamily().record.eventId).toBe(fx.record.eventId);
  });

  it('has a valid record chain with links from both children to both guardians', () => {
    expect(fx.records.map((r) => r.version)).toEqual([1, 2]);
    expect(resolveFamilyRecord(fx.records, fx.people.mum.pubkey, fx.familyId, []).map((r) => r.version)).toEqual([1, 2]);
    expect(fx.records[0]!.devices).toEqual({});
    expect(fx.record).toBe(fx.records[1]);
    expect(fx.record.managing).toBe(fx.people.mum.pubkey);
    for (const child of fx.record.children) expect(child.links).toHaveLength(2);
    expect(fx.record.devices[fx.people.sam.pubkey]).toEqual([fx.devices.samPhone.pubkey, fx.devices.tabletSam.pubkey]);
  });

  it('seals facts that open with its key lookup and tier index', () => {
    const ev = fx.seal('samPhone', 'sam', 'own', { l: '1', type: 'entry', item: '01'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'hi' } }, 1);
    const r = openFact(ev, fx.keyFor);
    expect(r.ok).toBe(true);
    if (r.ok) expect(fx.tierIndex(r.fact.tierId)).toEqual({ vaultOwner: fx.people.sam.pubkey, tierName: 'own' });
  });

  it('seals the same fact to identical events, signature included, in two fresh fixtures', () => {
    const fact = { l: '1', type: 'entry', item: '01'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'hi' } } as const;
    const a = makeFixtureFamily().seal('samPhone', 'sam', 'own', fact, 1);
    const b = makeFixtureFamily().seal('samPhone', 'sam', 'own', fact, 1);
    expect(a).toEqual(b);
  });

  it('gives null for an unknown tier and for a wrong epoch', () => {
    expect(fx.tierIndex('ff'.repeat(16))).toBeNull();
    const tierId = fx.vaults.sam.tiers.own!;
    expect(fx.keyFor(tierId, 'e1-00000000')).toBeNull();
    expect(fx.keyFor(tierId, 'e2-00000000')).toBeNull();
  });
});
