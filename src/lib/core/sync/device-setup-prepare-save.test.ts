import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex } from '../bytes';
import { trustStored, type VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { parseWire, wireJson } from '../events/wire';
import { loadKeyRing, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import { rebuild, type Snapshot } from '../pipeline/rebuild';
import type { SaveRequest, SessionInternals } from '../pipeline/save';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { prepareDeviceSetupSave } from './device-setup-prepare-save';
import { DEVICE_SETUP_OPEN_MAX_BYTES } from './device-setup-metadata';
import { DeviceSetupReads } from './device-setup-store';
import type { SessionWorkGuard } from './session-work-guard';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function harness() {
  const s = scenario(); s.standardFamily();
  const store = memoryStore(), keyStore = memoryKeyStore(), logical = new OpeningScope(), resources = new OpeningScope();
  const reads = new DeviceSetupReads(store, logical, () => {}), person = s.fx.people.mum.pubkey, device = s.fx.devices.mumPhone;
  await store.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === device.pubkey, storedAt: 100 })) } });
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  const snapshot = (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: person, familyId: s.fx.familyId,
    keys: async () => ({ keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex }), caches: { verify: new Set(), open: new Map() } }))!;
  const source: SessionInternals = {
    store, device, clock: fixedClock(1800000000), rng: insecureSeededRng('setup-save'), writable: true, snapshot: () => snapshot, mode: () => 2,
    writeTier(owner, name) {
      const vault = Object.values(s.fx.vaults).find(value => value.owner === owner), tier = vault?.tiers[name];
      if (!vault || !tier) return null; const epoch = epochId(1, vault.root), key = s.fx.keyFor(tier, epoch);
      return key ? { tierId: tier, epochId: epoch, key } : null;
    },
    candidate: vi.fn(async () => { throw Error('unguarded candidate must not run'); }),
    ownDeletedCounters: vi.fn(async () => { throw Error('unguarded deleted read must not run'); }),
  };
  const candidate = vi.fn(async (extra: readonly VerifiedEvent[], guard: SessionWorkGuard): Promise<Snapshot | null> => {
    const rows = await guard.trackRead(() => store.readAll()); guard.assertCurrent();
    let ring: Awaited<ReturnType<typeof loadKeyRing>> | null = null;
    try {
      ring = await guard.scope.wait(() => loadKeyRing({ records: [snapshot.ledger.record], record: snapshot.ledger.record, vaultConfigs: foldedConfigs(snapshot), recipientPerson: person,
        keyStore: { get: name => guard.trackRead(() => { const method = keyStore.get; guard.assertCurrent(); return method.call(keyStore, name); }),
          put: async () => { throw Error('candidate put'); }, delete: async () => { throw Error('candidate delete'); } }, signal: guard.scope.signal }), value => value.close());
      guard.assertCurrent();
      return await rebuild({ removals: [], events: [...rows.events.map(row => trustStored(parseWire(row.wire))!), ...extra], seedRecords: s.fx.recordEvents,
        anchor: person, familyId: s.fx.familyId, keys: async () => ring!, caches: guard.caches! });
    } finally { ring?.close(); }
  });
  const target = newDeviceKey(insecureSeededRng('new-setup-target'));
  const request: SaveRequest = { vaultOwner: person, tierName: 'family', content: { type: 'device', item: deviceItemId(target.pubkey), op: 'create',
    set: { device: target.pubkey, label: 'New device', platform: 'web' } } };
  const args = { requests: [request], source, rawStore: store, reads, resources, check: () => logical.check(), candidate };
  cleanups.push(async () => { logical.cancel(); resources.cancel(); await reads.drain(); await store.close(); });
  return { s, store, keyStore, logical, resources, reads, source, snapshot, target, request, args };
}

describe('guarded canonical source setup save preparation', () => {
  it('prepares an actual accepted ordinary binding, counters and outbox without committing or changing the source', async () => {
    const h = await harness(), before = await h.store.readAll(), secret = new Uint8Array(h.source.device.secretKey), commit = vi.spyOn(h.store, 'commit');
    const prepared = await prepareDeviceSetupSave(h.args); expect(prepared.ok).toBe(true); if (!prepared.ok) return;
    expect(commit).not.toHaveBeenCalled(); expect(await h.store.readAll()).toEqual(before);
    expect(prepared.snapshot.ledger.devices.get(h.target.pubkey)).toMatchObject({ person: h.s.fx.people.mum.pubkey, bindingFactId: prepared.events[0]!.id });
    expect(prepared.snapshot.model.acceptedFactIds.has(prepared.events[0]!.id)).toBe(true);
    expect(prepared.write.events?.put).toHaveLength(1); expect(prepared.write.outbox?.put).toHaveLength(1);
    expect(Object.keys(prepared.write.meta!).sort()).toEqual([META.counter, META.highWater].sort());
    expect(h.source.candidate).not.toHaveBeenCalled(); expect(h.source.ownDeletedCounters).not.toHaveBeenCalled();
    h.resources.cancel(); expect(h.source.device.secretKey).toEqual(secret); secret.fill(0);
  });

  it('owns exact requests before a synchronous provider can replace the proposed device binding', async () => {
    const h = await harness(), clock = h.source.clock.nowSeconds;
    vi.spyOn(h.source.clock, 'nowSeconds').mockImplementation(() => { h.request.content.set!.device = h.s.fx.devices.dadPhone.pubkey; return clock(); });
    const prepared = await prepareDeviceSetupSave(h.args); expect(prepared.ok).toBe(true); if (!prepared.ok) return;
    expect(prepared.snapshot.ledger.devices.get(h.target.pubkey)?.bindingFactId).toBe(prepared.events[0]!.id);
  });

  it.each(['device', 'writeTier', 'clock', 'rng'] as const)('fences the synchronous %s getter before invoking its callback', async port => {
    const h = await harness(), callback = vi.fn();
    const value = port === 'device' ? h.source.device : port === 'writeTier' ? callback : port === 'clock' ? { nowSeconds: callback } : { bytes: callback };
    Object.defineProperty(h.source, port, { configurable: true, get() { h.logical.cancel(); return value; } });
    await expect(prepareDeviceSetupSave(h.args)).rejects.toMatchObject({ name: 'AbortError' }); expect(callback).not.toHaveBeenCalled();
  });

  it.each(['writeTier', 'clock', 'rng'] as const)('retires after %s callback cancellation, clearing returned owned keys/entropy', async port => {
    const h = await harness(); let returned: Uint8Array | null = null;
    if (port === 'writeTier') {
      const method = h.source.writeTier.bind(h.source);
      vi.spyOn(h.source, 'writeTier').mockImplementation((...args) => { const value = method(...args); returned = value!.key; h.logical.cancel(); return value; });
    } else if (port === 'clock') vi.spyOn(h.source.clock, 'nowSeconds').mockImplementation(() => { h.logical.cancel(); return 1800000000; });
    else vi.spyOn(h.source.rng, 'bytes').mockImplementation(size => { returned = new Uint8Array(size).fill(8); h.logical.cancel(); return returned; });
    await expect(prepareDeviceSetupSave(h.args)).rejects.toMatchObject({ name: 'AbortError' });
    if (returned) expect([...(returned as Uint8Array)].every(byte => byte === 0)).toBe(true);
  });

  it('fences an actual raw Store method getter below the preparation facade', async () => {
    const h = await harness(), method = vi.fn(async () => '0');
    Object.defineProperty(h.store, 'meta', { configurable: true, get() { h.logical.cancel(); return method; } });
    await expect(prepareDeviceSetupSave(h.args)).rejects.toMatchObject({ name: 'AbortError' }); expect(method).not.toHaveBeenCalled();
  });

  it('refuses oversized raw counter text before encoding it or dispatching another provider', async () => {
    const h = await harness(), oversized = '0'.repeat(DEVICE_SETUP_OPEN_MAX_BYTES + 1), encode = TextEncoder.prototype.encode;
    let oversizedEncoded = false;
    vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (this: TextEncoder, input) {
      if (input === oversized) oversizedEncoded = true; return encode.call(this, input);
    });
    const meta = vi.spyOn(h.store, 'meta').mockResolvedValue(oversized), all = vi.spyOn(h.store, 'readAll');
    await expect(prepareDeviceSetupSave(h.args)).rejects.toMatchObject({ reason: 'scope-too-large' });
    expect(oversizedEncoded).toBe(false); expect(meta).toHaveBeenCalledTimes(1); expect(all).not.toHaveBeenCalled();
  });

  it('shares the same read limit with actual nested candidate protected reads and dispatches no excess provider', async () => {
    const h = await harness(); for (let offset = 0; offset < 8186; offset++) await h.reads.read(() => null);
    const get = vi.spyOn(h.keyStore, 'get');
    await expect(prepareDeviceSetupSave(h.args)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(h.args.candidate).toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
  });

  it('retains the first actual protected provider rejection through the ordinary loader tolerant path', async () => {
    const h = await harness(), error = Error('actual protected provider failure'), get = vi.spyOn(h.keyStore, 'get').mockRejectedValue(error);
    const commit = vi.spyOn(h.store, 'commit');
    await expect(prepareDeviceSetupSave(h.args)).rejects.toBe(error); expect(get).toHaveBeenCalledTimes(1); expect(commit).not.toHaveBeenCalled();
  });

  it('intrinsically admits and wipes actual candidate provider bytes before ordinary tolerant loading', async () => {
    const h = await harness(), raw = new Uint8Array(DEVICE_SETUP_OPEN_MAX_BYTES + 1).fill(32), get = h.keyStore.get.bind(h.keyStore);
    Uint8Array.prototype.set.call(raw, fromHex(h.s.fx.vaults.mum.root, 32));
    Object.defineProperties(raw, { length: { value: 32 }, slice: { value: () => fromHex(h.s.fx.vaults.mum.root, 32) }, fill: { value: () => raw } });
    let provided = false, failure: unknown;
    vi.spyOn(h.keyStore, 'get').mockImplementation(name => {
      if (name === rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root))) { provided = true; return Promise.resolve(raw); }
      return get(name);
    });
    try { await prepareDeviceSetupSave(h.args); } catch (error) { failure = error; }
    expect(provided).toBe(true); expect(failure).toMatchObject({ reason: 'scope-too-large' });
    expect(Uint8Array.prototype.every.call(raw, (byte: number) => byte === 0)).toBe(true);
  });

  it('prepares with a valid actual root despite misleading provider properties and wipes the provider intrinsically', async () => {
    const h = await harness(), raw = fromHex(h.s.fx.vaults.mum.root, 32), get = h.keyStore.get.bind(h.keyStore), slice = vi.fn(() => new Uint8Array(32));
    Object.defineProperties(raw, { length: { value: 0 }, slice: { value: slice }, fill: { value: () => raw } });
    let provided = false;
    vi.spyOn(h.keyStore, 'get').mockImplementation(name => {
      if (name === rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root))) { provided = true; return Promise.resolve(raw); }
      return get(name);
    });
    const prepared = await prepareDeviceSetupSave(h.args);
    expect(provided).toBe(true); expect(prepared.ok).toBe(true); expect(slice).not.toHaveBeenCalled();
    expect(Uint8Array.prototype.every.call(raw, (byte: number) => byte === 0)).toBe(true);
  });

  it('holds actual writer ownership through a delayed candidate protected read after logical cancellation', async () => {
    const h = await harness(), locks = inProcessLocks(), entered = deferred<void>(), physical = deferred<Uint8Array | null>();
    const raw = new Uint8Array(32).fill(7); let settled = false, nextEntered = false;
    vi.spyOn(h.keyStore, 'get').mockImplementation(() => { entered.resolve(); return physical.promise; });
    const first = locks.withLock('actual-setup-writer', async () => {
      try { return await prepareDeviceSetupSave(h.args); } finally { h.resources.cancel(); await h.reads.drain(); }
    });
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' }); void first.finally(() => { settled = true; }).catch(() => {});
    await entered.promise; h.logical.cancel(); const next = locks.withLock('actual-setup-writer', async () => { nextEntered = true; });
    try { await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false); }
    finally { physical.resolve(raw); await rejected; await next; }
    expect([...raw].every(byte => byte === 0)).toBe(true);
  });

  it('rejects blobs and unrelated request kinds before invoking any provider', async () => {
    const h = await harness(), read = vi.spyOn(h.store, 'meta');
    await expect(prepareDeviceSetupSave({ ...h.args, requests: [{ ...h.request, blobs: [] }] })).rejects.toThrow();
    await expect(prepareDeviceSetupSave({ ...h.args, requests: [{ ...h.request, content: { type: 'entry', item: '22'.repeat(16), op: 'create', set: {} } }] })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});
