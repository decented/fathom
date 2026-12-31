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
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { prepareDeviceSetupTargetInstalling } from '../core/sync/device-setup-target-installing';
import { prepareDeviceSetupTargetCompleted } from '../core/sync/device-setup-target-completed';
import { wireBytes, wireDigest } from '../core/sync/record-wrap';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { withDeviceSetupRemovalMaterial } from './device-setup-removal-material';
import { withDeviceSetupRemovalCapture, withDiscoveredDeviceSetupRemovalCapture, type DeviceSetupRemovalCapture } from './device-setup-removal-capture';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
type Args = Parameters<typeof withDeviceSetupRemovalCapture>[0];
async function harness(seed?: string) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  if (seed) h.ports.rng = insecureSeededRng(seed);
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const values = new Map<string, Uint8Array>(), handed: Uint8Array[] = [];
  for (const name of ['device', 'signer', 'session', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, 'meta']) { const raw = await target.keys.get(name); if (raw) values.set(name, raw); }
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
it('charges cold discovery hint parsing and completed raw floors to the SAME exact budget as the keys and journals', async () => {
  const h = await harness(); await phase(h, 'completed'); const image = await h.capture(), actual = metadataModule.createDeviceSetupMetadata; let opened = 0;
  vi.spyOn(metadataModule, 'createDeviceSetupMetadata').mockImplementation(args => {
    const codec = actual(args), meter = (charge?: (bytes: number) => void) => (bytes: number) => { opened += bytes; charge?.(bytes); };
    return { ...codec, openIndex(stored, charge) { return codec.openIndex(stored, meter(charge)); }, openJournal(id, side, stored, charge) { return codec.openJournal(id, side, stored, meter(charge)); }, openChunk(id, side, proof, index, stored, charge) { return codec.openChunk(id, side, proof, index, stored, meter(charge)); } };
  });
  const sourceBytes = [...h.values.values()].reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const nameBytes = image.stores.meta!.filter(cell => (cell.key as string).startsWith(DEVICE_SETUP_META_PREFIX)).reduce((sum, cell) => sum + wireBytes(cell.key as string), 0);
  const floorBytes = image.stores.meta!.filter(cell => cell.key !== META.schema && !(cell.key as string).startsWith(DEVICE_SETUP_META_PREFIX)).reduce((sum, cell) => sum + wireBytes(cell.key as string) + wireBytes(cell.value as string), 0);
  expect(floorBytes).toBeGreaterThan(0);
  const { reservation: original, ...expected } = h.expected; expect(original).toHaveLength(32);
  const run = (work: () => void) => withDiscoveredDeviceSetupRemovalCapture({ image, source: h.source, names: [...h.values.keys()].sort(), expected, check() {}, async work(value) {
    expect(value.phase.phase).toBe('completed'); expect(opened).toBeGreaterThan(0); work();
  } });
  await expect(run(() => {})).resolves.toBeUndefined();
  const room = 8 * 1024 * 1024 - sourceBytes - nameBytes - opened - floorBytes - h.values.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)!.byteLength, signer = h.values.get('signer')!;
  const padded = (extra: number) => utf8('bunker://' + 'a'.repeat(signer.byteLength + extra - 9));
  h.values.set('signer', padded(room)); await expect(run(() => {})).resolves.toBeUndefined();
  h.values.set('signer', padded(room + 1)); const work = vi.fn(); await expect(run(work)).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled();
});

it('cold discovery opens each original protected value once and wipes every handed-out copy', async () => {
  const h = await harness(); await phase(h, 'completed'); const image = await h.capture(); h.get.mockClear();
  const { reservation: original, ...expected } = h.expected;
  await withDiscoveredDeviceSetupRemovalCapture({ image, source: h.source, names: [...h.values.keys()].sort(), expected, check() {}, async work(value) {
    expect(value.material.bootstrap.state.reservation).toBe(original); expect(value.phase.phase).toBe('completed');
  } });
  expect(h.get.mock.calls.map(([name]) => name)).toEqual([...h.values.keys()].sort()); for (const raw of h.handed) expect(raw.every(byte => byte === 0)).toBe(true);
});
it('an untrusted protected reservation hint does not bypass canonical original-bootstrap authentication', async () => {
  const h = await harness(), raw = h.values.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)!;
  const body = JSON.parse(new TextDecoder().decode(raw)); body.person = 'f'.repeat(64); h.values.set(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, utf8(JSON.stringify(body)));
  const { reservation: _original, ...expected } = h.expected; const work = vi.fn(async () => {});
  await expect(withDiscoveredDeviceSetupRemovalCapture({ image: h.image, source: h.source, names: [...h.values.keys()].sort(), expected, check() {}, work })).rejects.toBeInstanceOf(Error); expect(work).not.toHaveBeenCalled();
});
