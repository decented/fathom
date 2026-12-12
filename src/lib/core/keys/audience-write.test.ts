import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex } from '../bytes';
import { memoryKeyStore } from '../ports';
import { loadKeyRing, rootKeyName, storeEpochKey } from './keyring';
import { epochId, rootFingerprint, tierKey } from './vault';

const fixture = makeFixtureFamily();
const mum = fixture.record.vaults.find((entry) => entry.pubkey === fixture.people.mum.pubkey)!;
const dad = fixture.record.vaults.find((entry) => entry.pubkey === fixture.people.dad.pubkey)!;
const FIRST = 'a1'.repeat(16);
const SECOND = 'a2'.repeat(16);
const LITERAL = 'a3'.repeat(16);
const OTHER = 'a4'.repeat(16);
const record = { ...fixture.record, vaults: fixture.record.vaults.map((entry) => entry === mum
  ? { ...entry, tiers: { ...entry.tiers, [`a:${FIRST}`]: FIRST, [`a:${SECOND}`]: SECOND, audience: LITERAL } }
  : entry === dad ? { ...entry, tiers: { ...entry.tiers, [`a:${OTHER}`]: OTHER } } : entry) };

async function keyStoreWithRoots() {
  const keyStore = memoryKeyStore();
  for (const name of ['mum', 'dad'] as const) {
    const vault = fixture.vaults[name];
    await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  }
  return keyStore;
}

describe('explicit audience write selection', () => {
  it('selects each opaque audience id while preserving literal name-only writes and key-copy isolation', async () => {
    const ring = await loadKeyRing({ records: [], keyStore: await keyStoreWithRoots(), record, vaultConfigs: new Map() });
    for (const tierId of [FIRST, SECOND, LITERAL]) {
      const selected = ring.writeTier(mum.pubkey, 'audience', tierId)!;
      expect(selected.tierId).toBe(tierId);
      expect(selected.epochId).toBe(epochId(1, fixture.vaults.mum.root));
      expect(selected.key).toEqual(tierKey(fixture.vaults.mum.root, selected.epochId, tierId));
      selected.key.fill(0);
      expect(ring.writeTier(mum.pubkey, 'audience', tierId)?.key).not.toEqual(selected.key);
    }
    expect(ring.writeTier(mum.pubkey, 'audience')?.tierId).toBe(LITERAL);
    expect(ring.writeTier(mum.pubkey, 'private')?.tierId).toBe(mum.tiers.private);
    expect(ring.writeTier(dad.pubkey, 'audience')).toBeNull(); // custom labels do not invent a default
    ring.close();
    expect(ring.writeTier(mum.pubkey, 'audience', FIRST)).toBeNull();
  });

  it('refuses malformed, unknown, foreign-owner and wrong-class ids without falling back to the literal audience', async () => {
    const ring = await loadKeyRing({ records: [], keyStore: await keyStoreWithRoots(), record, vaultConfigs: new Map() });
    for (const tierId of ['', 'a1', FIRST.toUpperCase(), `${FIRST}\n`, 'ff'.repeat(16), OTHER, mum.tiers.private!]) {
      expect(ring.writeTier(mum.pubkey, 'audience', tierId), tierId).toBeNull();
    }
    expect(ring.writeTier(mum.pubkey, 'private', FIRST)).toBeNull();
    expect(ring.writeTier('ff'.repeat(32), 'audience', FIRST)).toBeNull();
    // The foreign key exists and is held, so this is an ownership rejection, not an absent key.
    expect(ring.writeTier(dad.pubkey, 'audience', OTHER)).not.toBeNull();
    ring.close();
  });

  it.each(['same-vault', 'other-vault'] as const)('refuses an id duplicated in %s even though its key can be derived', async (where) => {
    const duplicate = { ...record, vaults: record.vaults.map((entry) => entry.pubkey === (where === 'same-vault' ? mum.pubkey : dad.pubkey)
      ? { ...entry, tiers: { ...entry.tiers, 'a:duplicate': FIRST } } : entry) };
    const ring = await loadKeyRing({ records: [duplicate], keyStore: await keyStoreWithRoots(), record: duplicate, vaultConfigs: new Map() });
    expect(ring.writeTier(mum.pubkey, 'audience', FIRST)).toBeNull();
    expect(ring.tierIndex(FIRST)).toBeNull();
    expect(ring.keyFor(FIRST, epochId(1, fixture.vaults.mum.root))).toBeNull();
    expect(ring.writeTier(mum.pubkey, 'audience', SECOND)?.tierId).toBe(SECOND);
    expect(ring.writeTier(mum.pubkey, 'audience')?.tierId).toBe(LITERAL);
    ring.close();
  });

  it('uses only the highest current-root epoch and never falls back to an old root or held earlier epoch', async () => {
    const nextRoot = 'c3'.repeat(32);
    const nextFp = rootFingerprint(nextRoot);
    const oldRoot = fixture.vaults.mum.root;
    const config = { vault: mum.vaultId, roots: {
      [mum.rootFp]: { current: false, n: 1 }, [nextFp]: { current: true, n: 2 },
    }, tiers: { [FIRST]: { epochs: [
      { id: epochId(99, oldRoot), root_fp: mum.rootFp },
      { id: epochId(4, nextRoot), root_fp: nextFp },
      { id: epochId(2, nextRoot), root_fp: nextFp },
    ] } } };
    const vaultConfigs = new Map([[mum.vaultId, config]]);
    const oldOnly = await loadKeyRing({ records: [], keyStore: await keyStoreWithRoots(), record, vaultConfigs });
    expect(oldOnly.writeTier(mum.pubkey, 'audience', FIRST)).toBeNull();
    expect(oldOnly.keyFor(FIRST, epochId(99, oldRoot))).not.toBeNull();
    oldOnly.close();

    const delivered = memoryKeyStore();
    await storeEpochKey(delivered, FIRST, epochId(99, oldRoot), tierKey(oldRoot, epochId(99, oldRoot), FIRST));
    await storeEpochKey(delivered, FIRST, epochId(2, nextRoot), tierKey(nextRoot, epochId(2, nextRoot), FIRST));
    const missingLatest = await loadKeyRing({ records: [], keyStore: delivered, record, vaultConfigs });
    expect(missingLatest.writeTier(mum.pubkey, 'audience', FIRST)).toBeNull();
    missingLatest.close();
    await storeEpochKey(delivered, FIRST, epochId(4, nextRoot), tierKey(nextRoot, epochId(4, nextRoot), FIRST));
    const current = await loadKeyRing({ records: [], keyStore: delivered, record, vaultConfigs });
    expect(current.writeTier(mum.pubkey, 'audience', FIRST)).toEqual({ tierId: FIRST, epochId: epochId(4, nextRoot), key: tierKey(nextRoot, epochId(4, nextRoot), FIRST) });
    expect(current.writeTier(mum.pubkey, 'audience', SECOND)).toBeNull(); // no sibling audience key
    current.close();
  });
});
