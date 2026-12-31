import { IDBFactory, IDBKeyRange, IDBDatabase, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { utf8 } from '../core/bytes';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, isSealedMetaName } from '../core/keys/meta-seal';
import { rootFingerprint } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng, type KeyStore } from '../core/ports';
import { dbName, META } from '../core/store/store';
import { wireJson } from '../core/events/wire';
import { captureDeviceSetupChain } from '../core/sync/device-setup-chain';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import * as metadataModule from '../core/sync/device-setup-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata, DEVICE_SETUP_IMAGE_LIMITS } from '../core/sync/device-setup-store';
import { prepareDeviceSetupTargetInstalling } from '../core/sync/device-setup-target-installing';
import { prepareDeviceSetupTargetCompleted } from '../core/sync/device-setup-target-completed';
import { wireBytes, wireDigest } from '../core/sync/record-wrap';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { withDeviceSetupRemovalMaterial } from './device-setup-removal-material';
import { withDeviceSetupRemovalCapture, type DeviceSetupRemovalCapture } from './device-setup-removal-capture';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
type Args = Parameters<typeof withDeviceSetupRemovalCapture>[0];
async function harness(seed?: string) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  if (seed) h.ports.rng = insecureSeededRng(seed);
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const values = new Map<string, Uint8Array>(), handed: Uint8Array[] = [];
  for (const name of ['device', 'signer', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, 'meta']) { const raw = await target.keys.get(name); if (raw) values.set(name, raw); }
  cleanup.push(() => { for (const raw of [...values.values(), ...handed]) raw.fill(0); });
  const get = vi.fn(async (name: string) => { const value = values.get(name); if (!value) return null; const raw = new Uint8Array(value); handed.push(raw); return raw; });
  const source: KeyStore = { get, put: vi.fn(async () => { throw Error('unexpected key put'); }), delete: vi.fn(async () => { throw Error('unexpected key delete'); }) };
  const expected = { profile: target.row.id, reservation: target.row.deviceSetup!, person: target.row.person, device: target.row.device };
  const capture = () => readDeviceSetupRemovalImage({ factory: h.factory, device: target.device.pubkey, check() {} });
  const image = await capture();
  const run = <T>(work: (value: DeviceSetupRemovalCapture) => Promise<T>, overrides: Partial<Omit<Args, 'work'>> = {}) => withDeviceSetupRemovalCapture({ image, source, names: [...values.keys()].sort(), expected, check() {}, work, ...overrides });
  return { h, target, values, handed, get, source, expected, image, capture, run };
}
async function write(h: Awaited<ReturnType<typeof harness>>, stores: string[], edit: (tx: IDBTransaction) => void) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = h.h.factory.open(dbName(h.target.device.pubkey)); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); edit(tx); }); } finally { db.close(); }
}
async function phase(h: Awaited<ReturnType<typeof harness>>, target: 'installing' | 'completed') {
  await withDeviceSetupRemovalMaterial({ source: h.source, names: [...h.values.keys()].sort(), expected: h.expected, check() {}, async work(material) {
    const scope = new OpeningScope(), vault = createMetaVault(material.metaKey!, h.h.ports.rng), reads = new DeviceSetupReads(h.target.store, scope, () => {}), loaded: DeviceSetupStoredMetadata[] = [];
    try {
      const codec = createDeviceSetupMetadata({ device: material.device, person: h.expected.person, vault, scope, check() {} }), original = await loadDeviceSetupMetadata(reads, codec); loaded.push(original);
      const chain = captureDeviceSetupChain(h.h.s.fx.recordEvents.map(wireJson), material.bootstrap.qr.anchor, material.bootstrap.qr.familyId, () => {});
      const frontier = Object.values(h.h.s.fx.vaults).map(vault => ({ vault: vault.vaultId, fp: rootFingerprint(vault.root) })).sort((a, b) => a.vault < b.vault ? -1 : 1), sourceBinding = '55'.repeat(32), recipientBinding = '66'.repeat(32);
      const digest = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', chain.pin.familyId, chain.pin.head, h.expected.person, material.bootstrap.qr.device, sourceBinding, frontier.map(root => [root.vault, root.fp])]));
      // Metadata integrity fixtures deliberately do not supply full frontier authority.
      const installing = prepareDeviceSetupTargetInstalling({ loaded: original, reads, expected: { profile: h.expected.profile, reservation: h.expected.reservation }, basis: { chain, sourceBinding, recipientBinding, frontier, digest }, codec, check() {} });
      await h.target.store.commit({ meta: installing.meta });
      if (target === 'completed') {
        const actual = await loadDeviceSetupMetadata(reads, codec); loaded.push(actual);
        const completed = prepareDeviceSetupTargetCompleted({ loaded: actual, reads, expected: { profile: h.expected.profile, reservation: h.expected.reservation }, ordinary: { chain, recipientBinding, configsDigest: '77'.repeat(32), highWater: '9' }, device: material.device, metaKey: material.metaKey!, rng: h.h.ports.rng, codec, check() {} });
        await h.target.store.commit({ meta: completed.writeMeta });
      }
    } finally { scope.cancel(); await reads.drain(); vault.wipe(); for (const item of loaded) for (const entry of item.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); }
  } }); h.get.mockClear();
}
it('prepares one genuine pending image without native reopening, writes or signer authority', async () => {
  const h = await harness(), digest = deviceSetupRemovalImageDigest(h.image, () => {}), open = vi.spyOn(IDBFactory.prototype, 'open'), transaction = vi.spyOn(IDBDatabase.prototype, 'transaction'), put = vi.spyOn(IDBObjectStore.prototype, 'put'); let retained!: DeviceSetupRemovalCapture;
  await expect(h.run(async value => { retained = value; expect(value.image).toBe(h.image); expect(value.imageSha256).toBe(digest); expect(value.phase.phase).toBe('pending'); expect(value.phase.pending.hello.wire).toBe(h.target.original.wire); value.charge(0); value.check(); return 42; })).resolves.toBe(42);
  expect(open).not.toHaveBeenCalled(); expect(transaction).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(h.source.put).not.toHaveBeenCalled(); expect(h.source.delete).not.toHaveBeenCalled();
  expect(h.get.mock.calls.map(([name]) => name)).toEqual([...h.values.keys()].sort());
  for (const bytes of [...h.handed, retained.material.device.secretKey, retained.material.metaKey!]) expect(bytes.every(byte => byte === 0)).toBe(true);
  expect(retained.check).toThrowError(expect.objectContaining({ reason: 'retired' })); expect(() => retained.charge(0)).toThrow(); expect(Object.isFrozen(retained)).toBe(true);
});
for (const target of ['installing', 'completed'] as const) it('reopens actual sealed ' + target + ' native phase under the same protected material', async () => {
  const h = await harness(); await phase(h, target); const image = await h.capture();
  await expect(h.run(async value => { expect(value.phase.phase).toBe(target); expect(value.image).toBe(image); }, { image })).resolves.toBeUndefined();
});
it('accepts a fully sealed pending native3 revision0 image before hello/outbox staging', async () => {
  const h = await harness(); await write(h, ['events', 'outbox', 'fact-meta'], tx => { tx.objectStore('events').clear(); tx.objectStore('outbox').clear(); tx.objectStore('fact-meta').clear(); tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: 0 }); }); const image = await h.capture();
  expect(image.stores.events).toEqual([]); expect(image.stores.outbox).toEqual([]);
  await expect(h.run(async value => { expect(value.phase.phase).toBe('pending'); expect(value.image.stores['fact-meta']![0]!.value).toEqual({ source: 'state', id: 'revision', value: 0 }); }, { image })).resolves.toBeUndefined();
});
it('rejects a copied native image before any protected source read or callback', async () => {
  const h = await harness(), work = vi.fn(async () => {}); await expect(h.run(work, { image: { ...h.image } })).rejects.toMatchObject({ reason: 'invalid-image' }); expect(h.get).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
});
it('holds a different genuinely captured target image against the actual protected device', async () => {
  const h = await harness(), other = await harness('different-removal-capture'), work = vi.fn(async () => {}); expect(other.image.device).not.toBe(h.image.device);
  await expect(h.run(work, { image: other.image })).rejects.toMatchObject({ reason: 'invalid-context' }); expect(work).not.toHaveBeenCalled();
});
it('requires an actual meta key for a present sealed Store without creating one', async () => {
  const h = await harness(), work = vi.fn(async () => {}); h.values.delete('meta'); await expect(h.run(work)).rejects.toMatchObject({ reason: 'meta-required' }); expect(work).not.toHaveBeenCalled(); expect(h.source.put).not.toHaveBeenCalled();
});
it('consumes the captured image after a later native change without substituting a fresh read', async () => {
  const h = await harness(); await write(h, ['meta'], tx => tx.objectStore('meta').put('m1:changed-after-capture', DEVICE_SETUP_INDEX_META_NAME));
  const open = vi.spyOn(IDBFactory.prototype, 'open'); await expect(h.run(async value => { expect(value.phase.phase).toBe('pending'); expect(value.image).toBe(h.image); })).resolves.toBeUndefined(); expect(open).not.toHaveBeenCalled();
  // This is snapshot integrity only. A later destructive native CAS must compare it.
});
for (const name of [META.anchor, META.counter, META.familyId, META.highWater, META.records, META.mode, META.metaLock]) it('holds unexpected pending ordinary floor ' + name, async () => {
  const h = await harness(), work = vi.fn(async () => {}), vault = createMetaVault(new Uint8Array(h.values.get('meta')!), h.h.ports.rng);
  let value: string; try { value = isSealedMetaName(name) ? vault.seal(name, 'unknown') : 'unknown'; } finally { vault.wipe(); }
  await write(h, ['meta'], tx => tx.objectStore('meta').put(value, name)); const image = await h.capture();
  await expect(h.run(work, { image })).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled();
});
for (const shape of ['corrupt-index', 'orphan-journal'] as const) it('holds actual ' + shape + ' sealed namespace without entering the callback', async () => {
  const h = await harness(), work = vi.fn(async () => {}); await write(h, ['meta'], tx => tx.objectStore('meta').put('m1:unsupported', shape === 'corrupt-index' ? DEVICE_SETUP_INDEX_META_NAME : 'device-setup:i1:' + 'aa'.repeat(32))); const image = await h.capture();
  await expect(h.run(work, { image })).rejects.toBeDefined(); expect(work).not.toHaveBeenCalled(); for (const bytes of h.handed) expect(bytes.every(byte => byte === 0)).toBe(true);
});
it('clears actual joined metadata proof buffers only after their phase callback settles', async () => {
  const h = await harness(), actual = metadataModule.createDeviceSetupMetadata, proofs: Uint8Array[] = [];
  vi.spyOn(metadataModule, 'createDeviceSetupMetadata').mockImplementation(args => { const codec = actual(args); return { ...codec, joinProof(proof, parts) { const bytes = codec.joinProof(proof, parts); proofs.push(bytes); return bytes; } }; });
  const close = DeviceSetupProtectedRead.prototype.close;
  vi.spyOn(DeviceSetupProtectedRead.prototype, 'close').mockImplementation(function (this: DeviceSetupProtectedRead) { for (const bytes of proofs) expect(bytes.every(byte => byte === 0)).toBe(true); return close.call(this); });
  await h.run(async value => { expect(value.phase.phase).toBe('pending'); expect(proofs.length).toBeGreaterThan(0); expect(proofs.some(bytes => bytes.some(byte => byte !== 0))).toBe(true); });
  for (const bytes of proofs) expect(bytes.every(byte => byte === 0)).toBe(true);
});
it('retains public ownership until the actual protected-reader close promise settles', async () => {
  const h = await harness(), close = DeviceSetupProtectedRead.prototype.close, entered = deferred(), release = deferred(); let settled = false;
  vi.spyOn(DeviceSetupProtectedRead.prototype, 'close').mockImplementation(async function (this: DeviceSetupProtectedRead) { await close.call(this); entered.resolve(); await release.promise; });
  const running = h.run(async () => 42); void running.then(() => { settled = true; }, () => { settled = true; });
  try { expect(await Promise.race([entered.promise.then(() => 'closing'), running.then(() => 'returned', () => 'rejected')])).toBe('closing'); await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); } finally { release.resolve(); }
  await expect(running).resolves.toBe(42);
});
for (const count of [8181, 8182]) it('shares the original8192 read counter across ' + count + ' native key values and sealed Store metadata', async () => {
  const h = await harness(), work = vi.fn(async () => {}); expect((await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192)).names).toHaveLength(3);
  for (let index = h.values.size; index < count; index++) h.values.set('roots:' + index.toString(16).padStart(32, '0'), utf8('[]'));
  if (count === 8181) { await expect(h.run(work)).resolves.toBeUndefined(); expect(work).toHaveBeenCalledOnce(); }
  else { await expect(h.run(work)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled(); }
  expect(h.get).toHaveBeenCalledTimes(count);
});
it('counts the visits of captured cells in a bound of their own, terminal once it is met', async () => {
  const h = await harness(); let admitted = 0;
  await expect(h.run(async value => {
    for (; admitted < DEVICE_SETUP_IMAGE_LIMITS.reads; admitted++) await value.visit();
    await expect(value.visit()).rejects.toMatchObject({ reason: 'scope-too-large' });
  })).rejects.toMatchObject({ reason: 'scope-too-large' });
  expect(admitted).toBe(DEVICE_SETUP_IMAGE_LIMITS.reads);
});
it('shares the original8MiB byte counter across protected source values and actual metadata opens', async () => {
  const h = await harness(), work = vi.fn(async () => {}), maximum = 8 * 1024 * 1024;
  const others = [...h.values].filter(([name]) => name !== 'signer').reduce((sum, [, bytes]) => sum + bytes.byteLength, 0), size = maximum - others - 512;
  h.values.set('signer', utf8('bunker://' + 'a'.repeat(size - 9)));
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled(); expect(h.get).toHaveBeenCalledTimes(4);
  for (const bytes of h.handed) expect(bytes.every(byte => byte === 0)).toBe(true);
});
it('keeps a caught later audit byte-budget failure terminal for the whole invocation', async () => {
  const h = await harness(); await expect(h.run(async value => { value.charge(DEVICE_SETUP_IMAGE_LIMITS.bytes); expect(() => value.charge(1)).toThrow(); })).rejects.toMatchObject({ reason: 'scope-too-large' });
});
for (const bytes of [-1, 0.5, NaN, Infinity]) it('keeps a caught invalid audit charge terminal: ' + String(bytes), async () => {
  const h = await harness(); await expect(h.run(async value => { expect(() => value.charge(bytes)).toThrow(); expect(value.check).toThrow(); })).rejects.toMatchObject({ reason: 'invalid-local-state' });
});
it('charges completed raw floors to the exact shared byte boundary before later audit work', async () => {
  const h = await harness(); await phase(h, 'completed'); const image = await h.capture(), actual = metadataModule.createDeviceSetupMetadata; let opened = 0;
  vi.spyOn(metadataModule, 'createDeviceSetupMetadata').mockImplementation(args => {
    const codec = actual(args), meter = (charge?: (bytes: number) => void) => (bytes: number) => { opened += bytes; charge?.(bytes); };
    return { ...codec, openIndex(stored, charge) { return codec.openIndex(stored, meter(charge)); }, openJournal(id, side, stored, charge) { return codec.openJournal(id, side, stored, meter(charge)); }, openChunk(id, side, proof, index, stored, charge) { return codec.openChunk(id, side, proof, index, stored, meter(charge)); } };
  });
  const sourceBytes = [...h.values.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const nameBytes = image.stores.meta!.filter(cell => (cell.key as string).startsWith(DEVICE_SETUP_META_PREFIX)).reduce((sum, cell) => sum + wireBytes(cell.key as string), 0);
  const floorBytes = image.stores.meta!.filter(cell => cell.key !== META.schema && !(cell.key as string).startsWith(DEVICE_SETUP_META_PREFIX)).reduce((sum, cell) => sum + wireBytes(cell.key as string) + wireBytes(cell.value as string), 0);
  expect(floorBytes).toBeGreaterThan(0);
  await expect(h.run(async value => { expect(value.phase.phase).toBe('completed'); expect(opened).toBeGreaterThan(0); }, { image })).resolves.toBeUndefined();
  const room = 8 * 1024 * 1024 - sourceBytes - nameBytes - opened - floorBytes, signer = h.values.get('signer')!, padded = (extra: number) => utf8('bunker://' + 'a'.repeat(signer.byteLength + extra - 9));
  h.values.set('signer', padded(room)); await expect(h.run(async () => {}, { image })).resolves.toBeUndefined();
  h.values.set('signer', padded(room + 1)); const work = vi.fn(async () => {}); await expect(h.run(work, { image })).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled();
});
for (const failure of [false, 0, '', undefined]) it('retains first falsy callback failure through a later actual reader cleanup failure ' + String(failure), async () => {
  const h = await harness(), close = DeviceSetupProtectedRead.prototype.close; vi.spyOn(DeviceSetupProtectedRead.prototype, 'close').mockImplementation(async function (this: DeviceSetupProtectedRead) { await close.call(this); throw Error('late reader cleanup'); });
  await expect(h.run(async () => { throw failure; })).rejects.toBe(failure); for (const bytes of h.handed) expect(bytes.every(byte => byte === 0)).toBe(true);
});
for (const failure of [false, 0, '', undefined]) it('physically drains a delayed source before returning first falsy cancellation ' + String(failure), async () => {
  const h = await harness(), entered = deferred(), release = deferred(), actual = h.get.getMockImplementation()!, work = vi.fn(async () => {}); let lost = false, settled = false;
  h.get.mockImplementationOnce(async name => { entered.resolve(); await release.promise; return actual(name); });
  const running = h.run(work, { check() { if (lost) throw failure; } }); void running.then(() => { settled = true; }, () => { settled = true; });
  try { await entered.promise; lost = true; await Promise.resolve(); expect(settled).toBe(false); expect(work).not.toHaveBeenCalled(); } finally { release.resolve(); }
  await expect(running).rejects.toBe(failure); for (const bytes of h.handed) expect(bytes.every(byte => byte === 0)).toBe(true);
});
