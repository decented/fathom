import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex, toHex, utf8 } from '../bytes';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName, storeEpochKey, storeRoot } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { memoryKeyStore } from '../ports';
import { compareEpochCandidates, mergedEpochCapsule } from './device-epoch-capsule';
import type { OpenedDeviceEpochEnvelope } from './device-epoch-envelope';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';

const keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
const f = makeFixtureFamily(), v = f.vaults.mum, tier = v.tiers.family!, ep = (n: number) => epochId(n, v.root);
const context = { familyId: f.familyId, recipientPerson: f.people.dad.pubkey, vaultOwner: v.owner, vaultId: v.vaultId, tierId: tier, tierClass: 'family' as const };
const receipt = { record: f.record.eventId, recipientBinding: '11'.repeat(32), senderBinding: '22'.repeat(32), sender: f.devices.mumPhone.pubkey, outer: '33'.repeat(32) };
const capsule = (numbers: number[]) => ({ v: 1, ...context, epochs: Object.fromEntries(numbers.map(n => { const key = tierKey(v.root, ep(n), tier); try { return [ep(n), toHex(key)]; } finally { key.fill(0); } })), receipt });
// These tests exercise already-decoded private byte comparison, never source proof or installation.
const candidates = (numbers: number[]): OpenedDeviceEpochEnvelope => ({ outer: f.recordEvent, inner: f.recordEvent, wire: '', sender: receipt.sender, recipientBinding: receipt.recipientBinding,
  vaultId: v.vaultId, tierId: tier, keys: new Map(numbers.map(n => [ep(n), tierKey(v.root, ep(n), tier)])) });
async function setup(store = memoryKeyStore(), old = memoryKeyStore()) {
  const actual = await loadKeyRing({ records: [f.record], keyStore: old, record: f.record, vaultConfigs: new Map() });
  const scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => {});
  const baseline = await freshEpochBaseline({ keyPrimitives, reads, actual, record: f.record, records: f.records, vaultConfigs: new Map(), person: f.people.dad.pubkey, scope });
  const compare = (envelope: OpenedDeviceEpochEnvelope) => compareEpochCandidates({ keyPrimitives, envelope, context, baseline, reads, scope });
  return { store, scope, baseline, reads, compare, close: async () => { scope.cancel(); actual.close(); await reads.drain(); } };
}
const clear = (envelope: OpenedDeviceEpochEnvelope) => { for (const key of envelope.keys.values()) key.fill(0); };

describe('candidate conflicts, durable tuple replay and complete capsule encoding', () => {
  it.each(['capsule', 'indexed', 'root', 'first-epoch'] as const)('classifies already durably discoverable %s tuples as replay', async source => {
    const store = memoryKeyStore(), number = source === 'first-epoch' ? 1 : 2, key = tierKey(v.root, ep(number), tier);
    if (source === 'capsule') await store.put(`epoch-set:${tier}`, utf8(JSON.stringify(capsule([number]))));
    if (source === 'indexed') await storeEpochKey(store, tier, ep(number), key);
    if (source === 'root') await store.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    if (source === 'first-epoch') await store.put(epochKeyName(tier, ep(1)), key);
    key.fill(0); const before = await store.get(`epoch-set:${tier}`), h = await setup(store), envelope = candidates([number]), put = vi.spyOn(store, 'put');
    try { const result = await h.compare(envelope); expect(result.added).toBe(0); result.prior?.fill(0); expect(put).not.toHaveBeenCalled(); expect(await store.get(`epoch-set:${tier}`)).toEqual(before); }
    finally { clear(envelope); before?.fill(0); await h.close(); }
  });
  it('uses actual-old-only keys for cut knowledge without mistaking them for durable replay', async () => {
    const old = memoryKeyStore(), key = tierKey(v.root, ep(2), tier); await storeEpochKey(old, tier, ep(2), key); key.fill(0);
    const h = await setup(memoryKeyStore(), old), envelope = candidates([2]);
    try { expect(h.baseline.keyFor(tier, ep(2))).toEqual(tierKey(v.root, ep(2), tier)); expect(h.baseline.hasDurable(tier, ep(2))).toBe(false); const result = await h.compare(envelope); expect(result.added).toBe(1); result.prior?.fill(0); }
    finally { clear(envelope); await h.close(); }
  });
  it('allows an explicit matching non-first unindexed prefix to become discoverable acceptance', async () => {
    const store = memoryKeyStore(); await store.put(epochKeyName(tier, ep(2)), tierKey(v.root, ep(2), tier)); const h = await setup(store), envelope = candidates([2]);
    try {
      expect(h.baseline.keyFor(tier, ep(2))).toBeNull(); const result = await h.compare(envelope); expect(result.added).toBe(1);
      const intended = mergedEpochCapsule({ ...result, context, envelope, receipt });
      try { expect(JSON.parse(new TextDecoder().decode(intended)).epochs).toEqual(capsule([2]).epochs); expect(await store.get(epochIndexName(tier))).toBeNull(); }
      finally { intended.fill(0); result.prior?.fill(0); }
    } finally { clear(envelope); await h.close(); }
  });
  it('counts only fresh-absent tuples while preserving every prior capsule entry and current receipt', async () => {
    const store = memoryKeyStore(); await store.put(`epoch-set:${tier}`, utf8(JSON.stringify(capsule([1, 9])))); const h = await setup(store), envelope = candidates([1, 2, 3]);
    try {
      const result = await h.compare(envelope); expect(result.added).toBe(2); const nextReceipt = { ...receipt, outer: '44'.repeat(32) }, intended = mergedEpochCapsule({ ...result, context, envelope, receipt: nextReceipt });
      try { const value = JSON.parse(new TextDecoder().decode(intended)); expect(value.epochs).toEqual(capsule([1, 9, 2, 3]).epochs); expect(value.receipt).toEqual(nextReceipt); expect(result.previous!.receipt).toEqual(receipt); }
      finally { intended.fill(0); result.prior?.fill(0); }
    } finally { clear(envelope); await h.close(); }
  });
  it('classifies full-capsule plus already-root-derived input as replay without requiring an oversized merge', async () => {
    const store = memoryKeyStore(), prior = utf8(JSON.stringify(capsule(Array.from({ length: 256 }, (_, n) => n + 1))));
    await store.put(`epoch-set:${tier}`, prior); await store.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    const h = await setup(store), envelope = candidates([300]);
    try { const result = await h.compare(envelope); expect(result.added).toBe(0); expect(Object.keys(result.previous!.epochs)).toHaveLength(256); expect(await store.get(`epoch-set:${tier}`)).toEqual(prior); result.prior?.fill(0); }
    finally { clear(envelope); prior.fill(0); await h.close(); }
  });
  it.each(['indexed', 'unindexed', 'actual-fresh'] as const)('refuses every conflict before replay classification (%s)', async source => {
    const store = memoryKeyStore(), old = memoryKeyStore();
    if (source === 'actual-fresh') { await storeEpochKey(old, tier, ep(2), tierKey(v.root, ep(2), tier)); await storeEpochKey(store, tier, ep(2), new Uint8Array(32).fill(9)); }
    else { await store.put(epochKeyName(tier, ep(2)), new Uint8Array(32).fill(9)); if (source === 'indexed') await store.put(epochIndexName(tier), utf8(JSON.stringify([ep(2)]))); }
    const h = await setup(store, old), envelope = candidates([1, 2]), put = vi.spyOn(store, 'put');
    try { await expect(h.compare(envelope)).rejects.toMatchObject({ reason: 'key-conflict' }); expect(put).not.toHaveBeenCalled(); expect(await store.get(epochKeyName(tier, ep(2)))).toEqual(new Uint8Array(32).fill(9)); }
    finally { clear(envelope); await h.close(); }
  });
  it('refuses a real new257th capsule epoch without dropping the oldest accepted entry', async () => {
    const store = memoryKeyStore(), prior = utf8(JSON.stringify(capsule(Array.from({ length: 256 }, (_, n) => n + 1)))); await store.put(`epoch-set:${tier}`, prior);
    const h = await setup(store), envelope = candidates([300]);
    try { const result = await h.compare(envelope); expect(result.added).toBe(1); expect(() => mergedEpochCapsule({ ...result, context, envelope, receipt })).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(await store.get(`epoch-set:${tier}`)).toEqual(prior); result.prior?.fill(0); }
    finally { clear(envelope); prior.fill(0); await h.close(); }
  });
});

// Ruling 2 point 4 (G1-02), receive side: the order is the named root, then a delivered epoch key, then an unnamed root, which only reads and never takes part in the comparison.
describe('an unnamed held root sharing the epoch prefix never makes a genuine delivery a conflict', () => {
  // Two real roots whose SHA-256 fingerprints share the 8-hex prefix (see keys/ring-order.test.ts).
  const GENUINE = 'c493'.padStart(64, '0'), PLANTED = 'd3f4'.padStart(64, '0'), genuineFp = rootFingerprint(GENUINE);
  const moved = { ...f.record, vaults: f.record.vaults.map(e => e.vaultId === v.vaultId ? { ...e, rootFp: genuineFp, rootN: 2 } : e) };
  const e2 = epochId(2, GENUINE);
  it('accepts the delivery and counts it as new', async () => {
    const store = memoryKeyStore(); await storeRoot(store, v.vaultId, PLANTED);
    const actual = await loadKeyRing({ records: [moved], keyStore: store, record: moved, vaultConfigs: new Map() });
    const scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => {});
    const envelope: OpenedDeviceEpochEnvelope = { ...candidates([]), keys: new Map([[e2, tierKey(GENUINE, e2, tier)]]) };
    try {
      const baseline = await freshEpochBaseline({ keyPrimitives, reads, actual, record: moved, records: [...f.records, moved], vaultConfigs: new Map(), person: f.people.dad.pubkey, scope });
      const result = await compareEpochCandidates({ keyPrimitives, envelope, context, baseline, reads, scope });
      expect(result.added).toBe(1); result.prior?.fill(0);
    } finally { clear(envelope); scope.cancel(); actual.close(); await reads.drain(); }
  });

  it('accepts an old-epoch delivery when the planted root collides with an earlier root that a record version names, and never writes with it', async () => {
    // The vault was re-rooted: an earlier record version names GENUINE, the head record names the vault's current root, which this device does not hold.
    const withRoot = (rootFp: string, rootN: number) => ({ ...f.record, vaults: f.record.vaults.map(e => e.vaultId === v.vaultId ? { ...e, rootFp, rootN } : e) });
    const earlier = withRoot(genuineFp, 1), head = withRoot(rootFingerprint(v.root), 2), chain = [earlier, head], e1 = epochId(1, GENUINE);
    const store = memoryKeyStore(); await storeRoot(store, v.vaultId, PLANTED);
    const actual = await loadKeyRing({ keyStore: store, record: head, vaultConfigs: new Map(), records: chain });
    const scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => {});
    const envelope: OpenedDeviceEpochEnvelope = { ...candidates([]), keys: new Map([[e1, tierKey(GENUINE, e1, tier)]]) };
    try {
      const baseline = await freshEpochBaseline({ keyPrimitives, reads, actual, record: head, records: chain, vaultConfigs: new Map(), person: f.people.dad.pubkey, scope });
      const result = await compareEpochCandidates({ keyPrimitives, envelope, context, baseline, reads, scope });
      expect(result.added).toBe(1); result.prior?.fill(0);
      expect(actual.keyFor(tier, e1)).toBeNull(); expect(actual.writeTier(v.owner, 'family')).toBeNull(); expect(baseline.freshWriteTier(v.owner, 'family', tier)).toBeNull();
    } finally { clear(envelope); scope.cancel(); actual.close(); await reads.drain(); }
  });
});
