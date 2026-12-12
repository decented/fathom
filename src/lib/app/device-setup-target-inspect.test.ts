import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { verifySignedEvent } from '../core/events/event';
import { parseWire, wireJson } from '../core/events/wire';
import { DEVICE_SETUP_JOURNAL_META_PREFIX, metaKeyName } from '../core/keys/meta-seal';
import { rootKeyName } from '../core/keys/keyring';
import { rootFingerprint } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import { dbName, META } from '../core/store/store';
import { withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { inspectDeviceSetupTarget, type DeviceSetupTargetInspectPorts } from './device-setup-target-inspect';
import { writerLockName } from './key-names';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports: DeviceSetupTargetInspectPorts = { db: h.db, locks: h.locks, signer: fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock }), keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) };
  const chain = h.s.fx.recordEvents.map(wireJson), run = () => inspectDeviceSetupTarget(ports, target.row.id, target.row.deviceSetup!, chain, { scope, check() {} });
  return { ...h, target, bound, ports, scope, chain, run };
}
it('binds actual protected bootstrap, registry and full signed frontier under existing-only scopes without writing or claiming ready', async () => {
  const h = await harness(), before = await h.target.store.readAll(), put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), ordinary = vi.spyOn(h.target.keys, 'keyState');
  const result = await h.run(); expect(result.kind).toBe('pending'); expect(result.basis.digest).toBe(h.bound.frontier); expect(result.basis.recipientBinding).toBe(h.bound.fact);
  expect(await h.target.store.readAll()).toEqual(before); expect(await h.target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(h.target.row.id))?.deviceSetup).toBe(h.target.row.deviceSetup);
  expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(ordinary).not.toHaveBeenCalled(); expect(h.target.keys.isLocked()).toBe(true);
  expect(await h.target.keys.unlockGrace()).toBe(true); for (const vault of [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada]) expect(await h.target.keys.get(rootKeyName(vault.vaultId, rootFingerprint(vault.root)))).toBeNull();
});
it('refuses a missing or replaced current reservation before protected key lookup', async () => {
  const h = await harness(), keyStoreFor = vi.spyOn(h.ports, 'keyStoreFor'), withStore = vi.spyOn(h.ports, 'withStore');
  await expect(inspectDeviceSetupTarget(h.ports, h.target.row.id, '42'.repeat(16), h.chain, { scope: h.scope, check() {} })).rejects.toMatchObject({ reason: 'profile-changed' }); expect(keyStoreFor).not.toHaveBeenCalled(); expect(withStore).not.toHaveBeenCalled();
});
it('reserves busy admission before caller proof accessors and protected providers', async () => {
  const h = await harness(), hold = await h.locks.tryHold(writerLockName(h.target.device.pubkey)), accessor = vi.fn(() => h.chain[0]!); cleanup.push(() => hold!.release());
  Object.defineProperty(h.chain, '0', { get: accessor }); const lookup = vi.spyOn(h.ports, 'keyStoreFor'); await expect(h.run()).rejects.toMatchObject({ reason: 'busy' }); expect(accessor).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
});
it('rejects proof input accessors before protected key lookup', async () => {
  const h = await harness(), accessor = vi.fn(() => h.chain[0]!); Object.defineProperty(h.chain, '0', { get: accessor }); const lookup = vi.spyOn(h.ports, 'keyStoreFor');
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(accessor).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
});
it('requires the actual current paired signer person before protected lookup', async () => {
  const h = await harness(); h.ports.signer = fakeSigner({ key: h.s.fx.people.dad.key, clock: h.clock }); const lookup = vi.spyOn(h.ports, 'keyStoreFor');
  await expect(h.run()).rejects.toMatchObject({ reason: 'signer-mismatch' }); expect(lookup).not.toHaveBeenCalled();
});
it('retains a late registry removal after the actual existing-key scope physically settles', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id);
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); await h.db.removeProfile(h.target.row.id); } });
  await expect(h.run()).rejects.toMatchObject({ reason: 'profile-changed' }); expect(await h.db.profile(h.target.row.id)).toBeNull();
});
for (const mutation of ['barrier', 'namespace', 'floor'] as const) it(`closes Store parity after a late ${mutation} change in physical key-scope cleanup`, async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let mutated = false;
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) {
    await keys.withExistingDeviceSetupReadKey(work, check); mutated = true;
    if (mutation === 'barrier') await h.target.store.commit({ deleted: { put: [{ id: '42'.repeat(32), type: 'blob', author: null, c: null, at: 0 }] } });
    if (mutation === 'namespace') await h.target.store.commit({ meta: { [DEVICE_SETUP_JOURNAL_META_PREFIX + '42'.repeat(32)]: 'm1:opaque' } });
    if (mutation === 'floor') await h.target.store.commit({ meta: { [META.anchor]: 'unexpected existing floor' } });
  } });
  await expect(h.run()).rejects.toMatchObject({ reason: mutation === 'namespace' ? 'invalid-local-state' : 'not-pending' }); expect(mutated).toBe(true);
});
it('retains profile/native writer ownership until an actual Store port promise settles after logical cancellation', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), original = h.ports.withStore; let settled = false;
  h.ports.withStore = async (...args) => { await original(...args); entered.resolve(); await finish.promise; };
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([entered.promise, running.then(() => { throw Error('fixture did not remain pending'); }, error => { throw error; })]); h.scope.cancel();
  expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull(); expect(settled).toBe(false);
  finish.resolve(); await expect(running).rejects.toMatchObject({ name: 'AbortError' }); expect((await h.db.profile(h.target.row.id))?.deviceSetup).toBe(h.target.row.deviceSetup);
});

it('refuses a protected bootstrap reservation mismatch before reading raw Store metadata or held family proof', async () => {
  const h = await harness(); await h.target.keys.unlockGrace(); const raw = (await h.target.keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!;
  try { const body = JSON.parse(new TextDecoder().decode(raw)); body.reservation = '42'.repeat(16); const bytes = new TextEncoder().encode(JSON.stringify(body)); try { await h.target.keys.put(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, bytes); } finally { bytes.fill(0); } } finally { raw.fill(0); h.target.keys.lock(); }
  const original = h.ports.withStore; let metadata = 0, held = 0;
  h.ports.withStore = (device, work, check) => original(device, view => work({ ...view,
    meta(name) { metadata++; return view.meta(name); }, readAll() { held++; return view.readAll(); },
  }), check);
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(metadata).toBe(0); expect(held).toBe(0);
});
it('withholds favorable proof when the actual protected metadata-key readback changes', async () => {
  const h = await harness(), decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let reads = 0;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
    const value = await decrypt(...args), aad = (args[0] as AesGcmParams).additionalData;
    if (aad && new TextDecoder().decode(aad).endsWith('|' + metaKeyName) && ++reads === 2) { const bytes = new Uint8Array(value); bytes[0] = bytes[0]! ^ 1; }
    return value;
  });
  await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(reads).toBe(2);
});
it('preserves an actual protected failure rather than replacing it with later shared-meter diagnostics', async () => {
  const h = await harness(), failure = Error('actual protected provider failed'), keys = h.keyStoreFor(h.target.row.id);
  h.ports.keyStoreFor = () => ({ withExistingDeviceSetupReadKey(work, check) { return keys.withExistingDeviceSetupReadKey(scope => work({ ...scope, get: async () => { throw failure; } }), check); } });
  await expect(h.run()).rejects.toBe(failure); expect((await h.db.profile(h.target.row.id))?.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('requires the captured signer person to remain current after the actual key scope settles', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let person = h.target.row.person, changed = false;
  h.ports.signer = { ...h.ports.signer, get pubkey() { return person; } };
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); changed = true; person = h.s.fx.people.dad.pubkey; } });
  await expect(h.run()).rejects.toMatchObject({ reason: 'signer-mismatch' }); expect(changed).toBe(true);
});
it('withholds favorable metadata when actual profile hold release cancels the caller', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let released = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => {
    const actual = await acquire(name); if (!actual || name !== writerLockName(h.target.device.pubkey)) return actual;
    return { release() { released = true; h.scope.cancel(); actual.release(); } };
  });
  await expect(h.run()).rejects.toMatchObject({ name: 'AbortError' }); expect(released).toBe(true);
});
