import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex, toHex } from '../bytes';
import { openFact } from '../events/seal';
import { insecureSeededRng, memoryKeyStore } from '../ports';
import { createVault, epochIndexName, epochKeyName, loadKeyRing, readRootsIndex, RootsIndexMalformed, rootKeyName, rootsIndexName, storeEpochKey, storeRoot } from './keyring';
import { rootsApartName } from './roots-read';
import { epochId, newRoot, rootFingerprint, tierKey } from './vault';

const f = makeFixtureFamily();
const NO_CONFIGS: ReadonlyMap<string, unknown> = new Map();

describe('cancelled key-ring loading', () => {
  it('zeros a partial vault root immediately and a late epoch key when its blocked read returns', async () => {
    const abort = new AbortController();
    const root = fromHex(f.vaults.mum.root, 32);
    const late = new Uint8Array(32).fill(5);
    let resolve!: (value: Uint8Array) => void;
    let reads = 0;
    let entered!: () => void;
    const reached = new Promise<void>(done => { entered = done; });
    const ks = memoryKeyStore();
    ks.get = async () => {
      reads++;
      if (reads === 1) return root;
      entered(); return new Promise<Uint8Array>((done) => { resolve = done; });
    };
    const loading = loadKeyRing({ records: [], keyStore: ks, record: { ...f.record, vaults: [f.record.vaults.find((v) => v.pubkey === f.people.mum.pubkey)!] }, vaultConfigs: NO_CONFIGS, signal: abort.signal });
    const cancelled = expect(loading).rejects.toMatchObject({ name: 'AbortError' });
    await reached;
    expect(reads).toBe(2);
    abort.abort();
    expect(root).toEqual(new Uint8Array(32));
    await cancelled;
    resolve(late);
    await Promise.resolve();
    await Promise.resolve();
    expect(late).toEqual(new Uint8Array(32));
    expect(reads).toBe(2);
  });

  it('never reads pre-aborted storage and transfers successful keys to normal ring close', async () => {
    const abort = new AbortController();
    abort.abort();
    const ks = memoryKeyStore();
    let reads = 0;
    ks.get = async () => { reads++; return null; };
    await expect(loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS, signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(reads).toBe(0);
    const active = new AbortController();
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum']), record: f.record, vaultConfigs: NO_CONFIGS, signal: active.signal });
    active.abort();
    expect(ring.hasRoot(f.vaults.mum.vaultId)).toBe(true);
    ring.close();
    expect(ring.hasRoot(f.vaults.mum.vaultId)).toBe(false);
  });
});

async function storeWithRoots(names: ('mum' | 'dad' | 'sam' | 'ada')[]) {
  const ks = memoryKeyStore();
  for (const n of names) {
    const v = f.vaults[n];
    await ks.put(rootKeyName(f.record.vaults.find((e) => e.pubkey === v.owner)!.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  }
  return ks;
}

describe('loadKeyRing', () => {
  it('keyFor decrypts a fixture fact (no vault.config: first epoch is epochId(1, root))', async () => {
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum', 'sam']), record: f.record, vaultConfigs: NO_CONFIGS });
    const ev = f.seal('samPhone', 'sam', 'own', { l: '1', type: 'entry', item: 'ab'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'raft' } }, 1);
    const r = openFact(ev, ring.keyFor);
    expect(r.ok).toBe(true);
    // Same bytes as the fixture's own lookup.
    const tierId = f.vaults.sam.tiers.own!;
    expect(ring.keyFor(tierId, epochId(1, f.vaults.sam.root))).toEqual(f.keyFor(tierId, epochId(1, f.vaults.sam.root)));
  });

  it('an unknown epoch gives null', async () => {
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['sam']), record: f.record, vaultConfigs: NO_CONFIGS });
    const tierId = f.vaults.sam.tiers.own!;
    expect(ring.keyFor(tierId, epochId(2, f.vaults.sam.root))).not.toBeNull(); // any epoch of a held root derives (spec 04 §6)
    expect(ring.keyFor(tierId, 'e1-00000000')).toBeNull(); // no root with that fingerprint
    expect(ring.keyFor(tierId, 'not-an-epoch')).toBeNull();
    expect(ring.keyFor('00'.repeat(16), epochId(1, f.vaults.sam.root))).toBeNull(); // unknown tier
  });

  it('keyFor returns null for a tier whose vault root is not held', async () => {
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['sam']), record: f.record, vaultConfigs: NO_CONFIGS });
    const mumTier = f.vaults.mum.tiers.private!;
    expect(ring.hasRoot(f.record.vaults.find((v) => v.pubkey === f.vaults.sam.owner)!.vaultId)).toBe(true);
    expect(ring.hasRoot(f.record.vaults.find((v) => v.pubkey === f.vaults.mum.owner)!.vaultId)).toBe(false);
    expect(ring.hasCurrentRoot(f.record.vaults.find((v) => v.pubkey === f.vaults.sam.owner)!.vaultId)).toBe(true);
    expect(ring.hasCurrentRoot(f.record.vaults.find((v) => v.pubkey === f.vaults.mum.owner)!.vaultId)).toBe(false);
    expect(ring.hasCurrentRoot('00'.repeat(16))).toBe(false);
    expect(ring.keyFor(mumTier, epochId(1, f.vaults.mum.root))).toBeNull();
    expect(ring.writeTier(f.vaults.mum.owner, 'private')).toBeNull();
  });

  it('falls back to a stored epoch key when no root is held', async () => {
    const ks = memoryKeyStore();
    const tierId = f.vaults.sam.tiers.own!;
    const ep = epochId(1, f.vaults.sam.root);
    await ks.put(epochKeyName(tierId, ep), tierKey(f.vaults.sam.root, ep, tierId));
    const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.keyFor(tierId, ep)).toEqual(tierKey(f.vaults.sam.root, ep, tierId));
    // An epoch key is not the root (spec 02 §2: recovery waits for the root).
    expect(ring.hasCurrentRoot(f.record.vaults.find((v) => v.pubkey === f.vaults.sam.owner)!.vaultId)).toBe(false);
    expect(ring.writeTier(f.vaults.sam.owner, 'own')?.epochId).toBe(ep);
    expect(ring.keyFor(f.vaults.sam.tiers.keepers!, ep)).toBeNull();
  });

  it('ignores a stored root whose bytes do not hash to its name', async () => {
    const ks = memoryKeyStore();
    const vaultId = f.record.vaults.find((v) => v.pubkey === f.vaults.sam.owner)!.vaultId;
    await ks.put(rootKeyName(vaultId, rootFingerprint(f.vaults.sam.root)), new Uint8Array(32).fill(7));
    const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.hasRoot(vaultId)).toBe(false);
  });

  it('tierIndex comes from the record', async () => {
    const ring = await loadKeyRing({ records: [f.record], keyStore: memoryKeyStore(), record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.tierIndex(f.vaults.sam.tiers.keepers!)).toEqual({ vaultOwner: f.vaults.sam.owner, tierName: 'keepers' });
    expect(ring.tierIndex(f.vaults.mum.tiers.family!)).toEqual({ vaultOwner: f.vaults.mum.owner, tierName: 'family' });
    expect(ring.tierIndex('00'.repeat(16))).toBeNull();
  });

  it('writeTier returns the first epoch and its key', async () => {
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum']), record: f.record, vaultConfigs: NO_CONFIGS });
    const w = ring.writeTier(f.vaults.mum.owner, 'family')!;
    expect(w.tierId).toBe(f.vaults.mum.tiers.family);
    expect(w.epochId).toBe(epochId(1, f.vaults.mum.root));
    expect(w.key).toEqual(tierKey(f.vaults.mum.root, w.epochId, w.tierId));
    expect(ring.writeTier(f.vaults.mum.owner, 'own')).toBeNull(); // no such tier
    expect(ring.writeTier('ff'.repeat(32), 'family')).toBeNull(); // no such vault
  });

  it('writeTier takes the highest-n epoch the vault.config lists (not the last listed)', async () => {
    const v = f.vaults.mum;
    const entry = f.record.vaults.find((e) => e.pubkey === v.owner)!;
    const tierId = v.tiers.private!;
    const fp = rootFingerprint(v.root);
    const config = {
      vault: entry.vaultId,
      roots: { [fp]: { created: '1', current: true, n: 1 } },
      tiers: { [tierId]: { name: 'private', members: [], epochs: [{ id: epochId(3, v.root), root_fp: fp }, { id: epochId(1, v.root), root_fp: fp }, { id: epochId(2, v.root), root_fp: fp }] } },
    };
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum']), record: f.record, vaultConfigs: new Map([[entry.vaultId, config]]) });
    expect(ring.writeTier(v.owner, 'private')?.epochId).toBe(epochId(3, v.root));
  });

  it('treats a vault.config of an unknown shape as no config', async () => {
    const v = f.vaults.mum;
    const entry = f.record.vaults.find((e) => e.pubkey === v.owner)!;
    const junk: unknown[] = [null, 5, 'x', [], {}, { vault: entry.vaultId }, { vault: 'other', tiers: {} }, { vault: entry.vaultId, tiers: { [v.tiers.private!]: { epochs: 'e9-00000000' } } },
      { vault: entry.vaultId, roots: [], tiers: { [v.tiers.private!]: { epochs: [{ id: 'e9-00000000', root_fp: 'zz' }, { id: 5 }, null, { id: epochId(9, v.root), root_fp: '00'.repeat(32) }] } } }];
    for (const j of junk) {
      const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum']), record: f.record, vaultConfigs: new Map([[entry.vaultId, j]]) });
      expect(ring.writeTier(v.owner, 'private')?.epochId, JSON.stringify(j)).toBe(epochId(1, v.root));
    }
  });
});

describe('writeTier under the current root (spec 06 §6)', () => {
  const v = f.vaults.mum;
  const entry = f.record.vaults.find((e) => e.pubkey === v.owner)!;
  const tierId = v.tiers.private!;
  const oldFp = rootFingerprint(v.root);
  const newRootHex = newRoot(insecureSeededRng('rerooted'));
  const newFp = rootFingerprint(newRootHex);
  const ep = (n: number, root: string) => ({ id: epochId(n, root), root_fp: rootFingerprint(root) });
  const cfg = (roots: Record<string, unknown>, epochs: unknown[]) => ({ vault: entry.vaultId, roots, tiers: { [tierId]: { name: 'private', members: [], epochs } } });
  const holdRoot = async (ks: ReturnType<typeof memoryKeyStore>, root: string) => ks.put(rootKeyName(entry.vaultId, rootFingerprint(root)), fromHex(root, 32));
  const withEntry = (rootFp: string, rootN: number) => ({ ...f.record, vaults: f.record.vaults.map((e) => (e === entry ? { ...e, rootFp, rootN } : e)) });

  it('does not write under an old root even when the config lists a higher-n epoch for it', async () => {
    const ks = memoryKeyStore();
    await holdRoot(ks, v.root);
    const config = cfg({ [oldFp]: { created: '1', current: true, n: 1 } }, [ep(1, v.root), ep(5, newRootHex)]);
    const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: new Map([[entry.vaultId, config]]) });
    expect(ring.writeTier(v.owner, 'private')?.epochId).toBe(epochId(1, v.root));
    // An old-root epoch with a higher n than any epoch of the record's root is also not the write epoch once the record has moved on.
    const moved = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(newFp, 2), vaultConfigs: new Map([[entry.vaultId, cfg({ [oldFp]: { created: '1', current: false, n: 1 } }, [ep(9, v.root)])]]) });
    expect(moved.writeTier(v.owner, 'private')).toBeNull();
  });

  it.each([[[1, 999_999_999], 1], [[999_999_999, 1, 2], 2], [[1, 1001, 1002], 1002], [[1, 1002], 1], [[1, 2, 3], 3], [[5, 1], 5], [[1000], 1000], [[1001], 1001], [Array.from({ length: 60 }, (_, i) => i * 1000 + 1), 59_001]] as [number[], number][])(
    'with the root or with the keys alone, a device that has the epochs %j writes under number %i', async (numbers, last) => {
      const withRoot = memoryKeyStore(), withKeys = memoryKeyStore(), family = v.tiers.family!, epochs = numbers.map((n) => ep(n, v.root)); await holdRoot(withRoot, v.root);
      for (const { id } of epochs) await withKeys.put(epochKeyName(family, id), tierKey(v.root, id, family)); await withKeys.put(epochIndexName(family), new TextEncoder().encode(JSON.stringify(epochs.map(({ id }) => id))));
      const config = { vault: entry.vaultId, roots: {}, tiers: { [family]: { name: 'family', members: [], epochs } } };
      const one = await loadKeyRing({ records: [f.record], keyStore: withRoot, record: f.record, vaultConfigs: new Map([[entry.vaultId, config]]) }), other = await loadKeyRing({ records: [f.record], keyStore: withKeys, record: f.record, vaultConfigs: NO_CONFIGS });
      expect([one, other].map((ring) => ring.writeTier(v.owner, 'family')?.epochId)).toEqual([epochId(last, v.root), epochId(last, v.root)]);
      // What lies under any of them opens as before.
      for (const { id } of epochs) for (const ring of [one, other]) expect(ring.keyFor(family, id)).toEqual(tierKey(v.root, id, family));
    });

  it('a successor note moves writing to the new root, using its highest-n epoch', async () => {
    const ks = memoryKeyStore();
    await holdRoot(ks, v.root);
    await holdRoot(ks, newRootHex);
    const config = cfg({ [oldFp]: { created: '1', current: false, n: 1 }, [newFp]: { created: '2', current: true, n: 2 } }, [ep(4, newRootHex), ep(2, newRootHex), ep(7, v.root), ep(3, newRootHex)]);
    const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: new Map([[entry.vaultId, config]]) });
    const w = ring.writeTier(v.owner, 'private')!;
    expect(w.epochId).toBe(epochId(4, newRootHex));
    expect(w.key).toEqual(tierKey(newRootHex, w.epochId, tierId));
    expect(ring.keyFor(tierId, epochId(1, v.root))).toEqual(tierKey(v.root, epochId(1, v.root), tierId)); // old facts still readable
  });

  it('ignores a successor note that is not current, not higher, or ambiguous', async () => {
    const ks = memoryKeyStore();
    await holdRoot(ks, v.root);
    await holdRoot(ks, newRootHex);
    const other = newRoot(insecureSeededRng('rerooted-2'));
    await holdRoot(ks, other);
    const cases = [
      cfg({ [newFp]: { created: '2', current: false, n: 2 } }, [ep(2, newRootHex)]),
      cfg({ [newFp]: { created: '2', current: true, n: 1 } }, [ep(2, newRootHex)]),
      cfg({ [newFp]: { created: '2', current: true, n: 2 }, [rootFingerprint(other)]: { created: '2', current: true, n: 2 } }, [ep(2, newRootHex), ep(2, other)]),
    ];
    for (const c of cases) {
      const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: new Map([[entry.vaultId, c]]) });
      expect(ring.writeTier(v.owner, 'private')?.epochId, JSON.stringify(c)).toBe(epochId(1, v.root));
    }
  });

  it('a device holding only the old root cannot write once the record moved, but still reads old facts', async () => {
    const ks = memoryKeyStore();
    await holdRoot(ks, v.root);
    // The ring can only find an old root that the record or the config names; here the config lists it as no longer current.
    const config = cfg({ [oldFp]: { created: '1', current: false, n: 1 } }, [ep(1, v.root)]);
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(newFp, 2), vaultConfigs: new Map([[entry.vaultId, config]]) });
    expect(ring.writeTier(v.owner, 'private')).toBeNull();
    expect(ring.keyFor(tierId, epochId(1, v.root))).toEqual(tierKey(v.root, epochId(1, v.root), tierId));
  });
});

describe('held older roots of a re-rooted vault (spec 04 §6: read, never written under)', () => {
  const v = f.vaults.mum;
  const entry = f.record.vaults.find((e) => e.pubkey === v.owner)!;
  const tierId = v.tiers.private!;
  const newRootHex = newRoot(insecureSeededRng('rerooted-held'));
  const withEntry = (rootFp: string, rootN: number) => ({ ...f.record, vaults: f.record.vaults.map((e) => (e === entry ? { ...e, rootFp, rootN } : e)) });

  it('with root_n above 1, reads every root in the held-root index and writes only under the record\'s', async () => {
    const ks = memoryKeyStore();
    await storeRoot(ks, entry.vaultId, v.root);
    await storeRoot(ks, entry.vaultId, newRootHex);
    // After a reload the config that maps old epochs to the old root is itself sealed under an old epoch, so the ring starts with no config.
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(rootFingerprint(newRootHex), 2), vaultConfigs: NO_CONFIGS });
    expect(ring.keyFor(tierId, epochId(1, v.root))).toEqual(tierKey(v.root, epochId(1, v.root), tierId));
    const w = ring.writeTier(v.owner, 'private')!;
    expect(w.epochId).toBe(epochId(1, newRootHex));
    expect(w.key).toEqual(tierKey(newRootHex, epochId(1, newRootHex), tierId));
  });

  it('reads with a root taken off that index as with one on it, and an index of such roots that can\'t be read stops nothing (04 §6 "A root that was never named")', async () => {
    const ks = memoryKeyStore(), old = epochId(1, v.root), load = () => loadKeyRing({ records: [], keyStore: ks, record: withEntry(rootFingerprint(newRootHex), 2), vaultConfigs: NO_CONFIGS });
    await storeRoot(ks, entry.vaultId, v.root); await storeRoot(ks, entry.vaultId, newRootHex); const put = (name: string, value: string) => ks.put(name, new TextEncoder().encode(value));
    await put(rootsIndexName(entry.vaultId), JSON.stringify([rootFingerprint(newRootHex)])); expect((await load()).keyFor(tierId, old)).toBeNull();
    await put(rootsApartName(entry.vaultId), JSON.stringify([rootFingerprint(v.root)])); const ring = await load();
    expect(ring.keyFor(tierId, old)).toEqual(tierKey(v.root, old, tierId)); expect(ring.writeTier(v.owner, 'private')!.epochId).toBe(epochId(1, newRootHex));
    await put(rootsApartName(entry.vaultId), 'no list'); expect((await load()).writeTier(v.owner, 'private')!.epochId).toBe(epochId(1, newRootHex));
  });

  it('with root_n above 1, never writes under an older held root when the record\'s root is not held', async () => {
    const ks = memoryKeyStore();
    await storeRoot(ks, entry.vaultId, v.root);
    const ring = await loadKeyRing({ records: [], keyStore: ks, record: withEntry(rootFingerprint(newRootHex), 2), vaultConfigs: NO_CONFIGS });
    expect(ring.keyFor(tierId, epochId(1, v.root))).toEqual(tierKey(v.root, epochId(1, v.root), tierId));
    expect(ring.writeTier(v.owner, 'private')).toBeNull();
  });

  it('with root_n 1, an extra held root is not read, and an index name whose bytes do not hash to it never is', async () => {
    const ks = memoryKeyStore();
    await storeRoot(ks, entry.vaultId, v.root);
    await storeRoot(ks, entry.vaultId, newRootHex);
    const plain = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(plain.keyFor(tierId, epochId(1, newRootHex))).toBeNull();
    const forged = memoryKeyStore();
    await storeRoot(forged, entry.vaultId, v.root);
    await forged.put(rootsIndexName(entry.vaultId), new TextEncoder().encode(JSON.stringify([rootFingerprint(v.root), rootFingerprint(newRootHex)])));
    await forged.put(rootKeyName(entry.vaultId, rootFingerprint(newRootHex)), fromHex(v.root, 32));
    const ring = await loadKeyRing({ records: [], keyStore: forged, record: withEntry(rootFingerprint(v.root), 2), vaultConfigs: NO_CONFIGS });
    expect(ring.keyFor(tierId, epochId(1, newRootHex))).toBeNull();
  });
});

describe('returned keys are copies', () => {
  it('mutating a key from keyFor or writeTier does not change the next lookup', async () => {
    const ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum']), record: f.record, vaultConfigs: NO_CONFIGS });
    const tierId = f.vaults.mum.tiers.family!;
    const ep = epochId(1, f.vaults.mum.root);
    const expected = tierKey(f.vaults.mum.root, ep, tierId);
    ring.keyFor(tierId, ep)!.fill(0);
    expect(ring.keyFor(tierId, ep)).toEqual(expected);
    ring.writeTier(f.vaults.mum.owner, 'family')!.key.fill(0);
    expect(ring.writeTier(f.vaults.mum.owner, 'family')!.key).toEqual(expected);
    ring.keyFor(tierId, ep)!.fill(0);
    expect(ring.writeTier(f.vaults.mum.owner, 'family')!.key).toEqual(expected);
  });

  it('mutating a stored epoch key copy does not change the next lookup', async () => {
    const ks = memoryKeyStore();
    const tierId = f.vaults.sam.tiers.own!;
    const ep = epochId(1, f.vaults.sam.root);
    const key = tierKey(f.vaults.sam.root, ep, tierId);
    await ks.put(epochKeyName(tierId, ep), key.slice());
    const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    ring.keyFor(tierId, ep)!.fill(0);
    expect(ring.keyFor(tierId, ep)).toEqual(key);
  });
});

describe('duplicate tier ids', () => {
  it('a tier id in two vaults is unusable, others are unaffected', async () => {
    const mum = f.record.vaults.find((e) => e.pubkey === f.vaults.mum.owner)!;
    const sam = f.record.vaults.find((e) => e.pubkey === f.vaults.sam.owner)!;
    const shared = f.vaults.sam.tiers.own!;
    const record = { ...f.record, vaults: f.record.vaults.map((e) => (e === mum ? { ...e, tiers: { ...e.tiers, family: shared } } : e)) };
    const ring = await loadKeyRing({ records: [], keyStore: await storeWithRoots(['mum', 'sam']), record, vaultConfigs: NO_CONFIGS });
    expect(ring.tierIndex(shared)).toBeNull();
    expect(ring.keyFor(shared, epochId(1, f.vaults.sam.root))).toBeNull();
    expect(ring.keyFor(shared, epochId(1, f.vaults.mum.root))).toBeNull();
    expect(ring.writeTier(sam.pubkey, 'own')).toBeNull();
    expect(ring.writeTier(mum.pubkey, 'family')).toBeNull();
    expect(ring.writeTier(mum.pubkey, 'private')).not.toBeNull();
    expect(ring.tierIndex(f.vaults.sam.tiers.keepers!)).not.toBeNull();
  });

  it('a tier id under two names in one vault is unusable', async () => {
    const mum = f.record.vaults.find((e) => e.pubkey === f.vaults.mum.owner)!;
    const record = { ...f.record, vaults: f.record.vaults.map((e) => (e === mum ? { ...e, tiers: { ...e.tiers, family: e.tiers.private! } } : e)) };
    const ring = await loadKeyRing({ records: [], keyStore: await storeWithRoots(['mum']), record, vaultConfigs: NO_CONFIGS });
    expect(ring.tierIndex(f.vaults.mum.tiers.private!)).toBeNull();
    expect(ring.keyFor(f.vaults.mum.tiers.private!, epochId(1, f.vaults.mum.root))).toBeNull();
    expect(ring.writeTier(mum.pubkey, 'private')).toBeNull();
    expect(ring.writeTier(mum.pubkey, 'family')).toBeNull();
  });
});

describe('delivered-epoch index (spec 04 §5)', () => {
  const v = f.vaults.sam;
  const tierId = v.tiers.own!;
  const entry = f.record.vaults.find((e) => e.pubkey === v.owner)!;

  it('storeEpochKey writes the key and a UTF-8 JSON index without duplicates', async () => {
    const ks = memoryKeyStore();
    const e1 = epochId(1, v.root);
    const e2 = epochId(2, v.root);
    await storeEpochKey(ks, tierId, e1, tierKey(v.root, e1, tierId));
    await storeEpochKey(ks, tierId, e2, tierKey(v.root, e2, tierId));
    await storeEpochKey(ks, tierId, e1, tierKey(v.root, e1, tierId));
    expect(JSON.parse(new TextDecoder().decode((await ks.get(epochIndexName(tierId)))!))).toEqual([e1, e2]);
    expect(await ks.get(epochKeyName(tierId, e2))).toEqual(tierKey(v.root, e2, tierId));
    await expect(storeEpochKey(ks, tierId, 'nope', new Uint8Array(32))).rejects.toThrow();
    await expect(storeEpochKey(ks, 'nope', e1, new Uint8Array(32))).rejects.toThrow();
    await expect(storeEpochKey(ks, tierId, e1, new Uint8Array(5))).rejects.toThrow();
  });

  it('loadKeyRing preloads indexed epochs without a config; writeTier uses only the current root', async () => {
    const ks = memoryKeyStore();
    const e3 = epochId(3, v.root);
    const e2 = epochId(2, v.root);
    const oldRoot = newRoot(insecureSeededRng('old-sam'));
    const eOld = epochId(9, oldRoot); // a higher n, but under another root
    await storeEpochKey(ks, tierId, e2, tierKey(v.root, e2, tierId));
    await storeEpochKey(ks, tierId, e3, tierKey(v.root, e3, tierId));
    await storeEpochKey(ks, tierId, eOld, tierKey(oldRoot, eOld, tierId));
    const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.keyFor(tierId, e2)).toEqual(tierKey(v.root, e2, tierId));
    expect(ring.keyFor(tierId, eOld)).toEqual(tierKey(oldRoot, eOld, tierId));
    const w = ring.writeTier(v.owner, 'own')!;
    expect(w.epochId).toBe(e3);
    expect(w.key).toEqual(tierKey(v.root, e3, tierId));
    // An index naming only another root's epochs does not make a write possible.
    const ks2 = memoryKeyStore();
    await storeEpochKey(ks2, tierId, eOld, tierKey(oldRoot, eOld, tierId));
    const ring2 = await loadKeyRing({ records: [f.record], keyStore: ks2, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring2.writeTier(v.owner, 'own')).toBeNull();
    expect(entry.rootFp).toBe(rootFingerprint(v.root));
  });

  it('a corrupt index is no index', async () => {
    const ks = memoryKeyStore();
    for (const bad of ['not json', '{"a":1}', '[5,"x"]']) {
      await ks.put(epochIndexName(tierId), new TextEncoder().encode(bad));
      const ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
      expect(ring.writeTier(v.owner, 'own')).toBeNull();
    }
  });
});

describe('createVault', () => {
  it('owns tier names before later getters run and ignores a caller replacement slice', async () => {
    const names: ('private' | 'family')[] = ['private', 'family'], ids = { private: '11'.repeat(16), family: '22'.repeat(16) };
    names.slice = () => { throw Error('caller slice must not run'); };
    const { entry } = await createVault({ rng: insecureSeededRng('getter-vault'), keyStore: memoryKeyStore(), owner: f.people.mum.pubkey,
      tierNames: names, get tierIds() { names.splice(0, 2, 'family'); return ids; },
      get vaultId() { ids.private = '55'.repeat(16); return '33'.repeat(16); } });
    expect(entry.tiers).toEqual({ private: '11'.repeat(16), family: '22'.repeat(16) });
  });

  it('captures creation fields and selected tier IDs before lazy initialization', async () => {
    const store = memoryKeyStore(), changedStore = memoryKeyStore(), tiers: ('private' | 'family')[] = ['private', 'family'];
    const tierIds = { private: '11'.repeat(16), family: '22'.repeat(16) }, vaultId = '33'.repeat(16), get = vi.spyOn(store, 'get');
    const request = { rng: insecureSeededRng('captured-vault'), keyStore: store, owner: f.people.mum.pubkey, tierNames: tiers, tierIds, vaultId };
    const creating = createVault(request); expect(get).not.toHaveBeenCalled();
    request.owner = f.people.dad.pubkey; request.vaultId = '44'.repeat(16); request.keyStore = changedStore; tiers.splice(0, 2, 'family'); tierIds.private = '55'.repeat(16);
    const { entry, root } = await creating;
    expect(entry).toMatchObject({ pubkey: f.people.mum.pubkey, vaultId, tiers: { private: '11'.repeat(16), family: '22'.repeat(16) } });
    expect(await store.get(rootKeyName(vaultId, entry.rootFp))).toEqual(fromHex(root, 32)); expect(await changedStore.get(rootKeyName(vaultId, entry.rootFp))).toBeNull();
  });

  it('stores the root under root:<vaultId>:<fp> and returns a record entry', async () => {
    const ks = memoryKeyStore();
    const owner = f.people.mum.pubkey;
    const { entry, root } = await createVault({ rng: insecureSeededRng('cv'), keyStore: ks, owner, tierNames: ['private', 'family'] });
    expect(entry.pubkey).toBe(owner);
    expect(entry.rootN).toBe(1);
    expect(entry.rootFp).toBe(rootFingerprint(root));
    expect(Object.keys(entry.tiers)).toEqual(['private', 'family']);
    expect(entry.vaultId).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(Object.values(entry.tiers)).size).toBe(2);
    for (const id of Object.values(entry.tiers)) expect(id).toMatch(/^[0-9a-f]{32}$/);
    const stored = await ks.get(`root:${entry.vaultId}:${entry.rootFp}`);
    expect(stored && toHex(stored)).toBe(root);
    // plan decision 3: the vault's `roots:<vaultId>` index lists the root's fingerprint.
    expect(await readRootsIndex(ks, entry.vaultId)).toEqual([entry.rootFp]);
  });

  it('storeRoot keeps the roots index: appends each new fingerprint once, per vault (plan decision 3)', async () => {
    const ks = memoryKeyStore();
    const rng = insecureSeededRng('roots-index');
    const a = toHex(rng.bytes(32));
    const b = toHex(rng.bytes(32));
    await storeRoot(ks, 'v1', a);
    await storeRoot(ks, 'v1', b);
    await storeRoot(ks, 'v1', a);
    expect(await readRootsIndex(ks, 'v1')).toEqual([rootFingerprint(a), rootFingerprint(b)]);
    expect(JSON.parse(new TextDecoder().decode((await ks.get(rootsIndexName('v1')))!))).toEqual([rootFingerprint(a), rootFingerprint(b)]);
    expect(toHex((await ks.get(rootKeyName('v1', rootFingerprint(b))))!)).toBe(b);
    expect(await readRootsIndex(ks, 'v2')).toEqual([]);
  });

  it('a failed or malformed index read never overwrites the index: storeRoot throws and writes nothing (plan decision 3)', async () => {
    const inner = memoryKeyStore();
    const rng = insecureSeededRng('roots-read');
    const a = toHex(rng.bytes(32));
    const b = toHex(rng.bytes(32));
    await storeRoot(inner, 'v1', a);
    const indexBefore = (await inner.get(rootsIndexName('v1')))!;

    // A get that throws: the error propagates, and nothing is written.
    const puts: string[] = [];
    const failing = { get: async (): Promise<Uint8Array | null> => { throw new Error('idb gone'); }, put: async (name: string, v: Uint8Array) => { puts.push(name); await inner.put(name, v); }, delete: inner.delete };
    await expect(readRootsIndex(failing, 'v1')).rejects.toThrow('idb gone');
    await expect(storeRoot(failing, 'v1', b)).rejects.toThrow('idb gone');
    expect(puts).toEqual([]);

    // Junk stored where the index should be: a named error, the junk stays, and the root is not written either.
    for (const junk of ['{not json', '{"a":1}', JSON.stringify(['zz']), JSON.stringify([5]), JSON.stringify([rootFingerprint(a), 'zz'])]) {
      const bytes = new TextEncoder().encode(junk);
      await inner.put(rootsIndexName('v2'), bytes);
      await expect(readRootsIndex(inner, 'v2'), junk).rejects.toThrow(RootsIndexMalformed);
      await expect(storeRoot(inner, 'v2', b), junk).rejects.toMatchObject({ name: 'RootsIndexMalformed' });
      expect(await inner.get(rootsIndexName('v2'))).toEqual(bytes);
      expect(await inner.get(rootKeyName('v2', rootFingerprint(b)))).toBeNull();
    }
    // The good vault is untouched throughout.
    expect(await inner.get(rootsIndexName('v1'))).toEqual(indexBefore);
  });

  it('the index is written before the root, so a crash between the two leaves an unheld entry, never an unlisted root (plan decision 3)', async () => {
    const inner = memoryKeyStore();
    const ks = { ...inner, put: async (name: string, v: Uint8Array) => { if (name.startsWith('root:')) throw new Error('disk gone'); await inner.put(name, v); } };
    const root = toHex(insecureSeededRng('crash').bytes(32));
    await expect(storeRoot(ks, 'v1', root)).rejects.toThrow('disk gone');
    expect(await readRootsIndex(inner, 'v1')).toEqual([rootFingerprint(root)]);
    expect(await inner.get(rootKeyName('v1', rootFingerprint(root)))).toBeNull();
  });

  it('rejects empty or duplicate tier names and a bad owner', async () => {
    const base = { rng: insecureSeededRng('cv'), keyStore: memoryKeyStore() };
    await expect(createVault({ ...base, owner: f.people.mum.pubkey, tierNames: [] })).rejects.toThrow();
    await expect(createVault({ ...base, owner: f.people.mum.pubkey, tierNames: ['own', 'own'] })).rejects.toThrow();
    await expect(createVault({ ...base, owner: 'nope', tierNames: ['own'] })).rejects.toThrow();
  });

  it('a created vault round-trips through loadKeyRing', async () => {
    const ks = memoryKeyStore();
    const { entry } = await createVault({ rng: insecureSeededRng('cv2'), keyStore: ks, owner: f.people.mum.pubkey, tierNames: ['own'] });
    const record = { ...f.record, vaults: [entry] };
    const ring = await loadKeyRing({ records: [], keyStore: ks, record, vaultConfigs: NO_CONFIGS });
    const w = ring.writeTier(entry.pubkey, 'own');
    expect(w?.tierId).toBe(entry.tiers.own);
    expect(w?.epochId).toBe(`e1-${entry.rootFp.slice(0, 8)}`);
  });
});

describe('metadata-only readable epoch discovery', () => {
  it('requires actual validated held roots/epoch bytes, ignores index-only claims, and revokes on close', async () => {
    const tier = f.vaults.mum.tiers.family!, epoch = epochId(1, f.vaults.mum.root), ks = memoryKeyStore();
    await ks.put(epochIndexName(tier), new TextEncoder().encode(JSON.stringify([epoch])));
    let ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.hasAnyReadableEpoch(tier)).toBe(false); expect(ring.hasAnyDeliveredEpoch(tier)).toBe(false); expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(false); ring.close();
    await storeEpochKey(ks, tier, epoch, tierKey(f.vaults.mum.root, epoch, tier));
    ring = await loadKeyRing({ records: [f.record], keyStore: ks, record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.hasAnyReadableEpoch(tier)).toBe(true); expect(ring.hasAnyReadableEpoch(f.vaults.mum.tiers.private!)).toBe(false);
    expect(ring.hasAnyDeliveredEpoch(tier)).toBe(true); expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(true);
    expect(ring.hasDeliveredEpoch(tier, epochId(2, f.vaults.mum.root))).toBe(false);
    expect(ring.hasAnyDeliveredEpoch('00'.repeat(16))).toBe(false);
    ring.close(); expect(ring.hasAnyReadableEpoch(tier)).toBe(false); expect(ring.hasAnyDeliveredEpoch(tier)).toBe(false); expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(false);
    ring = await loadKeyRing({ records: [f.record], keyStore: await storeWithRoots(['mum']), record: f.record, vaultConfigs: NO_CONFIGS });
    expect(ring.hasAnyReadableEpoch(tier)).toBe(true); expect(ring.hasAnyReadableEpoch('00'.repeat(16))).toBe(false);
    expect(ring.keyFor(tier, epochId(2, f.vaults.mum.root))).not.toBeNull();
    expect(ring.hasAnyDeliveredEpoch(tier)).toBe(false); expect(ring.hasDeliveredEpoch(tier, epoch)).toBe(false); ring.close();
  });
});
