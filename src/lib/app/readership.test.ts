import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import type { FamilyRecord } from '../core';
import { mayCarryRecord, readership, readsTier, tierIn } from './readership';

// Spec 04 §1 readers table, 05 §4 exchange: who is handed which tier's ciphertext, from the accepted record alone.

const fx = makeFixtureFamily();
const { mum, dad, sam, ada } = fx.people;
const t = (owner: 'mum' | 'dad' | 'sam' | 'ada', name: string): string => fx.vaults[owner].tiers[name as 'own']!;
const readers = (record: FamilyRecord, tierId: string): string[] =>
  Object.entries(fx.people)
    .filter(([, p]) => readsTier(record, p.pubkey, tierId))
    .map(([n]) => n);

describe('readsTier (spec 04 §1)', () => {
  it('a child\'s own tier is read by the child and all guardians, never a sibling', () => {
    expect(readers(fx.record, t('sam', 'own'))).toEqual(['mum', 'dad', 'sam']);
    expect(readers(fx.record, t('ada', 'own'))).toEqual(['mum', 'dad', 'ada']);
  });

  it('a child\'s keepers tier is read by guardians only, not by the child', () => {
    expect(readers(fx.record, t('sam', 'keepers'))).toEqual(['mum', 'dad']);
  });

  it('an adult\'s private tier is read by the adult only, and their family tier by everyone', () => {
    expect(readers(fx.record, t('mum', 'private'))).toEqual(['mum']);
    expect(readers(fx.record, t('dad', 'private'))).toEqual(['dad']);
    expect(readers(fx.record, t('mum', 'family'))).toEqual(['mum', 'dad', 'sam', 'ada']);
  });

  it('a tier the record does not list is read by nobody (unlisted)', () => {
    const unknown = 'ee'.repeat(16);
    expect(readership(fx.record, mum.pubkey, unknown)).toBe('unlisted');
    expect(readers(fx.record, unknown)).toEqual([]);
  });

  it('a person the record does not list reads no listed tier', () => {
    const stranger = 'ab'.repeat(32);
    for (const o of ['mum', 'sam'] as const) for (const tier of Object.values(fx.vaults[o].tiers)) expect(readership(fx.record, stranger, tier)).toBe('no');
  });

  it('a tier id listed twice is ambiguous and unlisted, as the key ring drops it (spec 01 §3)', () => {
    const dup = { ...fx.record, vaults: fx.record.vaults.map((v) => (v.pubkey === dad.pubkey ? { ...v, tiers: { ...v.tiers, family: t('mum', 'family') } } : v)) };
    expect(readership(dup, ada.pubkey, t('mum', 'family'))).toBe('unlisted');
  });

  it('a tier name that does not belong to its vault kind is unlisted (own in an adult vault, private in a child vault)', () => {
    const odd = {
      ...fx.record,
      vaults: fx.record.vaults.map((v) => (v.pubkey === mum.pubkey ? { ...v, tiers: { ...v.tiers, own: 'cc'.repeat(16) } } : v.pubkey === sam.pubkey ? { ...v, tiers: { ...v.tiers, private: 'dd'.repeat(16) } } : v)),
    };
    expect(readership(odd, mum.pubkey, 'cc'.repeat(16))).toBe('unlisted');
    expect(readership(odd, sam.pubkey, 'dd'.repeat(16))).toBe('unlisted');
  });

  it('an audience tier goes to its owner and the guardians only until its member list can be read (09 §3, M3)', () => {
    const aud = { ...fx.record, vaults: fx.record.vaults.map((v) => (v.pubkey === mum.pubkey ? { ...v, tiers: { ...v.tiers, 'aud-trip': 'ff'.repeat(16) } } : v)) };
    expect(readers(aud, 'ff'.repeat(16))).toEqual(['mum', 'dad']);
  });

  it('uses the actual child session and exact epoch, never a guardian capability or a tier-wide grant', () => {
    const tier = 'fe'.repeat(16);
    const record = { ...fx.record, vaults: fx.record.vaults.map((v) => v.pubkey === mum.pubkey ? { ...v, tiers: { ...v.tiers, audience: tier } } : v) };
    const child = { person: sam.pubkey, keyAccessRevision: '1', canReadEpoch: (t: string, e: string) => t === tier && e === 'e1-aaaaaaaa' };
    expect(readership(record, sam.pubkey, tier, 'e1-aaaaaaaa', child)).toBe('reads');
    expect(readership(record, sam.pubkey, tier, 'e2-aaaaaaaa', child)).toBe('needs-key');
    expect(readership(record, sam.pubkey, tier, undefined, child)).toBe('needs-key');
    expect(readership(record, ada.pubkey, tier, 'e1-aaaaaaaa', child)).toBe('needs-key');
    expect(readership(record, sam.pubkey, tier, 'e1-aaaaaaaa', { ...child, person: mum.pubkey, canReadEpoch: () => true })).toBe('needs-key');
    const childVault = { ...record, vaults: record.vaults.map((v) => v.pubkey === mum.pubkey ? { ...v, tiers: fx.record.vaults.find((x) => x.pubkey === mum.pubkey)!.tiers } : v.pubkey === sam.pubkey ? { ...v, tiers: { ...v.tiers, audience: tier } } : v) };
    expect(readership(childVault, sam.pubkey, tier, 'e1-aaaaaaaa', child)).toBe('unlisted');
  });

  it('follows the record it is given: a guardian dropped from the record stops reading the children\'s tiers', () => {
    const without = { ...fx.record, guardians: fx.record.guardians.filter((g) => g.pubkey !== dad.pubkey) };
    expect(readsTier(fx.record, dad.pubkey, t('sam', 'own'))).toBe(true);
    expect(readership(without, dad.pubkey, t('sam', 'own'))).toBe('no');
  });

  it('a child who comes of age (dropped from children and from the vault list, spec 01 §8) leaves their old tiers unlisted', () => {
    const grown = { ...fx.record, children: fx.record.children.filter((c) => c.pubkey !== sam.pubkey), vaults: fx.record.vaults.filter((v) => v.pubkey !== sam.pubkey) };
    expect(readsTier(fx.record, mum.pubkey, t('sam', 'own'))).toBe(true);
    expect(readership(grown, mum.pubkey, t('sam', 'own'))).toBe('unlisted');
    expect(readership(grown, sam.pubkey, t('sam', 'own'))).toBe('unlisted');
    // The sibling's tiers are untouched.
    expect(readers(grown, t('ada', 'own'))).toEqual(['mum', 'dad', 'ada']);
  });
});

describe('tierIn and mayCarryRecord (spec 05 §4, 06 §4 family row)', () => {
  it('names a tier once, and not an id the record lists twice or not at all', () => {
    expect(tierIn(fx.record, t('sam', 'own'))).toEqual({ owner: sam.pubkey, name: 'own' });
    expect(tierIn(fx.record, 'ee'.repeat(16))).toBeNull();
    const twice: FamilyRecord = { ...fx.record, vaults: fx.record.vaults.map((v) => (v.pubkey === dad.pubkey ? { ...v, tiers: { ...v.tiers, extra: t('mum', 'family') } } : v)) };
    expect(tierIn(twice, t('mum', 'family'))).toBeNull();
  });

  it('only a guardian\'s family tier can carry a family fact', () => {
    expect(mayCarryRecord(fx.record, t('mum', 'family'))).toBe(true);
    expect(mayCarryRecord(fx.record, t('dad', 'family'))).toBe(true);
    expect(mayCarryRecord(fx.record, t('mum', 'private'))).toBe(false);
    expect(mayCarryRecord(fx.record, t('sam', 'own'))).toBe(false);
    expect(mayCarryRecord(fx.record, 'ee'.repeat(16))).toBe(false);
  });
});
