import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { sealedMeta } from '../../../../test/sealed-meta';
import { openIdbStore } from '../../platform/idb/idb-store';
import { wireJson } from '../events/wire';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META, type Store } from '../store/store';
import { createDeviceSetupMetadata, DEVICE_SETUP_OPEN_MAX_BYTES } from './device-setup-metadata';
import { openDeviceSetupSourceVault } from './device-setup-source-vault';
import { DeviceSetupReads, loadDeviceSetupMetadata, prepareDeviceSetupMetadataWrite } from './device-setup-store';

const f = makeFixtureFamily();
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function harness(store: Store = memoryStore()) {
  const keyStore = memoryKeyStore(), logical = new OpeningScope(), resources = new OpeningScope();
  const reads = new DeviceSetupReads(store, logical, () => {}), rng = insecureSeededRng('fresh-source-vault');
  const seed = { anchor: f.people.mum.pubkey, familyId: f.familyId, records: JSON.stringify(f.recordEvents.map(wireJson)) };
  await store.commit({ meta: await sealedMeta(keyStore, { [META.anchor]: seed.anchor, [META.familyId]: seed.familyId, [META.records]: seed.records }) });
  const args = { seed, keyStore, rawStore: store, rng, resources, reads, check: () => logical.check() };
  return { ...args, store, logical, args, async close() { logical.cancel(); resources.cancel(); await reads.drain(); await store.close(); } };
}

describe('fresh source setup vault', () => {
  for (const native of [false, true]) it(`opens the actual protected key and preserves cold-readable setup ciphertext (${native ? 'native' : 'memory'})`, async () => {
    const h = await harness(native ? await openIdbStore({ factory: new IDBFactory(), devicePubkey: f.devices.mumPhone.pubkey }) : memoryStore());
    try {
      const commit = vi.spyOn(h.store, 'commit'), get = vi.spyOn(h.keyStore, 'get');
      const vault = await openDeviceSetupSourceVault(h.args);
      expect(get).toHaveBeenCalledExactlyOnceWith(metaKeyName); expect(commit).not.toHaveBeenCalled();
      const codec = createDeviceSetupMetadata({ device: f.devices.mumPhone, person: f.people.mum.pubkey, vault, scope: h.resources, check: h.args.check });
      const loaded = await loadDeviceSetupMetadata(h.reads, codec), index = { ...loaded.index, sequence: 1, highWater: 100 };
      const plan = prepareDeviceSetupMetadataWrite({ loaded, index, journals: [], meta: { [DEVICE_SETUP_INDEX_META_NAME]: codec.sealIndex(index) }, reads: h.reads, codec });
      await h.store.commit({ meta: { ...plan.meta } });
      const key = await h.keyStore.get(metaKeyName), cold = createMetaVault(key, null);
      try { expect(JSON.parse(cold.open(DEVICE_SETUP_INDEX_META_NAME, (await h.store.meta(DEVICE_SETUP_INDEX_META_NAME))!))).toEqual(index); }
      finally { cold.wipe(); }
      h.resources.cancel(); expect(() => vault.open(META.anchor, 'anything')).toThrow();
    } finally { await h.close(); }
  });

  it.each(['lost', 'changed', 'malformed'] as const)('refuses a %s protected key despite a still-usable cached vault', async mode => {
    const h = await harness(), cached = createMetaVault(await h.keyStore.get(metaKeyName), null);
    try {
      if (mode === 'lost') await h.keyStore.delete(metaKeyName);
      else await h.keyStore.put(metaKeyName, new Uint8Array(mode === 'malformed' ? 31 : 32).fill(9));
      expect(cached.open(META.anchor, (await h.store.meta(META.anchor))!)).toBe(h.seed.anchor);
      const commit = vi.spyOn(h.store, 'commit'); await expect(openDeviceSetupSourceVault(h.args)).rejects.toThrow(); expect(commit).not.toHaveBeenCalled();
    } finally { cached.wipe(); await h.close(); }
  });

  it.each([META.anchor, META.familyId, META.records])('refuses changed actual %s metadata instead of using the older session seed', async name => {
    const h = await harness();
    try {
      await h.store.commit({ meta: await sealedMeta(h.keyStore, { [name]: name === META.records ? '[]' : '00'.repeat(name === META.anchor ? 32 : 16) }) });
      await expect(openDeviceSetupSourceVault(h.args)).rejects.toThrow();
    } finally { await h.close(); }
  });

  it('owns the session seed before provider callbacks can replace it', async () => {
    const h = await harness(), get = h.keyStore.get.bind(h.keyStore);
    try {
      vi.spyOn(h.keyStore, 'get').mockImplementation(name => { h.seed.records = '[]'; return get(name); });
      await expect(openDeviceSetupSourceVault(h.args)).resolves.toBeDefined(); expect(h.seed.records).toBe('[]');
    } finally { await h.close(); }
  });

  it('admits complete stored chain text larger than a journal entry, charging it to the shared budget', async () => {
    const h = await harness();
    try {
      h.seed.records = JSON.stringify(Array(100).fill(wireJson(f.recordEvents[0]!)));
      expect(h.seed.records.length).toBeGreaterThan(65536);
      await h.store.commit({ meta: await sealedMeta(h.keyStore, { [META.records]: h.seed.records }) });
      await expect(openDeviceSetupSourceVault(h.args)).resolves.toBeDefined();
    } finally { await h.close(); }
  });

  it('refuses oversized sealed chain text before decoding it, and shares protected-key accounting', async () => {
    const h = await harness();
    try {
      const meta = h.store.meta.bind(h.store);
      vi.spyOn(h.store, 'meta').mockImplementation(name => name === META.records
        ? Promise.resolve('m1:' + 'A'.repeat(4 * Math.ceil((DEVICE_SETUP_OPEN_MAX_BYTES + 28) / 3) + 1)) : meta(name));
      await expect(openDeviceSetupSourceVault(h.args)).rejects.toMatchObject({ reason: 'scope-too-large' });
    } finally { await h.close(); }
    const exhausted = await harness();
    try {
      exhausted.reads.charge(DEVICE_SETUP_OPEN_MAX_BYTES - 31); const read = vi.spyOn(exhausted.store, 'meta');
      await expect(openDeviceSetupSourceVault(exhausted.args)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(read).not.toHaveBeenCalled();
    } finally { await exhausted.close(); }
  });

  it('intrinsically copies and clears protected arrays before validating their actual owned length', async () => {
    for (const valid of [false, true]) {
      const h = await harness(), raw = valid ? (await h.keyStore.get(metaKeyName))! : new Uint8Array(31).fill(8);
      const fill = vi.fn(), slice = vi.fn(() => new Uint8Array(32));
      Object.defineProperties(raw, { length: { value: valid ? 31 : 32 }, fill: { value: fill }, slice: { value: slice } });
      try {
        vi.spyOn(h.keyStore, 'get').mockResolvedValue(raw);
        if (valid) await expect(openDeviceSetupSourceVault(h.args)).resolves.toBeDefined();
        else await expect(openDeviceSetupSourceVault(h.args)).rejects.toThrow();
        expect([...raw].every(byte => byte === 0)).toBe(true); expect(fill).not.toHaveBeenCalled(); expect(slice).not.toHaveBeenCalled();
      } finally { await h.close(); }
    }
  });

  it('retains the native writer until a delayed protected provider physically settles after cancellation', async () => {
    const h = await harness(), locks = inProcessLocks(), entered = deferred<void>(), physical = deferred<Uint8Array>();
    const raw = (await h.keyStore.get(metaKeyName))!, get = vi.spyOn(h.keyStore, 'get').mockImplementation(() => { entered.resolve(); return physical.promise; });
    let settled = false, nextEntered = false;
    const first = locks.withLock('actual-source-writer', async () => {
      try { return await openDeviceSetupSourceVault(h.args); }
      finally { h.resources.cancel(); await h.reads.drain(); }
    });
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' }); void first.finally(() => { settled = true; }).catch(() => {});
    await entered.promise; h.logical.cancel(); const next = locks.withLock('actual-source-writer', async () => { nextEntered = true; });
    try {
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false); expect(raw.some(byte => byte !== 0)).toBe(true);
    } finally { physical.resolve(raw); await rejected; await next; get.mockRestore(); }
    expect([...raw].every(byte => byte === 0)).toBe(true); await h.close();
  });

  it('fences protected and raw Store method getters before dispatch', async () => {
    for (const port of ['protected', 'store'] as const) {
      const h = await harness(), method = vi.fn(async () => null);
      try {
        Object.defineProperty(port === 'protected' ? h.keyStore : h.store, port === 'protected' ? 'get' : 'meta',
          { configurable: true, get() { h.logical.cancel(); return method; } });
        await expect(openDeviceSetupSourceVault(h.args)).rejects.toMatchObject({ name: 'AbortError' }); expect(method).not.toHaveBeenCalled();
      } finally { await h.close(); }
    }
  });

  it.each(['getter', 'callback', 'short', 'owned'] as const)('guards sealing RNG %s reentry and owns its entropy', async mode => {
    const h = await harness();
    try {
      const vault = await openDeviceSetupSourceVault(h.args), raw = new Uint8Array(mode === 'short' ? 11 : 12).fill(4);
      const method = vi.fn(() => { if (mode === 'callback') h.logical.cancel(); return raw; });
      Object.defineProperty(h.rng, 'bytes', { configurable: true, get() { if (mode === 'getter') h.logical.cancel(); return method; } });
      if (mode === 'owned') expect(vault.open(META.anchor, vault.seal(META.anchor, h.seed.anchor))).toBe(h.seed.anchor);
      else expect(() => vault.seal(META.anchor, h.seed.anchor)).toThrow();
      if (mode === 'getter') expect(method).not.toHaveBeenCalled(); else expect([...raw].every(byte => byte === 0)).toBe(true);
    } finally { await h.close(); }
  });

  it('uses intrinsic entropy sizes and clearing despite provider length/slice/fill overrides', async () => {
    for (const valid of [false, true]) {
      const h = await harness();
      try {
        const vault = await openDeviceSetupSourceVault(h.args), raw = new Uint8Array(valid ? 12 : 11).fill(3), fill = vi.fn(), slice = vi.fn();
        Object.defineProperties(raw, { length: { value: valid ? 11 : 12 }, fill: { value: fill }, slice: { value: slice } });
        vi.spyOn(h.rng, 'bytes').mockReturnValue(raw);
        if (valid) expect(vault.open(META.anchor, vault.seal(META.anchor, h.seed.anchor))).toBe(h.seed.anchor);
        else expect(() => vault.seal(META.anchor, h.seed.anchor)).toThrow();
        expect([...raw].every(byte => byte === 0)).toBe(true); expect(fill).not.toHaveBeenCalled(); expect(slice).not.toHaveBeenCalled();
      } finally { await h.close(); }
    }
  });
});
