import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex } from '../bytes';
import { insecureSeededRng, memoryKeyStore } from '../ports';
import { epochSetName } from './epoch-set';
import { loadKeyRing, rootKeyName, storeEpochKey, storeRoot } from './keyring';
import { epochId, newRoot, rootFingerprint, tierKey } from './vault';

// spec 04 §5 C2 and §6, ruling 2 point 4 (finding G1-02): for an epoch the root the config or record names by its full fingerprint comes first, then a
// delivered epoch key, then an unnamed (index-only) root for reading only; writing is from the current named root or a delivered key, never from a prefix match.
const f = makeFixtureFamily();
const v = f.vaults.mum;
const entry = f.record.vaults.find((e) => e.pubkey === v.owner)!;
const tierId = v.tiers.family!;
// Two real 32-byte roots whose SHA-256 fingerprints share the protocol's 8-hex prefix (a deterministic collision found from small integers).
const GENUINE = 'c493'.padStart(64, '0');
const PLANTED = 'd3f4'.padStart(64, '0');
const genuineFp = rootFingerprint(GENUINE);
const person = '11'.repeat(32);
const withEntry = (rootFp: string, rootN: number) => ({ ...f.record, vaults: f.record.vaults.map((e) => (e === entry ? { ...e, rootFp, rootN } : e)) });
const cfg = (roots: Record<string, unknown>, epochs: unknown[]) => ({ vault: entry.vaultId, roots, tiers: { [tierId]: { name: 'family', members: [], epochs } } });
const capsule = (epochs: Record<string, string>) => new TextEncoder().encode(JSON.stringify({ v: 1, familyId: f.record.familyId, recipientPerson: person,
  vaultOwner: v.owner, vaultId: entry.vaultId, tierId, tierClass: 'family', epochs, receipt: Object.fromEntries(['record', 'recipientBinding', 'senderBinding', 'sender', 'outer'].map((k) => [k, '22'.repeat(32)])) }));

it('the collision used here is real', () => {
  expect(PLANTED).not.toBe(GENUINE);
  expect(rootFingerprint(PLANTED)).not.toBe(genuineFp);
  expect(rootFingerprint(PLANTED).slice(0, 8)).toBe(genuineFp.slice(0, 8));
});

describe('a held root that only shares the epoch\'s 8-hex prefix (G1-02)', () => {
  it('(a) an epoch-only reader keeps the delivered epoch key, for reading and for writing, over a planted index root', async () => {
    const ks = memoryKeyStore(), e2 = epochId(2, GENUINE), delivered = tierKey(GENUINE, e2, tierId);
    await storeEpochKey(ks, tierId, e2, delivered);
    await storeRoot(ks, entry.vaultId, PLANTED);
    const skipped = vi.fn();
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(genuineFp, 2), vaultConfigs: new Map(), recipientPerson: person, onRootSkipped: skipped });
    expect(ring.keyFor(tierId, e2)).toEqual(delivered);
    const w = ring.writeTier(v.owner, 'family')!;
    expect(w.epochId).toBe(e2);
    expect(w.key).toEqual(delivered);
    expect(w.key).not.toEqual(tierKey(PLANTED, e2, tierId));
    expect(skipped).not.toHaveBeenCalled(); // the delivered key decided it; the planted root was never consulted
  });

  it('(b) a successor named in the config but not installed: writeTier is null, and the planted root is never the key for the epoch', async () => {
    const ks = memoryKeyStore();
    await storeRoot(ks, entry.vaultId, v.root);
    await storeRoot(ks, entry.vaultId, PLANTED);
    const e1 = epochId(1, GENUINE), config = cfg({ [rootFingerprint(v.root)]: { created: '1', current: false, n: 1 }, [genuineFp]: { created: '2', current: true, n: 3 } },
      [{ id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }, { id: e1, root_fp: genuineFp }]);
    const skipped = vi.fn();
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(rootFingerprint(v.root), 2), vaultConfigs: new Map([[entry.vaultId, config]]), onRootSkipped: skipped });
    expect(ring.writeTier(v.owner, 'family')).toBeNull();
    expect(ring.keyFor(tierId, e1)).toBeNull();
    expect(skipped).toHaveBeenCalledWith(expect.objectContaining({ vaultId: entry.vaultId, tierId, epoch: e1 }));
    expect(ring.keyFor(tierId, epochId(1, v.root))).toEqual(tierKey(v.root, epochId(1, v.root), tierId)); // the named old root still reads its own epoch
  });

  it('(b) the same with no config epoch list: the successor is named by its current note alone', async () => {
    const ks = memoryKeyStore();
    await storeRoot(ks, entry.vaultId, v.root);
    await storeRoot(ks, entry.vaultId, PLANTED);
    const config = cfg({ [genuineFp]: { created: '2', current: true, n: 3 } }, []);
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(rootFingerprint(v.root), 2), vaultConfigs: new Map([[entry.vaultId, config]]) });
    expect(ring.writeTier(v.owner, 'family')).toBeNull();
    expect(ring.keyFor(tierId, epochId(1, GENUINE))).toBeNull();
  });

  it('(c) an accepted epoch-set capsule and a colliding planted root: the ring loads, the planted root is skipped and logged, the capsule key stands', async () => {
    const ks = memoryKeyStore(), e2 = epochId(2, GENUINE), key = tierKey(GENUINE, e2, tierId);
    await ks.put(epochSetName(tierId), capsule({ [e2]: Buffer.from(key).toString('hex') }));
    await storeRoot(ks, entry.vaultId, PLANTED);
    const skipped = vi.fn();
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(genuineFp, 2), vaultConfigs: new Map(), recipientPerson: person, onRootSkipped: skipped });
    expect(skipped).toHaveBeenCalledWith(expect.objectContaining({ vaultId: entry.vaultId, tierId, epoch: e2 }));
    expect(ring.keyFor(tierId, e2)).toEqual(key);
    expect(ring.writeTier(v.owner, 'family')?.key).toEqual(key);
  });

  it('a named root that disagrees with an accepted capsule is still a conflict', async () => {
    const ks = memoryKeyStore(), e2 = epochId(2, GENUINE);
    await ks.put(epochSetName(tierId), capsule({ [e2]: '33'.repeat(32) }));
    await ks.put(rootKeyName(entry.vaultId, genuineFp), fromHex(GENUINE, 32));
    await expect(loadKeyRing({ records: [], keyStore: ks, record: withEntry(genuineFp, 2), vaultConfigs: new Map(), recipientPerson: person })).rejects.toMatchObject({ reason: 'conflict' });
  });

  it('the config\'s full root_fp decides: a held named root wins over a delivered key and over an unnamed prefix match', async () => {
    const ks = memoryKeyStore(), e2 = epochId(2, GENUINE);
    await ks.put(rootKeyName(entry.vaultId, genuineFp), fromHex(GENUINE, 32));
    await storeRoot(ks, entry.vaultId, PLANTED);
    const config = cfg({ [genuineFp]: { created: '1', current: true, n: 2 } }, [{ id: e2, root_fp: genuineFp }]);
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(genuineFp, 2), vaultConfigs: new Map([[entry.vaultId, config]]) });
    expect(ring.keyFor(tierId, e2)).toEqual(tierKey(GENUINE, e2, tierId));
    expect(ring.writeTier(v.owner, 'family')?.key).toEqual(tierKey(GENUINE, e2, tierId));
  });

  it('an unnamed root with no collision still reads, and of two unnamed roots that collide neither is the key for the epoch', async () => {
    const ks = memoryKeyStore(), old = newRoot(insecureSeededRng('ring-order-old')), eOld = epochId(1, old);
    await storeRoot(ks, entry.vaultId, old);
    const lone = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(genuineFp, 2), vaultConfigs: new Map() });
    expect(lone.keyFor(tierId, eOld)).toEqual(tierKey(old, eOld, tierId));
    await storeRoot(ks, entry.vaultId, GENUINE); await storeRoot(ks, entry.vaultId, PLANTED);
    const skipped = vi.fn();
    const both = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(rootFingerprint(v.root), 2), vaultConfigs: new Map(), onRootSkipped: skipped });
    expect(both.keyFor(tierId, epochId(1, GENUINE))).toBeNull();
    expect(skipped).toHaveBeenCalled();
    expect(both.keyFor(tierId, eOld)).toEqual(tierKey(old, eOld, tierId));
  });

  it('a root that an earlier record version names is named: a colliding planted root never reads or writes in its place', async () => {
    const ks = memoryKeyStore();
    await storeRoot(ks, entry.vaultId, PLANTED);
    const e1 = epochId(1, GENUINE), head = withEntry(rootFingerprint(v.root), 2), earlier = withEntry(genuineFp, 1);
    const skipped = vi.fn();
    const ring = await loadKeyRing({ keyStore: ks, record: head, vaultConfigs: new Map(), records: [earlier, head], onRootSkipped: skipped });
    expect(ring.keyFor(tierId, e1)).toBeNull();
    expect(skipped).toHaveBeenCalledWith(expect.objectContaining({ epoch: e1, rootFp: rootFingerprint(PLANTED) }));
    expect(ring.writeTier(v.owner, 'family')).toBeNull();
  });
});
