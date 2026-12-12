import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { openIdbStore } from '../../platform/idb/idb-store';
import { fromUtf8, utf8 } from '../bytes';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, DEVICE_SETUP_PROOF_META_PREFIX } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import type { Store, StoreTestHooks } from '../store/store';
import { createDeviceSetupMetadata, DEVICE_SETUP_OPEN_MAX_BYTES } from './device-setup-metadata';
import { DeviceSetupReads, loadDeviceSetupMetadata, prepareDeviceSetupMetadataWrite } from './device-setup-store';

const f = makeFixtureFamily(), device = f.devices.mumPhone, person = f.people.mum.pubkey, ID = '11'.repeat(16), REV = '22'.repeat(32);
function harness(store: Store = memoryStore()) {
  const scope = new OpeningScope(), vault = createMetaVault(new Uint8Array(32).fill(7), insecureSeededRng('setup-store'));
  const codec = createDeviceSetupMetadata({ device, person, scope, vault, check: () => {} }), reads = new DeviceSetupReads(store, scope, () => {});
  return { store, scope, vault, codec, reads, async close() { scope.cancel(); await reads.drain(); vault.wipe(); await store.close(); } };
}
function linked(h: ReturnType<typeof harness>, text = 'original signed camera chain') {
  const encoded = h.codec.sealProof(ID, 'source', 'chain', REV, utf8(text));
  const journal = h.codec.captureJournal(ID, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey,
    ceremony: ID, role: 'source', proofs: [encoded.proof], state: { phase: 'issued', sequence: 1 } });
  const index = h.codec.captureIndex({ ...h.codec.emptyIndex(), sequence: 1, highWater: 100, entries: [{ id: ID, role: 'source' }] });
  return { journal, index, meta: { [DEVICE_SETUP_INDEX_META_NAME]: h.codec.sealIndex(index),
    [h.codec.journalName(ID, 'source')]: h.codec.sealJournal(ID, 'source', journal), ...encoded.meta } };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }

for (const native of [false, true]) describe(native ? 'native setup metadata storage' : 'memory setup metadata storage', () => {
  it('prepares a complete owned write without persistence, and the actual cold loader admits its exact state', async () => {
    const factory = new IDBFactory(), h = harness(native ? await openIdbStore({ factory, devicePubkey: device.pubkey }) : memoryStore());
    try {
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), fixture = linked(h, 'original signed proof '.repeat(4000));
      const commit = vi.spyOn(h.store, 'commit'), plan = prepareDeviceSetupMetadataWrite({ loaded, index: fixture.index, journals: [fixture.journal], meta: fixture.meta, reads: h.reads, codec: h.codec });
      expect(commit).not.toHaveBeenCalled(); expect(Object.isFrozen(plan.meta)).toBe(true); expect(plan.openedBytes).toBeLessThan(DEVICE_SETUP_OPEN_MAX_BYTES);
      await h.store.commit({ meta: { ...plan.meta } }); commit.mockRestore();
      if (native) await h.store.close();
      const cold = harness(native ? await openIdbStore({ factory, devicePubkey: device.pubkey }) : h.store);
      try {
        const result = await loadDeviceSetupMetadata(cold.reads, cold.codec);
        expect(result.index).toEqual(fixture.index); expect(result.journals[0]!.journal).toEqual(fixture.journal);
        expect(fromUtf8(result.journals[0]!.proofs.get('chain')!)).toBe('original signed proof '.repeat(4000));
      } finally { cold.scope.cancel(); await cold.reads.drain(); cold.vault.wipe(); if (native) await cold.store.close(); }
    } finally { await h.close(); }
  });

  it('loads complete linked actual AEAD state, preserving exact proof bytes and empty-index counters', async () => {
    const factory = new IDBFactory(), hooks: StoreTestHooks = {};
    const h = harness(native ? await openIdbStore({ factory, devicePubkey: device.pubkey, hooks }) : memoryStore(hooks));
    try {
      expect(await loadDeviceSetupMetadata(h.reads, h.codec)).toEqual({ index: h.codec.emptyIndex(), journals: [] });
      const fixture = linked(h, 'original 🦉 '.repeat(9000)); await h.store.commit({ meta: fixture.meta });
      const payloadReads = (['readAll', 'events', 'parked', 'outbox', 'blob', 'drafts'] as const).map(method => vi.spyOn(h.store, method).mockImplementation(() => { throw Error('unexpected payload read'); }));
      try {
        const result = await loadDeviceSetupMetadata(h.reads, h.codec);
        expect(result.index).toEqual(fixture.index); expect(result.journals[0]!.journal).toEqual(fixture.journal);
        expect(fromUtf8(result.journals[0]!.proofs.get('chain')!)).toBe('original 🦉 '.repeat(9000));
        expect(payloadReads.every(spy => spy.mock.calls.length === 0)).toBe(true);
        h.scope.cancel(); expect(result.journals[0]!.proofs.get('chain')!.every(byte => byte === 0)).toBe(true);
      } finally { payloadReads.forEach(spy => spy.mockRestore()); }
      const fresh = harness(h.store);
      try {
        const names = await fresh.store.metaNames('device-setup:', 8192);
        await fresh.store.commit({ meta: { ...Object.fromEntries(names.names.map(name => [name, null])),
          [DEVICE_SETUP_INDEX_META_NAME]: fresh.codec.sealIndex({ ...fixture.index, entries: [] }) } });
        expect((await loadDeviceSetupMetadata(fresh.reads, fresh.codec)).index).toEqual({ ...fixture.index, entries: [] });
      } finally { fresh.scope.cancel(); fresh.vault.wipe(); }
    } finally { await h.close(); }
  });

  it('rolls index, journal and all proof chunks back together on actual transaction failure', async () => {
    const hooks: StoreTestHooks = {}, factory = new IDBFactory();
    const h = harness(native ? await openIdbStore({ factory, devicePubkey: device.pubkey, hooks }) : memoryStore(hooks));
    try {
      const fixture = linked(h); hooks.beforeComplete = () => { throw Error('atomic abort'); };
      await expect(h.store.commit({ meta: fixture.meta })).rejects.toThrow('atomic abort');
      expect(await loadDeviceSetupMetadata(h.reads, h.codec)).toEqual({ index: h.codec.emptyIndex(), journals: [] });
      delete hooks.beforeComplete; await h.store.commit({ meta: fixture.meta });
      if (native) {
        await h.store.close(); const reopened = harness(await openIdbStore({ factory, devicePubkey: device.pubkey }));
        try { expect((await loadDeviceSetupMetadata(reopened.reads, reopened.codec)).index).toEqual(fixture.index); } finally { await reopened.close(); }
      } else expect((await loadDeviceSetupMetadata(h.reads, h.codec)).index).toEqual(fixture.index);
    } finally { await h.close(); }
  });

  it('refuses missing/orphan/unsupported links before reading favorable proof contents', async () => {
    for (const mutation of ['index-missing', 'journal-missing', 'chunk-missing', 'orphan-proof', 'orphan-journal', 'future'] as const) {
      const h = harness(native ? await openIdbStore({ factory: new IDBFactory(), devicePubkey: device.pubkey }) : memoryStore());
      try {
        const fixture = linked(h), journalName = h.codec.journalName(ID, 'source');
        const chunkName = Object.keys(fixture.meta).find(name => name.startsWith(DEVICE_SETUP_PROOF_META_PREFIX))!;
        const meta: Record<string, string | null> = { ...fixture.meta };
        if (mutation === 'index-missing') meta[DEVICE_SETUP_INDEX_META_NAME] = null;
        if (mutation === 'journal-missing') meta[journalName] = null;
        if (mutation === 'chunk-missing') meta[chunkName] = null;
        if (mutation === 'orphan-proof') meta[DEVICE_SETUP_PROOF_META_PREFIX + 'ff'.repeat(32)] = 'opaque orphan';
        if (mutation === 'orphan-journal') meta[DEVICE_SETUP_JOURNAL_META_PREFIX + 'ff'.repeat(32)] = 'opaque orphan';
        if (mutation === 'future') meta['device-setup:p2:' + 'ff'.repeat(32)] = 'future';
        await h.store.commit({ meta });
        const opens = vi.spyOn(h.vault, 'open');
        await expect(loadDeviceSetupMetadata(h.reads, h.codec)).rejects.toThrow();
        expect(opens.mock.calls.every(([name]) => !name.startsWith(DEVICE_SETUP_PROOF_META_PREFIX))).toBe(true);
      } finally { await h.close(); }
    }
  });
});

describe('whole proposed setup storage state', () => {
  it('refuses changed descriptors that retain chunk names but contradict their stored headers', async () => {
    const h = harness();
    try {
      const fixture = linked(h, 'a'); await h.store.commit({ meta: fixture.meta });
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec);
      const changed = h.codec.captureJournal(ID, 'source', { ...fixture.journal,
        proofs: [{ ...fixture.journal.proofs[0]!, bytes: 2 }] });
      const name = h.codec.journalName(ID, 'source');
      expect(() => prepareDeviceSetupMetadataWrite({ loaded, index: fixture.index, journals: [changed],
        meta: { [name]: h.codec.sealJournal(ID, 'source', changed) }, reads: h.reads, codec: h.codec })).toThrow();
    } finally { await h.close(); }
  });

  it('does not report a changed sequence or spent phase while retaining old index/journal ciphertext', async () => {
    const h = harness();
    try {
      const fixture = linked(h); await h.store.commit({ meta: fixture.meta }); const loaded = await loadDeviceSetupMetadata(h.reads, h.codec);
      const changed = { ...fixture.journal, state: { ...fixture.journal.state, phase: 'bound' } }, index = { ...fixture.index, sequence: 2 };
      const run = (nextIndex = fixture.index, journals = [fixture.journal], meta: Record<string, string | null> = {}) =>
        prepareDeviceSetupMetadataWrite({ loaded, index: nextIndex, journals, meta, reads: h.reads, codec: h.codec });
      expect(() => run(index)).toThrow(); expect(() => run(fixture.index, [changed])).toThrow();
      expect(() => run(index, [fixture.journal], { [DEVICE_SETUP_INDEX_META_NAME]: fixture.meta[DEVICE_SETUP_INDEX_META_NAME]! })).toThrow();
      expect(() => run(fixture.index, [changed], { [h.codec.journalName(ID, 'source')]: fixture.meta[h.codec.journalName(ID, 'source')]! })).toThrow();
      const valid = run(index, [changed], { [DEVICE_SETUP_INDEX_META_NAME]: h.codec.sealIndex(index), [h.codec.journalName(ID, 'source')]: h.codec.sealJournal(ID, 'source', changed) });
      await h.store.commit({ meta: { ...valid.meta } });
      const cold = harness(h.store);
      try { expect((await loadDeviceSetupMetadata(cold.reads, cold.codec)).journals[0]!.journal.state.phase).toBe('bound'); }
      finally { cold.scope.cancel(); await cold.reads.drain(); cold.vault.wipe(); }
    } finally { await h.close(); }
  });

  it('rejects missing/orphan future links and in-place proof replacement before favorable writes', async () => {
    const h = harness();
    try {
      const fixture = linked(h); await h.store.commit({ meta: fixture.meta }); const loaded = await loadDeviceSetupMetadata(h.reads, h.codec);
      const name = Object.keys(fixture.meta).find(name => name.startsWith(DEVICE_SETUP_PROOF_META_PREFIX))!, orphan = DEVICE_SETUP_PROOF_META_PREFIX + 'ff'.repeat(32);
      const opens = vi.spyOn(h.vault, 'open');
      for (const meta of [{ [name]: null }, { [orphan]: 'opaque' }]) {
        expect(() => prepareDeviceSetupMetadataWrite({ loaded, index: fixture.index, journals: [fixture.journal], meta, reads: h.reads, codec: h.codec })).toThrow();
        expect(opens).not.toHaveBeenCalled();
      }
      expect(() => prepareDeviceSetupMetadataWrite({ loaded, index: fixture.index, journals: [fixture.journal], meta: { [name]: fixture.meta[name]! }, reads: h.reads, codec: h.codec })).toThrow();
      opens.mockRestore();
    } finally { await h.close(); }
  });

  it('requires the exact loader/read-owner/codec provenance and cannot reset accounting with copied input', async () => {
    const h = harness();
    try {
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), fixture = linked(h);
      const args = { loaded, index: fixture.index, journals: [fixture.journal], meta: fixture.meta, reads: h.reads, codec: h.codec };
      expect(() => prepareDeviceSetupMetadataWrite({ ...args, loaded: { ...loaded } })).toThrow();
      expect(() => prepareDeviceSetupMetadataWrite({ ...args, reads: new DeviceSetupReads(h.store, h.scope, () => {}) })).toThrow();
      expect(() => prepareDeviceSetupMetadataWrite({ ...args, codec: { ...h.codec } })).toThrow();
    } finally { await h.close(); }
  });

  it('captures proposed DTOs and exact mutation values before vault callbacks can change them', async () => {
    const h = harness();
    try {
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), fixture = linked(h), original = { ...fixture.meta };
      const proposed = { ...fixture.journal, state: { ...fixture.journal.state } }, open = h.vault.open.bind(h.vault);
      vi.spyOn(h.vault, 'open').mockImplementation((name, stored) => {
        proposed.state.phase = 'bound'; fixture.meta[h.codec.journalName(ID, 'source')] = 'changed'; return open(name, stored);
      });
      const plan = prepareDeviceSetupMetadataWrite({ loaded, index: fixture.index, journals: [proposed], meta: fixture.meta, reads: h.reads, codec: h.codec });
      expect(plan.meta).toEqual(original); expect(proposed.state.phase).toBe('bound'); vi.restoreAllMocks();
      await h.store.commit({ meta: { ...plan.meta } });
      const cold = harness(h.store);
      try { expect((await loadDeviceSetupMetadata(cold.reads, cold.codec)).journals[0]!.journal.state.phase).toBe('issued'); }
      finally { cold.scope.cancel(); await cold.reads.drain(); cold.vault.wipe(); }
    } finally { await h.close(); }
  });

  it('checks whole newly addressed proofs before any metadata prefix can persist', async () => {
    const h = harness();
    try {
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), fixture = linked(h, 'a'), proof = fixture.journal.proofs[0]!;
      const name = h.codec.proofName(ID, 'source', proof, 0), body = JSON.parse(h.vault.open(name, fixture.meta[name]!));
      fixture.meta[name] = h.vault.seal(name, JSON.stringify({ ...body, data: 'eA==' }));
      // Header/context and byte length are intact; only the whole digest detects this change.
      const commit = vi.spyOn(h.store, 'commit');
      expect(() => prepareDeviceSetupMetadataWrite({ loaded, index: fixture.index, journals: [fixture.journal], meta: fixture.meta, reads: h.reads, codec: h.codec })).toThrow();
      expect(commit).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('retains empty-index issuance/highwater after complete atomic journal/proof deletion', async () => {
    const h = harness();
    try {
      const fixture = linked(h); await h.store.commit({ meta: fixture.meta }); const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), index = { ...fixture.index, entries: [] };
      const meta = Object.fromEntries(Object.keys(fixture.meta).map(name => [name, null as string | null])); meta[DEVICE_SETUP_INDEX_META_NAME] = h.codec.sealIndex(index);
      const plan = prepareDeviceSetupMetadataWrite({ loaded, index, journals: [], meta, reads: h.reads, codec: h.codec });
      await h.store.commit({ meta: { ...plan.meta } }); const cold = harness(h.store);
      try { expect((await loadDeviceSetupMetadata(cold.reads, cold.codec)).index).toEqual(index); }
      finally { cold.scope.cancel(); await cold.reads.drain(); cold.vault.wipe(); }
    } finally { await h.close(); }
  });

  for (const overhead of [0, 20000]) it(`includes future names and actual pre-namespace context (${overhead} bytes) in the eight-MiB budget`, async () => {
    const h = harness();
    try {
      h.reads.charge(overhead);
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), encoded = h.codec.sealProof(ID, 'source', 'chain', REV, new Uint8Array(6_200_000).fill(3));
      const index = h.codec.captureIndex({ ...h.codec.emptyIndex(), sequence: 1, highWater: 100, entries: [{ id: ID, role: 'source' }] });
      let journal = h.codec.captureJournal(ID, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey,
        ceremony: ID, role: 'source', proofs: [encoded.proof], state: { phase: 'issued', padding: '' } });
      const name = h.codec.journalName(ID, 'source'), meta = { ...encoded.meta, [DEVICE_SETUP_INDEX_META_NAME]: h.codec.sealIndex(index), [name]: h.codec.sealJournal(ID, 'source', journal) };
      const plaintext = Object.entries(meta).reduce((sum, [key, value]) => sum + utf8(h.vault.open(key, value)).length, 0);
      const padding = DEVICE_SETUP_OPEN_MAX_BYTES - overhead - 5000 - plaintext;
      expect(padding).toBeGreaterThan(0); expect(padding).toBeLessThan(64000);
      journal = h.codec.captureJournal(ID, 'source', { ...journal, state: { ...journal.state, padding: 'x'.repeat(padding) } });
      meta[name] = h.codec.sealJournal(ID, 'source', journal);
      const charge = h.reads.charge, charged: number[] = []; vi.spyOn(h.reads, 'charge').mockImplementation(bytes => { charged.push(bytes); charge(bytes); });
      expect(() => prepareDeviceSetupMetadataWrite({ loaded, index, journals: [journal], meta, reads: h.reads, codec: h.codec })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
      const proposedPlaintext = charged.reduce((sum, bytes) => sum + bytes, 0), names = Object.keys(meta).reduce((sum, name) => sum + utf8(name).length, 0);
      expect(proposedPlaintext + overhead).toBe(DEVICE_SETUP_OPEN_MAX_BYTES - 5000);
      if (overhead) expect(proposedPlaintext + names).toBeLessThan(DEVICE_SETUP_OPEN_MAX_BYTES);
    } finally { await h.close(); }
  });

  it('reserves actual pre-namespace reads when admitting a future cold loader', async () => {
    const h = harness();
    try {
      for (let offset = 0; offset < 8191; offset++) await h.reads.read(() => null);
      const loaded = await loadDeviceSetupMetadata(h.reads, h.codec), index = h.codec.emptyIndex();
      expect(() => prepareDeviceSetupMetadataWrite({ loaded, index, journals: [], meta: { [DEVICE_SETUP_INDEX_META_NAME]: h.codec.sealIndex(index) },
        reads: h.reads, codec: h.codec })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    } finally { await h.close(); }
  });
});

describe('setup physical reads and aggregate bounds', () => {
  it('retains actual delayed provider ownership through cancellation and asynchronous late disposal', async () => {
    const h = harness(), started = deferred<void>(), physical = deferred<Uint8Array>(), cleanup = deferred<void>(), disposing = deferred<void>();
    const bytes = Uint8Array.of(7), start = vi.fn(() => { started.resolve(); return physical.promise; });
    let finished = false, drained = false;
    const result = h.reads.acquire(start, h.scope, async value => { disposing.resolve(); await cleanup.promise; value.fill(0); });
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' }); void result.finally(() => { finished = true; }).catch(() => {});
    await started.promise; h.scope.cancel();
    const drain = h.reads.drain().then(() => { drained = true; });
    await Promise.resolve(); expect(finished).toBe(false); expect(drained).toBe(false);
    physical.resolve(bytes); await disposing.promise; await Promise.resolve(); expect(drained).toBe(false); expect(finished).toBe(false);
    cleanup.resolve(); await rejected; await drain; expect(bytes[0]).toBe(0); await h.close();
  });

  it('adopts protected bytes before cancellation in the successful-value promise handoff interval', async () => {
    let afterRawCheck = false, cancelAfterCheck = false;
    const store = memoryStore(), scope = new OpeningScope();
    const reads = new DeviceSetupReads(store, scope, () => {
      if (cancelAfterCheck) { cancelAfterCheck = false; afterRawCheck = true; queueMicrotask(() => scope.cancel()); }
    });
    const physical = deferred<Uint8Array>(), started = deferred<void>(), bytes = Uint8Array.of(8), dispose = vi.fn((value: Uint8Array) => { value.fill(0); });
    const result = reads.acquire(() => { started.resolve(); return physical.promise; }, scope, dispose);
    await started.promise; cancelAfterCheck = true; physical.resolve(bytes);
    // Cancellation runs after the check that accepted the raw value, before the caller handoff.
    await result; expect(afterRawCheck).toBe(true); expect(scope.signal.aborted).toBe(true);
    await reads.drain(); expect(dispose).toHaveBeenCalledExactlyOnceWith(bytes); expect(bytes[0]).toBe(0);
    expect(() => reads.check()).toThrow(); await store.close();
  });

  it('fences a cancelling native method getter before dispatch', async () => {
    const h = harness(), method = vi.fn(async () => ({ names: [], more: false }));
    Object.defineProperty(h.store, 'metaNames', { configurable: true, get() { h.scope.cancel(); return method; } });
    await expect(h.reads.names()).rejects.toMatchObject({ name: 'AbortError' }); expect(method).not.toHaveBeenCalled(); await h.close();
  });

  it('shares the 8192 read limit across Store and protected operations, without dispatching one extra read', async () => {
    const h = harness(); let dispatched = 0;
    try {
      await h.reads.names();
      for (let index = 1; index < 8192; index++) await h.reads.read(() => { dispatched++; return null; });
      expect(dispatched).toBe(8191);
      expect(() => h.reads.read(() => { dispatched++; return null; })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
      expect(dispatched).toBe(8191);
    } finally { await h.close(); }
  });

  it('charges actual UTF8 plaintext before JSON parsing, and accounts namespace names in the same aggregate budget', async () => {
    const h = harness();
    try {
      const fixture = linked(h), chunkName = Object.keys(fixture.meta).find(name => name.startsWith(DEVICE_SETUP_PROOF_META_PREFIX))!;
      h.reads.charge(DEVICE_SETUP_OPEN_MAX_BYTES);
      const parse = vi.spyOn(JSON, 'parse');
      try {
        expect(() => h.codec.openIndex(fixture.meta[DEVICE_SETUP_INDEX_META_NAME]!, h.reads.charge)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
        expect(parse).not.toHaveBeenCalled();
      } finally { parse.mockRestore(); }
      expect(fixture.meta[chunkName]).toBeDefined();
    } finally { await h.close(); }
    const names = harness();
    try {
      await names.store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: names.codec.sealIndex(names.codec.emptyIndex()) } });
      names.reads.charge(DEVICE_SETUP_OPEN_MAX_BYTES - utf8(DEVICE_SETUP_INDEX_META_NAME).length + 1);
      await expect(names.reads.names()).rejects.toMatchObject({ reason: 'scope-too-large' });
    } finally { await names.close(); }
  });

  it('refuses a truncated namespace before opening any values', async () => {
    const h = harness();
    try {
      vi.spyOn(h.store, 'metaNames').mockResolvedValue({ names: [DEVICE_SETUP_INDEX_META_NAME], more: true });
      const meta = vi.spyOn(h.store, 'meta');
      await expect(loadDeviceSetupMetadata(h.reads, h.codec)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(meta).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });
});
