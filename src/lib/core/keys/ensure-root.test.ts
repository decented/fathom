import { describe, expect, it } from 'vitest';
import { toHex } from '../bytes';
import { type KeyStore, insecureSeededRng, memoryKeyStore } from '../ports';
import { createVault, ensureRoot, readRootsIndex, rootKeyName, rootsIndexName } from './keyring';
import { rootFingerprint } from './vault';

// spec 04 §3 (a vault has one root, made once), 14 §3 (core owns root:* and roots:*): creation resumes after a crash at any point.

const OWNER = 'ab'.repeat(32);
const VAULT = '11'.repeat(16);
const TIERS = { private: '22'.repeat(16), family: '33'.repeat(16) };

/** A KeyStore whose `put` number `failAt` (1-based, counting every put) throws once, as a crash would. */
function crashing(inner: KeyStore, failAt: number): KeyStore & { puts: string[] } {
  let n = 0;
  const puts: string[] = [];
  return {
    puts,
    get: (name) => inner.get(name),
    delete: (name) => inner.delete(name),
    put: async (name, v) => {
      n++;
      if (n === failAt) throw new Error('crash');
      puts.push(name);
      await inner.put(name, v);
    },
  };
}

/** How many roots the vault holds: names in the index whose key exists and hashes to the name. */
async function heldCount(ks: KeyStore, vaultId: string): Promise<number> {
  let held = 0;
  for (const fp of await readRootsIndex(ks, vaultId)) {
    const b = await ks.get(rootKeyName(vaultId, fp));
    if (b && rootFingerprint(toHex(b)) === fp) held++;
  }
  return held;
}

const args = (ks: KeyStore, seed: string) => ({ rng: insecureSeededRng(seed), keyStore: ks, owner: OWNER, tierNames: ['private', 'family'] as const, vaultId: VAULT, tierIds: TIERS });

describe('ensureRoot', () => {
  it('makes a root once and returns the same one after', async () => {
    const ks = memoryKeyStore();
    const a = await ensureRoot(ks, VAULT, insecureSeededRng('a'));
    const b = await ensureRoot(ks, VAULT, insecureSeededRng('b'));
    expect(a.created).toBe(true);
    expect(b).toEqual({ root: a.root, rootFp: a.rootFp, created: false });
    expect(a.rootFp).toBe(rootFingerprint(a.root));
    expect(await readRootsIndex(ks, VAULT)).toEqual([a.rootFp]);
  });

  it('a name whose key is absent is not held: one root is made and listed beside it', async () => {
    const ks = memoryKeyStore();
    const ghost = 'cd'.repeat(32);
    await ks.put(rootsIndexName(VAULT), new TextEncoder().encode(JSON.stringify([ghost])));
    const r = await ensureRoot(ks, VAULT, insecureSeededRng('ghost'));
    expect(r.created).toBe(true);
    expect(await readRootsIndex(ks, VAULT)).toEqual([ghost, r.rootFp]);
    expect(await heldCount(ks, VAULT)).toBe(1);
  });

  it('a key that does not hash to its name is not held, and is left as it is', async () => {
    const ks = memoryKeyStore();
    const fp = 'cd'.repeat(32);
    await ks.put(rootsIndexName(VAULT), new TextEncoder().encode(JSON.stringify([fp])));
    await ks.put(rootKeyName(VAULT, fp), new Uint8Array(32).fill(7));
    const r = await ensureRoot(ks, VAULT, insecureSeededRng('wrong'));
    expect(r.created).toBe(true);
    expect(r.rootFp).not.toBe(fp);
    expect(await heldCount(ks, VAULT)).toBe(1);
  });

  it('a KeyStore read that fails makes nothing: an unreadable store is never "none"', async () => {
    const inner = memoryKeyStore();
    const first = await ensureRoot(inner, VAULT, insecureSeededRng('x'));
    const puts: string[] = [];
    const failing: KeyStore = { get: async () => { throw new Error('idb gone'); }, put: async (n, v) => { puts.push(n); await inner.put(n, v); }, delete: inner.delete };
    await expect(ensureRoot(failing, VAULT, insecureSeededRng('y'))).rejects.toThrow('idb gone');
    expect(puts).toEqual([]);
    expect((await ensureRoot(inner, VAULT, insecureSeededRng('z'))).root).toBe(first.root);
  });

  it('refuses a vault id that is not 32 hex', async () => {
    await expect(ensureRoot(memoryKeyStore(), 'v1', insecureSeededRng('x'))).rejects.toThrow('vault id');
  });
});

describe('createVault with ids a caller saved first (spec 01 §4 first run resumes)', () => {
  it('builds the entry from the given ids', async () => {
    const ks = memoryKeyStore();
    const { entry, root } = await createVault(args(ks, 's'));
    expect(entry).toEqual({ pubkey: OWNER, vaultId: VAULT, rootFp: rootFingerprint(root), rootN: 1, tiers: TIERS });
  });

  it('the same ids twice give one root and the same entry', async () => {
    const ks = memoryKeyStore();
    const a = await createVault(args(ks, 's1'));
    const b = await createVault(args(ks, 's2'));
    expect(b).toEqual(a);
    expect(await readRootsIndex(ks, VAULT)).toEqual([a.entry.rootFp]);
    expect(await heldCount(ks, VAULT)).toBe(1);
  });

  // The three writes of a first call are, in order: the roots index, then the root key. A crash is a put that throws.
  it('crash before the index write: nothing is held, the retry makes the one root', async () => {
    const inner = memoryKeyStore();
    await expect(createVault(args(crashing(inner, 1), 's1'))).rejects.toThrow('crash');
    expect(await readRootsIndex(inner, VAULT)).toEqual([]);
    expect(await heldCount(inner, VAULT)).toBe(0);
    const again = await createVault(args(inner, 's2'));
    expect(await heldCount(inner, VAULT)).toBe(1);
    expect(await readRootsIndex(inner, VAULT)).toEqual([again.entry.rootFp]);
  });

  it('crash between the index and the key: the name is unheld, the retry makes exactly one root', async () => {
    const inner = memoryKeyStore();
    await expect(createVault(args(crashing(inner, 2), 's1'))).rejects.toThrow('crash');
    expect(await readRootsIndex(inner, VAULT)).toHaveLength(1);
    expect(await heldCount(inner, VAULT)).toBe(0);
    const again = await createVault(args(inner, 's2'));
    expect(await heldCount(inner, VAULT)).toBe(1);
    expect((await readRootsIndex(inner, VAULT)).includes(again.entry.rootFp)).toBe(true);
    // a third call, after the retry, finds that root and writes nothing
    const spy = crashing(inner, 0);
    const third = await createVault(args(spy, 's3'));
    expect(third).toEqual(again);
    expect(spy.puts).toEqual([]);
  });

  it('crash after the key (the caller died before it saved the entry): the retry finds the root and writes nothing', async () => {
    const inner = memoryKeyStore();
    const first = await createVault(args(inner, 's1'));
    const spy = crashing(inner, 0);
    const again = await createVault(args(spy, 's2'));
    expect(again).toEqual(first);
    expect(spy.puts).toEqual([]);
    expect(await heldCount(inner, VAULT)).toBe(1);
  });

  it('without ids every call is a new vault', async () => {
    const ks = memoryKeyStore();
    const rng = insecureSeededRng('free');
    const a = await createVault({ rng, keyStore: ks, owner: OWNER, tierNames: ['own'] });
    const b = await createVault({ rng, keyStore: ks, owner: OWNER, tierNames: ['own'] });
    expect(a.entry.vaultId).not.toBe(b.entry.vaultId);
    expect(a.root).not.toBe(b.root);
  });

  it('a vault id without tier ids, or tier ids without a vault id, is refused (spec 04 §3, 01 §4: a retry must get the same entry)', async () => {
    const ks = memoryKeyStore();
    const base = { rng: insecureSeededRng('half'), keyStore: ks, owner: OWNER, tierNames: ['own'] as const };
    await expect(createVault({ ...base, vaultId: VAULT })).rejects.toThrow('both vaultId and tierIds');
    await expect(createVault({ ...base, tierIds: { own: TIERS.private } })).rejects.toThrow('both vaultId and tierIds');
    expect(await readRootsIndex(ks, VAULT)).toEqual([]);
    const a = await createVault({ ...base, vaultId: VAULT, tierIds: { own: TIERS.private } });
    const b = await createVault({ ...base, rng: insecureSeededRng('half2'), vaultId: VAULT, tierIds: { own: TIERS.private } });
    expect(b).toEqual(a);
  });

  it('rejects ids that are malformed, repeated, or do not match the tier names', async () => {
    const ks = memoryKeyStore();
    const base = { rng: insecureSeededRng('bad'), keyStore: ks, owner: OWNER, tierNames: ['private', 'family'] as const };
    await expect(createVault({ ...base, vaultId: 'nope', tierIds: TIERS })).rejects.toThrow('vault id');
    await expect(createVault({ ...base, vaultId: VAULT, tierIds: { private: TIERS.private } })).rejects.toThrow('tier ids');
    await expect(createVault({ ...base, vaultId: VAULT, tierIds: { ...TIERS, audience: '44'.repeat(16) } })).rejects.toThrow('tier ids');
    await expect(createVault({ ...base, vaultId: VAULT, tierIds: { private: TIERS.private, other: TIERS.family } })).rejects.toThrow('tier ids');
    await expect(createVault({ ...base, vaultId: VAULT, tierIds: { private: TIERS.private, family: TIERS.private } })).rejects.toThrow('distinct');
    await expect(createVault({ ...base, vaultId: VAULT, tierIds: { private: 'zz', family: TIERS.family } })).rejects.toThrow('distinct');
    await expect(createVault({ ...base, vaultId: TIERS.private, tierIds: TIERS })).rejects.toThrow('distinct');
    expect(await readRootsIndex(ks, VAULT)).toEqual([]);
  });
});
