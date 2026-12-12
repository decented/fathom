import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { memoryKeyStore } from '../ports';
import { epochIndexName, epochKeyName, loadKeyRing, storeEpochKey } from './keyring';
import { epochId, tierKey } from './vault';

const fixture = makeFixtureFamily(), vault = fixture.vaults.sam, tier = vault.tiers.own!;
const oldEpoch = epochId(2, vault.root), newEpoch = epochId(3, vault.root);
const oldKey = () => tierKey(vault.root, oldEpoch, tier), newKey = () => tierKey(vault.root, newEpoch, tier);
afterEach(() => { vi.restoreAllMocks(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function seeded() { const store = memoryKeyStore(), key = oldKey(); try { await storeEpochKey(store, tier, oldEpoch, key); } finally { key.fill(0); } return store; }
const index = async (store: ReturnType<typeof memoryKeyStore>) => JSON.parse(new TextDecoder().decode((await store.get(epochIndexName(tier)))!));

describe('authorized epoch installation preserves discoverable history', () => {
  it('propagates a real index read failure before either write, preserving old epoch discovery', async () => {
    const store = await seeded(), error = Error('protected index unavailable'), put = vi.spyOn(store, 'put');
    const get = vi.spyOn(store, 'get').mockRejectedValueOnce(error), key = newKey();
    try { await expect(storeEpochKey(store, tier, newEpoch, key)).rejects.toBe(error); }
    finally { key.fill(0); get.mockRestore(); }
    expect(put).not.toHaveBeenCalled(); expect(await index(store)).toEqual([oldEpoch]); expect(await store.get(epochKeyName(tier, newEpoch))).toBeNull();
    const ring = await loadKeyRing({ records: [fixture.record], keyStore: store, record: fixture.record, vaultConfigs: new Map() });
    try { expect(ring.keyFor(tier, oldEpoch)).toEqual(oldKey()); } finally { ring.close(); }
  });
  it.each(['not json', '{}', '[5]', '[null]', JSON.stringify([oldEpoch, 'bad']), JSON.stringify([oldEpoch, 5])])('refuses a malformed index without silently filtering or replacing it (%s)', async malformed => {
    const store = await seeded(), raw = new TextEncoder().encode(malformed); await store.put(epochIndexName(tier), raw);
    const put = vi.spyOn(store, 'put'), key = newKey();
    try { await expect(storeEpochKey(store, tier, newEpoch, key)).rejects.toThrow(); } finally { key.fill(0); }
    expect(put).not.toHaveBeenCalled(); expect(await store.get(epochIndexName(tier))).toEqual(raw); expect(await store.get(epochKeyName(tier, newEpoch))).toBeNull();
  });
  it('refuses non-byte and oversized key inputs without coercing them or calling protected storage', async () => {
    const store = memoryKeyStore(), get = vi.spyOn(store, 'get'), put = vi.spyOn(store, 'put');
    let coerced = false;
    const misleading = { get length() { coerced = true; return 32; }, [Symbol.iterator]() { coerced = true; throw Error('not bytes'); } };
    for (const value of [null, misleading, new Uint8Array(33), new DataView(new ArrayBuffer(32))]) {
      await expect(storeEpochKey(store, tier, newEpoch, value as Uint8Array)).rejects.toThrow('key must be 32 bytes');
    }
    expect(coerced).toBe(false); expect(get).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
  });
  it('preserves malformed UTF-8 index bytes without writing', async () => {
    const store = await seeded(), raw = new Uint8Array([91, 34, 255, 34, 93]); await store.put(epochIndexName(tier), raw);
    const put = vi.spyOn(store, 'put'), key = newKey();
    try { await expect(storeEpochKey(store, tier, newEpoch, key)).rejects.toThrow('index is malformed'); }
    finally { key.fill(0); }
    expect(put).not.toHaveBeenCalled(); expect(await store.get(epochIndexName(tier))).toEqual(raw);
  });
  it('keeps preflight ahead of writes and owns the caller key before any asynchronous import/read', async () => {
    const store = await seeded(), entered = deferred<void>(), release = deferred<void>(), get = store.get.bind(store), key = newKey(), expected = key.slice();
    vi.spyOn(store, 'get').mockImplementationOnce(async name => { entered.resolve(); await release.promise; return get(name); });
    const put = vi.spyOn(store, 'put'), installing = storeEpochKey(store, tier, newEpoch, key); key.fill(9); await entered.promise;
    try { expect(put).not.toHaveBeenCalled(); } finally { release.resolve(); }
    await installing; expect(await store.get(epochKeyName(tier, newEpoch))).toEqual(expected); expect(key).toEqual(new Uint8Array(32).fill(9));
    expect(await index(store)).toEqual([oldEpoch, newEpoch]); expected.fill(0); key.fill(0);
  });
  it.each([false, true])('holds a provider key input until actual settlement and then wipes it (failure=%s)', async failure => {
    const store = await seeded(), entered = deferred<void>(), release = deferred<void>(), put = store.put.bind(store), key = newKey(), expected = key.slice();
    const exposed: Uint8Array[] = [];
    vi.spyOn(store, 'put').mockImplementation(async (name, value) => {
      exposed.push(value);
      if (name === epochKeyName(tier, newEpoch)) { entered.resolve(); await release.promise; expect(value).toEqual(expected); if (failure) throw Error('key write failed'); }
      await put(name, value);
    });
    const installing = storeEpochKey(store, tier, newEpoch, key), result = installing.then(() => 'installed', () => 'failed'); await entered.promise;
    try { expect(exposed[0]).not.toBe(key); expect(exposed[0]).toEqual(expected); } finally { release.resolve(); }
    expect(await result).toBe(failure ? 'failed' : 'installed'); expect(exposed.every(value => value.every(byte => byte === 0))).toBe(true);
    expect(key).toEqual(expected); expect(await index(store)).toEqual(failure ? [oldEpoch] : [oldEpoch, newEpoch]);
    if (!failure) expect(await store.get(epochKeyName(tier, newEpoch))).toEqual(expected);
    key.fill(0); expected.fill(0);
  });
  it('repairs a key-only successful prefix by explicit retry without dropping older epochs', async () => {
    const store = await seeded(), put = store.put.bind(store), key = newKey(), exposed: Uint8Array[] = [];
    const write = vi.spyOn(store, 'put').mockImplementation(async (name, value) => { exposed.push(value); if (name === epochIndexName(tier)) throw Error('index write failed'); await put(name, value); });
    try { await expect(storeEpochKey(store, tier, newEpoch, key)).rejects.toThrow('index write failed');
      expect(await store.get(epochKeyName(tier, newEpoch))).toEqual(key); expect(await index(store)).toEqual([oldEpoch]);
      expect(exposed.every(value => value.every(byte => byte === 0))).toBe(true);
      write.mockRestore(); await storeEpochKey(store, tier, newEpoch, key); expect(await index(store)).toEqual([oldEpoch, newEpoch]);
      const ring = await loadKeyRing({ records: [fixture.record], keyStore: store, record: fixture.record, vaultConfigs: new Map() });
      try { expect(ring.keyFor(tier, oldEpoch)).toEqual(oldKey()); expect(ring.keyFor(tier, newEpoch)).toEqual(key); } finally { ring.close(); }
    } finally { key.fill(0); }
  });
  it('preserves valid duplicate-index history while installing one new key', async () => {
    const store = await seeded(); await store.put(epochIndexName(tier), new TextEncoder().encode(JSON.stringify([oldEpoch, oldEpoch])));
    const key = newKey(); try { await storeEpochKey(store, tier, newEpoch, key); } finally { key.fill(0); }
    expect(await index(store)).toEqual([oldEpoch, newEpoch]);
  });
});
