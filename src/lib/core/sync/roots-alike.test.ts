import { afterEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { equalBytes } from '../bytes';
import { sealFact } from '../events/seal';
import { rootFingerprint, epochId, newRoot, tierKey } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName, storeRoot } from '../keys/keyring';
import { firstRoot } from '../model/first-root';
import { OpeningScope } from '../opening';
import { rebuild } from '../pipeline/rebuild';
import { insecureSeededRng, memoryKeyStore } from '../ports';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';
import { buildSourceEpochInventory, captureSourceEpochPlan } from './epoch-fanout-inventory';

// spec 04 §6 "Which root serves an epoch": a reader keeps one key for an epoch id. Where two roots share it, what a guardian's device sends is the key of the one that what is written there was first written
// under, whichever of them is named, current or lower; and what it works out itself for both is no conflict that would keep other keys out.
const ROOTS = ['c493', 'd3f4'].map((x) => x.padStart(64, '0')), keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
const closes: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0)) await close(); });

async function family(one: string, other: string, current: 'one' | 'other' | 'next', whose: 'mum' | 'sam') {
  const s = scenario({}, { roots: { [whose]: one } }); s.standardFamily();
  const v = s.fx.vaults[whose], tierName = whose === 'mum' ? 'family' as const : 'own' as const, tier = (v.tiers as Record<string, string>)[tierName]!, epoch = epochId(1, one), next = newRoot(insecureSeededRng('next')), mumPhone = s.fx.devices.mumPhone;
  const root = { one, other, next }[current], fps = [one, other, next].map(rootFingerprint);
  // The configuration names them all, and this device has written under the later one too, after everything else.
  s.fact('mumPhone', whose, whose === 'mum' ? 'private' : 'keepers', { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId, tiers: {}, roots: Object.fromEntries(fps.map((fp, i) => [fp, { created: '2026-01-01T00:00:00.000Z', current: fp === rootFingerprint(root), n: i + 1 }])) } } as never);
  s.batch('mumPhone');
  const last = s.events.filter((e) => e.pubkey === mumPhone.pubkey).length;
  const late = sealFact({ key: mumPhone, tierId: tier, epochId: epoch, tierKey: tierKey(other, epoch, tier), counter: last + 1, createdAt: 1_700_000_500, rng: insecureSeededRng('late'),
    content: { v: 1, l: '900', type: 'todo', item: 'ab'.repeat(16), op: 'create', set: { title: 'late', owner: v.owner, deadline: { kind: 'none' } } } as never });
  s.events.push(late);
  const store = memoryKeyStore(); for (const name of ['mum', 'sam'] as const) await storeRoot(store, s.fx.vaults[name].vaultId, s.fx.vaults[name].root); for (const x of [other, next]) await storeRoot(store, v.vaultId, x);
  const load = (configs: ReadonlyMap<string, unknown>) => loadKeyRing({ records: [s.fx.record], keyStore: store, record: s.fx.record, vaultConfigs: configs, recipientPerson: s.fx.people.mum.pubkey });
  const build = async (configs: ReadonlyMap<string, unknown>) => { const ring = await load(configs); return { ring, snap: (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, keys: async () => ring, caches: { verify: new Set(), open: new Map() } }))! }; };
  const begun = await build(new Map()); begun.ring.close(); const configs = foldedConfigs(begun.snap), { ring: actual, snap: snapshot } = await build(configs);
  const scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => scope.check()), check = (): void => scope.check(); closes.push(async () => { scope.cancel(); actual.close(); await reads.drain(); });
  const baseline = async () => freshEpochBaseline({ keyPrimitives, actual, reads, record: snapshot.ledger.record, records: snapshot.records, vaultConfigs: configs, person: s.fx.people.mum.pubkey, scope });
  const inventory = async () => { const known = await baseline(); return buildSourceEpochInventory({ plan: captureSourceEpochPlan({ snapshot, person: s.fx.people.mum.pubkey, device: mumPhone, configs, reads, check, ...(whose === 'sam' ? { child: v.owner } : {}) }), ledger: snapshot.ledger, baseline: known, reads, keyPrimitives, scope, check }); };
  return { s, snapshot, late, tier, epoch, baseline, inventory, keyOf: (x: string) => tierKey(x, epoch, tier), next: epochId(1, next) };
}
const CASES = ([[ROOTS[0]!, ROOTS[1]!], [ROOTS[1]!, ROOTS[0]!]] as const).flatMap(([one, other], i) => (['mum', 'sam'] as const).flatMap((whose) => (['one', 'other', 'next'] as const).map((current) => [whose, i === 0 ? 'lower' : 'higher', current, one, other] as const)));
describe('one key for an epoch that two roots share', () => {
  it.each(CASES)('%s\'s vault, the first root with the %s fingerprint, current: %s', async (whose, _which, current, one, other) => {
    const h = await family(one, other, current, whose);
    expect(h.snapshot.ledger.status.get(h.late.id)?.kind, 'what lies under the later one').toBe('accepted'); expect(firstRoot(h.snapshot.ledger, h.tier, h.epoch)).toBe(rootFingerprint(one));
    const known = await h.baseline(); expect(() => known.check(), 'no conflict').not.toThrow();
    expect(known.keyFor.all!(h.tier, h.epoch).keys.map((x) => [h.keyOf(one), h.keyOf(other)].findIndex((k) => equalBytes(k, x.key))).sort()).toEqual([0, 1]);
    const sent = await h.inventory(); expect(sent.keys.get(h.epoch)).toEqual(h.keyOf(one));
    if (current === 'next') { expect(sent.currentEpoch).toBe(h.next); expect(sent.keys.has(h.next)).toBe(true); }
  });
});
