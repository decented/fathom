import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { equalBytes, fromHex } from '../bytes';
import type { FamilyRecord, VaultEntry } from '../family/record';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { memoryKeyStore, type KeyStore } from '../ports';
import { captureEpochHistory, EPOCH_HISTORY_MAX_DERIVED, EPOCH_HISTORY_MAX_OCCURRENCES, historicalEpochKnowledge } from './device-epoch-history';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';

const f = makeFixtureFamily(), vault = f.vaults.dad, tier = vault.tiers.family!, oldRoot = 'ab'.repeat(32), oldFp = rootFingerprint(oldRoot), oldEpoch = epochId(1, oldRoot);
const base = f.record.vaults.find(entry => entry.vaultId === vault.vaultId)!;
// Private metadata fixtures isolate mapping admission; actual signed-chain authority has separate receiver tests.
const record = (fp = base.rootFp, patch: Partial<VaultEntry> = {}): FamilyRecord => ({ ...f.record, vaults: [{ ...base, tiers: { family: tier }, rootFp: fp, ...patch }] });
const current = record(), old = record(oldFp), keyPrimitives = { loadKeyRing, rootKeyName, epochKeyName, epochIndexName };
const scopes: { scope: OpeningScope; reads: EpochProtectedReads }[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const h of scopes.splice(0)) { h.scope.cancel(); await h.reads.drain(); } });
function setup(records: readonly FamilyRecord[] = [old, current], target = current, store: KeyStore = memoryKeyStore(), configs: ReadonlyMap<string, unknown> = new Map()) {
  const scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => {}); scopes.push({ scope, reads });
  const load = (known: (tier: string, epoch: string) => Uint8Array | null = () => null) => historicalEpochKnowledge({
    frontier: captureEpochHistory(target, records, reads, configs), reads, scope, keyPrimitives, known });
  return { scope, reads, store, load };
}

it('uses historical roots for read knowledge without inventing current durable replay or changing the actual ring', async () => {
  const h = setup(); await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32));
  const actual = await loadKeyRing({ records: [current], keyStore: memoryKeyStore(), record: current, vaultConfigs: new Map() });
  try {
    const baseline = await freshEpochBaseline({ keyPrimitives, reads: h.reads, scope: h.scope, actual, record: current, records: [old, current], vaultConfigs: new Map(), person: f.people.dad.pubkey });
    const later = epochId(9, oldRoot), key = baseline.keyFor(tier, later);
    expect(key).toEqual(tierKey(oldRoot, later, tier)); key!.fill(0);
    expect(baseline.hasDurable(tier, later)).toBe(false); expect(actual.keyFor(tier, later)).toBeNull(); expect(actual.hasCurrentRoot(vault.vaultId)).toBe(false); baseline.check();
  } finally { actual.close(); }
});
it('treats an authenticated old first-epoch raw prefix as read knowledge but not ordinary durable discoverability', async () => {
  const h = setup(), bytes = tierKey(oldRoot, oldEpoch, tier); await h.store.put(epochKeyName(tier, oldEpoch), bytes); bytes.fill(0);
  const actual = await loadKeyRing({ records: [current], keyStore: memoryKeyStore(), record: current, vaultConfigs: new Map() });
  try {
    const baseline = await freshEpochBaseline({ keyPrimitives, reads: h.reads, scope: h.scope, actual, record: current, records: [old, current], vaultConfigs: new Map(), person: f.people.dad.pubkey });
    expect(baseline.keyFor(tier, oldEpoch)).toEqual(tierKey(oldRoot, oldEpoch, tier)); expect(baseline.hasDurable(tier, oldEpoch)).toBe(false);
  } finally { actual.close(); }
});

it.each(['owner', 'vault', 'class', 'old-tier-duplicate', 'old-vault-duplicate', 'current-tier-duplicate', 'current-vault-duplicate'] as const)('does not revive historical keys across incompatible or ambiguous mappings (%s)', async fault => {
  let historical = old, target = current;
  const duplicate = (value: FamilyRecord, sameVault: boolean): FamilyRecord => ({ ...value, vaults: [...value.vaults, { ...base,
    vaultId: sameVault ? vault.vaultId : '12'.repeat(16), tiers: { family: sameVault ? '13'.repeat(16) : tier } }] });
  if (fault === 'owner') historical = record(oldFp, { pubkey: f.people.mum.pubkey });
  if (fault === 'vault') historical = record(oldFp, { vaultId: '14'.repeat(16) });
  if (fault === 'class') historical = record(oldFp, { tiers: { private: tier } });
  if (fault === 'old-tier-duplicate') historical = duplicate(old, false);
  if (fault === 'old-vault-duplicate') historical = duplicate(old, true);
  if (fault === 'current-tier-duplicate') target = duplicate(current, false);
  if (fault === 'current-vault-duplicate') target = duplicate(current, true);
  const h = setup([historical, target], target); await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32)); const get = vi.spyOn(h.store, 'get');
  const lookup = await h.load(); expect(lookup(tier, oldEpoch)).toBeNull();
  expect(get.mock.calls.some(([name]) => name === rootKeyName(vault.vaultId, oldFp))).toBe(false);
});

it.each(['wrong-hash', 'root-length', 'raw-length', 'provider', 'root-raw-conflict', 'known-conflict'] as const)('fails closed on held historical state faults (%s)', async fault => {
  const h = setup(), name = rootKeyName(vault.vaultId, oldFp);
  if (fault === 'wrong-hash') await h.store.put(name, new Uint8Array(32).fill(9));
  else if (fault === 'root-length') await h.store.put(name, new Uint8Array(31));
  else if (fault === 'raw-length') await h.store.put(epochKeyName(tier, oldEpoch), new Uint8Array(31));
  else if (fault !== 'provider') await h.store.put(name, fromHex(oldRoot, 32));
  if (fault === 'root-raw-conflict') await h.store.put(epochKeyName(tier, oldEpoch), new Uint8Array(32).fill(9));
  if (fault === 'provider') { const get = h.store.get.bind(h.store); h.store.get = async key => { if (key === name) throw Error('protected provider unavailable'); return get(key); }; }
  const expected = fault === 'provider' ? 'storage-error' : fault.endsWith('conflict') ? 'key-conflict' : 'invalid-local-state';
  await expect(h.load(fault === 'known-conflict' ? () => new Uint8Array(32).fill(9) : undefined)).rejects.toMatchObject({ reason: expected });
  expect(() => h.reads.check()).toThrow(expect.objectContaining({ reason: expected }));
});

it.each([false, true])('gives the key of every real matching-fp8 root, whatever the accepted-history order, and takes them for no conflict (04 §6; reverse=%s)', async reverse => {
  // Deterministic SHA256 collision on the protocol's 32-bit prefix, found from integer-valued 32-byte roots.
  const roots = ['c493'.padStart(64, '0'), 'd3f4'.padStart(64, '0')], fps = roots.map(rootFingerprint);
  expect(fps[0]).not.toBe(fps[1]); expect(fps[0]!.slice(0, 8)).toBe(fps[1]!.slice(0, 8));
  const records = fps.map(fp => record(fp)); if (reverse) records.reverse(); const h = setup([...records, current]);
  for (let i = 0; i < roots.length; i++) await h.store.put(rootKeyName(vault.vaultId, fps[i]!), fromHex(roots[i]!, 32));
  const epoch = epochId(1, roots[0]!), known = await h.load(() => tierKey(roots[1]!, epoch, tier)), all = known.all!(tier, epoch); expect(() => h.reads.check()).not.toThrow();
  expect(all.lacks).toBe(false); expect(Object.fromEntries(all.keys.map(x => [x.root, x.key]))).toEqual(Object.fromEntries(roots.map((root, i) => [fps[i], tierKey(root, epoch, tier)])));
});

it('bounds captured occurrences before any protected dispatch, including duplicate metadata', async () => {
  // A one-vault/one-tier record costs three occurrences; current capture also costs three.
  const empty = { ...current, vaults: [] }, complete = [...Array(Math.floor((EPOCH_HISTORY_MAX_OCCURRENCES - 3) / 3)).fill(old), empty];
  const h = setup(complete), get = vi.spyOn(h.store, 'get');
  expect(() => captureEpochHistory(current, [...complete, empty], h.reads)).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(get).not.toHaveBeenCalled();
  const allowed = setup(complete); await expect(allowed.load()).resolves.toBeTypeOf('function');
});

it('bounds derived keys, preserves copies and clears private keys on retirement', async () => {
  const h = setup(); await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32)); const lookup = await h.load();
  for (let n = 2; n <= EPOCH_HISTORY_MAX_DERIVED; n++) { const key = lookup(tier, epochId(n, oldRoot)); expect(key?.length).toBe(32); key!.fill(0); }
  const copy = lookup(tier, oldEpoch)!; expect(copy).toEqual(tierKey(oldRoot, oldEpoch, tier)); copy.fill(0);
  expect(() => lookup(tier, epochId(EPOCH_HISTORY_MAX_DERIVED + 1, oldRoot))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  h.scope.cancel(); expect(() => lookup(tier, oldEpoch)).toThrow(expect.objectContaining({ name: 'AbortError' }));
});

it('clears an already-returned historical preflight copy if the following known lookup throws', async () => {
  const h = setup(); await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32));
  const expected = tierKey(oldRoot, oldEpoch, tier), original = Uint8Array.prototype.slice, copies: Uint8Array[] = []; let escaped: Uint8Array | null = null;
  vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function(this: Uint8Array, start?: number, end?: number) {
    const copy = original.call(this, start, end); if (this.length === 32 && equalBytes(this, expected)) copies.push(copy); return copy;
  });
  try {
    await expect(h.load(() => { escaped = copies.at(-1)!; expect(escaped).toEqual(expected); throw Error('known lookup revoked'); })).rejects.toThrow('known lookup revoked');
    expect((escaped as Uint8Array | null)?.every(byte => byte === 0)).toBe(true);
  } finally { expected.fill(0); h.scope.cancel(); }
});

describe('already-accepted configuration root frontier', () => {
  const config = (roots: Record<string, unknown>, tiers: Record<string, unknown> = {}) => ({ vault: vault.vaultId, roots, tiers });

  it('uses a root named by another mapped tier for family first-epoch evidence without granting ordinary durable replay', async () => {
    const privateId = '41'.repeat(16), target = record(base.rootFp, { tiers: { family: tier, private: privateId } });
    const configs = new Map([[vault.vaultId, config({}, { [privateId]: { epochs: [{ id: epochId(8, oldRoot), root_fp: oldFp }] } })]]);
    const h = setup([target], target, memoryKeyStore(), configs), bytes = tierKey(oldRoot, oldEpoch, tier);
    await h.store.put(epochKeyName(tier, oldEpoch), bytes); bytes.fill(0);
    const get = vi.spyOn(h.store, 'get'), actual = await loadKeyRing({ records: [target], keyStore: memoryKeyStore(), record: target, vaultConfigs: new Map() });
    try {
      const baseline = await freshEpochBaseline({ keyPrimitives, reads: h.reads, scope: h.scope, actual, record: target, records: [target], vaultConfigs: configs, person: f.people.dad.pubkey });
      const key = baseline.keyFor(tier, oldEpoch); expect(key).toEqual(tierKey(oldRoot, oldEpoch, tier)); key!.fill(0);
      const freshKey = baseline.freshKeyFor(tier, oldEpoch); expect(freshKey).toEqual(tierKey(oldRoot, oldEpoch, tier)); freshKey!.fill(0);
      expect(baseline.rootFrontier(tier)).toContain(oldFp);
      expect(baseline.hasDurable(tier, oldEpoch)).toBe(false); expect(actual.keyFor(tier, oldEpoch)).toBeNull(); baseline.check();
      expect(get.mock.calls.some(([name]) => name === epochKeyName(tier, epochId(2, oldRoot)))).toBe(false);
    } finally { actual.close(); }
  });

  it('latches a conflicting config-root and deterministic raw first epoch', async () => {
    const h = setup([current], current, memoryKeyStore(), new Map([[vault.vaultId, config({ [oldFp]: {} })]]));
    await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32));
    await h.store.put(epochKeyName(tier, oldEpoch), new Uint8Array(32).fill(9));
    await expect(h.load()).rejects.toMatchObject({ reason: 'key-conflict' });
    expect(() => h.reads.check()).toThrow(expect.objectContaining({ reason: 'key-conflict' }));
  });

  it.each(['tier', 'vault'] as const)('does not revive config knowledge for an ambiguous current %s', async fault => {
    const target = { ...current, vaults: [...current.vaults, { ...base, vaultId: fault === 'vault' ? vault.vaultId : '42'.repeat(16), tiers: { family: fault === 'tier' ? tier : '43'.repeat(16) } }] };
    const h = setup([target], target, memoryKeyStore(), new Map([[vault.vaultId, config({ [oldFp]: {} })]]));
    await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32)); const get = vi.spyOn(h.store, 'get');
    const lookup = await h.load(); expect(lookup(tier, oldEpoch)).toBeNull();
    expect(get.mock.calls.some(([name]) => name === rootKeyName(vault.vaultId, oldFp) || name === epochKeyName(tier, oldEpoch))).toBe(false);
  });

  it.each([
    { vault: 'wrong', tiers: {}, roots: { [oldFp]: {} } },
    { vault: vault.vaultId, roots: [], tiers: {} },
    config({}, { [tier]: { epochs: [{ id: oldEpoch, root_fp: 'broken' }, { id: 'broken', root_fp: oldFp }] } }),
    config({}, { ['44'.repeat(16)]: { epochs: [{ id: oldEpoch, root_fp: oldFp }] } }),
  ])('preserves canonical tolerant config omission without granting new names (%j)', async raw => {
    const h = setup([current], current, memoryKeyStore(), new Map([[vault.vaultId, raw]]));
    await h.store.put(rootKeyName(vault.vaultId, oldFp), fromHex(oldRoot, 32)); const get = vi.spyOn(h.store, 'get');
    const lookup = await h.load(); expect(lookup(tier, oldEpoch)).toBeNull();
    expect(get.mock.calls.some(([name]) => name === rootKeyName(vault.vaultId, oldFp))).toBe(false);
  });

  it('bounds root declarations and root-by-tier expansion before any protected read', () => {
    // Current+historical capture6, config1, tier1, and2 visits per distinct root:8188 roots reaches16384.
    const roots: Record<string, unknown> = {};
    for (let n = 0; n < 8188; n++) roots[n.toString(16).padStart(64, '0')] = {};
    const configs = new Map([[vault.vaultId, config(roots)]]), h = setup([current]), get = vi.spyOn(h.store, 'get');
    expect(captureEpochHistory(current, [current], h.reads, configs).history.size).toBe(8189);
    expect(get).not.toHaveBeenCalled(); roots['ff'.repeat(32)] = {};
    expect(() => captureEpochHistory(current, [current], h.reads, configs)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(get).not.toHaveBeenCalled();
  });

  it('counts invalid root declarations before the canonical parser can discard them', () => {
    const roots: Record<string, unknown> = {};
    for (let n = 0; n < 16378; n++) roots['invalid-' + n] = {};
    const h = setup([current]), get = vi.spyOn(h.store, 'get');
    expect(() => captureEpochHistory(current, [current], h.reads, new Map([[vault.vaultId, config(roots)]]))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(get).not.toHaveBeenCalled();
  });
});
