import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { fromHex, fromUtf8, toHex, utf8 } from '../core/bytes';
import { clientKeyFromSecret } from '../core/events/fact-event';
import { newDeviceKey } from '../core/events/fact-event';
import { wireJson } from '../core/events/wire';
import { createMetaVault, metaKeyName } from '../core/keys/meta-seal';
import { DEVICE_SETUP_INDEX_META_NAME } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import { inProcessLocks, insecureSeededRng } from '../core/ports';
import { openFathom } from '../core/session';
import { dbName, META } from '../core/store/store';
import { captureDeviceSetupChain } from '../core/sync/device-setup-chain';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { openDeviceSetupMessage } from '../core/sync/device-setup-message';
import { encodeDeviceSetupQr } from '../core/sync/device-setup-qr';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetPending, sealDeviceSetupTargetInitial } from '../core/sync/device-setup-target-pending';
import { openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore, keystoreRowKey } from '../platform/browser/keystore';
import { memoryGraceSlots, KEYS_DB, VALUES_STORE } from '../platform/browser/keystore-storage';
import { checkAllowAlways } from '../platform/browser/signer';
import { claimDeviceSetupStore, probeDeviceSetupStore } from '../platform/idb/device-setup-fresh-store';
import { claimDeviceSetupTargetStore } from '../platform/idb/device-setup-target-store';
import { openIdbStore } from '../platform/idb/idb-store';
import { memoryDeviceDb } from './device-db-memory';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, initializeDeviceSetupTarget, type DeviceSetupTargetPorts, type DeviceSetupTargetKeyScope } from './device-setup-target';
import { firstRunNeeds } from './first-run';
import { readDeviceKey, writerLockName } from './key-names';

const NOW = 1_800_000_000, SEED = 'target-factory';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function rawDatabase(factory: IDBFactory, device: string): Promise<IDBDatabase> {
  return new Promise((yes, no) => { const open = factory.open(dbName(device)); open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error); });
}
async function rawMeta(db: IDBDatabase, name: string): Promise<unknown> {
  return new Promise((yes, no) => { const get = db.transaction('meta').objectStore('meta').get(name); get.onsuccess = () => yes(get.result); get.onerror = () => no(get.error); });
}
async function fixture(native = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const f = makeFixtureFamily(), factory = new IDBFactory(), locks = inProcessLocks(), clock = fakeClock(NOW * 1000), rng = insecureSeededRng(SEED);
  const db = native ? await openDeviceDb({ factory, keyRange: IDBKeyRange }) : memoryDeviceDb(), grace = memoryGraceSlots(), slots = new Map<string, string>();
  const strings = { get length() { return slots.size; }, key: (index: number) => [...slots.keys()][index] ?? null, getItem: (key: string) => slots.get(key) ?? null, setItem: (key: string, value: string) => { slots.set(key, value); }, removeItem: (key: string) => { slots.delete(key); } };
  const stores = new Map<string, ReturnType<typeof profileKeyStore>>();
  const keyStoreFor = vi.fn((profileId: string) => { let store = stores.get(profileId); if (!store) { store = profileKeyStore({ idb: factory, locks, grace, strings, profileId, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); stores.set(profileId, store); } return store; });
  const chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), f.people.mum.pubkey, f.familyId, () => {});
  const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person: f.people.mum.pubkey, device: f.devices.mumPhone.pubkey,
    code: '44'.repeat(16), issuedAt: NOW, expiresAt: NOW + 600, relays: [] }, () => {});
  const close = vi.fn(async () => {}), signer = Object.assign(fakeSigner({ key: f.people.mum.key, clock }), { close });
  const pair = vi.fn(async () => ({ signer, bunkerUri: 'bunker://' + f.people.mum.pubkey + '?relay=wss%3A%2F%2Frelay.primal.net' }));
  const ports: DeviceSetupTargetPorts = { db, locks, rng, clock, keyStoreFor, pairSigner: pair, checkAllowAlways,
    probeStore: device => probeDeviceSetupStore(factory, device),
    claimStore: (device, meta, claimed, check) => claimDeviceSetupTargetStore({ factory, device, meta, claimed, check }),
  };
  const scope = new OpeningScope(), control = { scope, check: () => {}, onUri: vi.fn() };
  const predictor = insecureSeededRng(SEED), profile = toHex(predictor.bytes(16)); predictor.bytes(16); predictor.bytes(16); const predicted = newDeviceKey(predictor);
  cleanup.push(async () => { scope.cancel(); predicted.secretKey.fill(0); for (const store of stores.values()) store.lock(); await db.close(); });
  return { f, factory, locks, clock, rng, db, grace, slots, stores, keys: keyStoreFor, pair, close, signer, ports, scope, control, qr, profile, predicted,
    run: () => initializeDeviceSetupTarget(ports, qr, control) };
}

import { resumeDeviceSetupTargetInitialization, type DeviceSetupTargetResumePorts } from './device-setup-target-resume';
import { withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { migrateDeviceSetupTargetSeed } from '../platform/idb/device-setup-seed-migration';
import { stageDeviceSetupInitialHello } from '../platform/idb/device-setup-hello-stage';
import { DEVICE_KEY_NAME, SESSION_KEY_NAME, SIGNER_KEY_NAME } from './key-names';
async function resumeFixture(phase: 'reserved' | 'meta' | 'v1' | 'v2' | 'v3' | 'staged' = 'staged', native = false) {
 const h = await fixture(native), originalClaim = h.ports.claimStore;
 if (phase === 'reserved') h.ports.keyStoreFor = profile => {
  const keys = h.keys(profile); return { withFreshDeviceSetupKey: (key, work, check) => keys.withFreshDeviceSetupKey(key, scope => work({ ...scope, put: async (name, bytes) => { if (name === metaKeyName) throw 0; await scope.put(name, bytes); } }), check) };
 };
 if (phase === 'meta') h.ports.claimStore = async () => { throw 0; };
 if (phase === 'v1' || phase === 'v2') h.ports.claimStore = async (device, meta, claimed) => {
  const raw = await claimDeviceSetupStore(h.factory, device, meta); raw.close(); claimed();
  if (phase === 'v2') await new Promise<void>((yes, no) => { const req = h.factory.open(dbName(device), 2); req.onupgradeneeded = () => { req.result.createObjectStore('blob-meta', { keyPath: 'sha256' }); req.transaction!.objectStore('meta').put('2', META.schema); }; req.onsuccess = () => { req.result.close(); yes(); }; req.onerror = () => no(req.error); });
  throw 0;
 };
 if (phase === 'v3') h.ports.claimStore = async (...args) => { const store = await originalClaim(...args); await store.close(); throw 0; };
 const initialized = await h.run(); expect(initialized.kind).toBe('pending'); const row = (await h.db.profile(h.profile))!;
 const connect = vi.fn<DeviceSetupTargetResumePorts['connectSigner']>(async () => h.signer), stage = vi.fn<DeviceSetupTargetResumePorts['stageHello']>((device, meta, event, queue, staged, check) => stageDeviceSetupInitialHello({ factory: h.factory, device, meta, event, queue, staged, check }));
 const migrate = vi.fn<DeviceSetupTargetResumePorts['migrateStore']>((device, version, meta, migrated, check) => migrateDeviceSetupTargetSeed({ factory: h.factory, device, version, meta, migrated, check }));
 const ports: DeviceSetupTargetResumePorts = { db: h.db, locks: h.locks, clock: h.clock, rng: h.rng, keyStoreFor: h.keys,
  probeStore: device => probeDeviceSetupStore(h.factory, device),
  withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }),
  claimStore: originalClaim, migrateStore: migrate, stageHello: stage, connectSigner: connect, checkAllowAlways };
 const resume = () => resumeDeviceSetupTargetInitialization(ports, row.id, row.deviceSetup!, h.control);
 return { ...h, row, resumePorts: ports, connect, stage, migrate, resume };
}
for (const phase of ['reserved', 'meta', 'v1', 'v2', 'v3', 'staged'] as const) for (const native of [false, true]) it(`resumes actual ${phase} initialization with original keys and blocked hello (${native ? 'native' : 'memory'} registry)`, async () => {
 const h = await resumeFixture(phase, native), paired = h.pair.mock.calls.length;
 const result = await h.resume(); expect(result).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: null, migrated: phase === 'v1' || phase === 'v2', metadataKey: phase === 'reserved' ? 'added' : 'present' });
 expect(h.pair).toHaveBeenCalledTimes(paired); expect(h.connect).toHaveBeenCalledTimes(1); expect(h.keys(h.profile).isLocked()).toBe(true);
 expect((await h.db.profile(h.profile))!.deviceSetup).toBe(h.row.deviceSetup);
 const raw = await rawDatabase(h.factory, h.row.device); expect(raw.version).toBe(3); raw.close();
});

async function snapshot(h: Awaited<ReturnType<typeof resumeFixture>>) {
 if (await probeDeviceSetupStore(h.factory, h.row.device) === 'absent') return null;
 const db = await rawDatabase(h.factory, h.row.device);
 try {
  const result: unknown[] = [db.version];
  for (const name of Array.from(db.objectStoreNames)) await new Promise<void>((yes, no) => {
   const tx = db.transaction(name), store = tx.objectStore(name), keys = store.getAllKeys(), values = store.getAll();
   tx.oncomplete = () => { result.push([name, keys.result, values.result]); yes(); }; tx.onabort = () => no(tx.error);
  }); return result;
 } finally { db.close(); }
}
async function mutate(h: Awaited<ReturnType<typeof resumeFixture>>, names: string[], work: (tx: IDBTransaction) => void) {
 const db = await rawDatabase(h.factory, h.row.device);
 try { await new Promise<void>((yes, no) => { const tx = db.transaction(names, 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); work(tx); }); }
 finally { db.close(); }
}
async function protectedValue(h: Awaited<ReturnType<typeof resumeFixture>>, name: string, replacement?: Uint8Array | null) {
 const keys = h.keys(h.profile); await keys.unlockGrace();
 try { if (replacement === null) await keys.delete(name); else if (replacement) await keys.put(name, replacement); return await keys.get(name); }
 finally { keys.lock(); }
}
it('repeated staged recovery retains every native row, seed ciphertext and original timestamps', async () => {
 const h = await resumeFixture(), before = await snapshot(h);
 await h.clock.advance(90_000); expect(await h.resume()).toMatchObject({ held: null, hello: 'staged' });
 await h.clock.advance(90_000); expect(await h.resume()).toMatchObject({ held: null, hello: 'staged' });
 expect(await snapshot(h)).toEqual(before); expect(h.migrate).not.toHaveBeenCalled();
});
for (const phase of ['v1', 'v3', 'staged'] as const) it(`never adds a missing metadata key when ${phase} Store already exists`, async () => {
 const h = await resumeFixture(phase); await protectedValue(h, metaKeyName, null); const before = await snapshot(h), add = vi.spyOn(IDBObjectStore.prototype, 'add');
 expect(await h.resume()).toMatchObject({ metadataKey: 'unknown', store: 'unclaimed', hello: 'unstaged', held: 'invalid-local-state' });
 expect(await snapshot(h)).toEqual(before); expect(h.stage).not.toHaveBeenCalled(); expect(h.migrate).not.toHaveBeenCalled();
 expect(add.mock.calls).toHaveLength(0); expect(await protectedValue(h, metaKeyName)).toBeNull();
});
it('resumes a target that holds a session value on that key, never the device key (spec 01 §2)', async () => {
 const h = await resumeFixture('v3'); await protectedValue(h, SESSION_KEY_NAME, utf8('11'.repeat(32)));
 expect(await h.resume()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: null }); expect(h.connect).toHaveBeenCalledTimes(1);
 const client = h.connect.mock.calls[0]![0].client; expect(client.pubkey).not.toBe(h.row.device); expect(client.pubkey).toBe(clientKeyFromSecret(fromHex('11'.repeat(32), 32)).pubkey);
});
for (const session of ['missing', 'unreadable'] as const) it(`holds a target whose session key is ${session}, made before the session key: given up, not migrated, and nothing connects`, async () => {
 const h = await resumeFixture('v3'); await protectedValue(h, SESSION_KEY_NAME, session === 'missing' ? null : utf8('nope')); const before = await snapshot(h);
 const result = await h.resume(); expect(result.kind).toBe('pending'); expect(result).not.toMatchObject({ held: null });
 expect(h.connect).not.toHaveBeenCalled(); expect(h.stage).not.toHaveBeenCalled(); expect(await snapshot(h)).toEqual(before);
});
it('holds when the session value changes under a resume, as for the signer value beside it', async () => {
 const h = await resumeFixture('v3'), keys = h.keys(h.profile); await protectedValue(h, SESSION_KEY_NAME, utf8('11'.repeat(32)));
 h.connect.mockImplementation(async () => { await keys.put(SESSION_KEY_NAME, utf8('22'.repeat(32))); return h.signer; });
 const result = await h.resume(); expect(result.kind).toBe('pending'); expect(result).not.toMatchObject({ held: null });
 expect(h.stage).not.toHaveBeenCalled();
});
for (const name of [DEVICE_KEY_NAME, DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, SIGNER_KEY_NAME, metaKeyName]) it(`holds a changed protected ${name} without Store mutation`, async () => {
 const h = await resumeFixture('v3'); await protectedValue(h, name, new Uint8Array([1, 2, 3])); const before = await snapshot(h);
 const result = await h.resume(); expect(result.kind).toBe('pending'); expect(result).not.toMatchObject({ held: null });
 expect(h.stage).not.toHaveBeenCalled(); expect(h.migrate).not.toHaveBeenCalled(); expect(await snapshot(h)).toEqual(before);
});
for (const phase of ['reserved', 'v1', 'v3'] as const) it(`rejects a mismatched reconnected signer before positive work (${phase})`, async () => {
 const h = await resumeFixture(phase), close = vi.fn(async () => {}), wrong = Object.assign(fakeSigner({ key: h.f.people.dad.key, clock: h.clock }), { close });
 h.connect.mockResolvedValue(wrong); const before = await snapshot(h);
 expect(await h.resume()).toMatchObject({ held: 'signer-mismatch', hello: 'unstaged', store: 'unclaimed' });
 expect(close).toHaveBeenCalledTimes(1); expect(await snapshot(h)).toEqual(before); expect(h.stage).not.toHaveBeenCalled();
});
for (const phase of ['reserved', 'v1', 'v3', 'staged'] as const) it(`holds an expired original lease without mutation (${phase})`, async () => {
 const h = await resumeFixture(phase), before = await snapshot(h); await h.clock.advance(600_000);
 expect(await h.resume()).toMatchObject({ held: 'expired', hello: 'unstaged', store: 'unclaimed' });
 expect(await snapshot(h)).toEqual(before); expect(h.connect).not.toHaveBeenCalled(); expect(h.stage).not.toHaveBeenCalled();
});
for (const boundary of ['connect', 'permission', 'cleanup'] as const) it(`detects actual expiry after ${boundary} and reports known native effects`, async () => {
 const h = await resumeFixture('v3'), before = await snapshot(h);
 if (boundary === 'connect') h.connect.mockImplementation(async () => { await h.clock.advance(600_000); return h.signer; });
 if (boundary === 'permission') h.resumePorts.checkAllowAlways = async () => { await h.clock.advance(600_000); };
 if (boundary === 'cleanup') h.close.mockImplementation(async () => { await h.clock.advance(600_000); });
 expect(await h.resume()).toMatchObject({ held: 'expired', hello: boundary === 'cleanup' ? 'staged' : 'unstaged', store: boundary === 'cleanup' ? 'claimed' : 'unclaimed' });
 expect(h.keys(h.profile).isLocked()).toBe(true); if (boundary !== 'cleanup') expect(await snapshot(h)).toEqual(before);
});
for (const change of ['expiry', 'rollback', 'cancel'] as const) for (const queued of [false, true]) it(`rechecks ${queued ? 'queued' : 'direct'} ${change} after actual profile release`, async () => {
 const h = await resumeFixture('v3'), acquire = h.locks.tryHold.bind(h.locks);
 h.locks.tryHold = async name => { const held = await acquire(name); if (!held || name !== writerLockName(h.row.device)) return held;
  return { release() { held.release(); const invalidate = () => { if (change === 'cancel') h.scope.cancel(); else void h.clock.advance(change === 'expiry' ? 600_000 : -1000); }; if (queued) queueMicrotask(invalidate); else invalidate(); } };
 };
 expect(await h.resume()).toMatchObject({ store: 'claimed', hello: 'staged', held: change === 'expiry' ? 'expired' : change === 'rollback' ? 'clock-rollback' : 'cancelled' });
 expect(h.keys(h.profile).isLocked()).toBe(true);
});
for (const phase of ['v1', 'v3'] as const) for (const state of ['floor', 'unknown-meta', 'draft', 'blob', 'partial-event', 'partial-queue'] as const) it(`preserves unknown ${state} in ${phase} without repair`, async () => {
 const h = await resumeFixture(phase), bootBytes = (await protectedValue(h, DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!, boot = JSON.parse(fromUtf8(bootBytes)); bootBytes.fill(0);
 const outer = JSON.parse(boot.wire);
 if (state === 'floor' || state === 'unknown-meta') await mutate(h, ['meta'], tx => tx.objectStore('meta').put('foreign', state === 'floor' ? META.anchor : 'unknown'));
 if (state === 'draft') await mutate(h, ['drafts'], tx => tx.objectStore('drafts').put({ id: 'private', payload: 'preserve' }));
 if (state === 'blob') await mutate(h, ['blobs'], tx => tx.objectStore('blobs').put({ sha256: 'private', payload: 'preserve' }));
 if (state === 'partial-event') await mutate(h, ['events'], tx => tx.objectStore('events').put({ id: outer.id, wire: boot.wire, kind: 1059, author: outer.pubkey, v: null, c: null, authored: false, storedAt: NOW }));
 if (state === 'partial-queue') await mutate(h, ['outbox'], tx => tx.objectStore('outbox').put({ id: 'event:' + outer.id, type: 'event', ref: outer.id, relays: {}, createdAt: NOW }));
 const before = await snapshot(h), result = await h.resume(); expect(result).not.toMatchObject({ held: null }); expect(result).toMatchObject({ hello: 'unstaged' });
 expect(await snapshot(h)).toEqual(before);
});
for (const boundary of ['claim', 'migration', 'stage'] as const) it(`credits actual ${boundary} before a falsy after-effect failure`, async () => {
 const h = await resumeFixture(boundary === 'claim' ? 'meta' : boundary === 'migration' ? 'v1' : 'v3');
 if (boundary === 'claim') { const original = h.resumePorts.claimStore; h.resumePorts.claimStore = async (...args) => { const store = await original(...args); await store.close(); throw 0; }; }
 if (boundary === 'migration') { const original = h.resumePorts.migrateStore; h.resumePorts.migrateStore = async (...args) => { await original(...args); throw 0; }; }
 if (boundary === 'stage') { const original = h.resumePorts.stageHello; h.resumePorts.stageHello = async (...args) => { await original(...args); throw 0; }; }
 expect(await h.resume()).toMatchObject({ store: 'claimed', migrated: boundary === 'migration', hello: boundary === 'stage' ? 'staged' : 'unstaged', held: 'storage-error' });
 const raw = await rawDatabase(h.factory, h.row.device); expect(raw.version).toBe(3); raw.close(); expect(h.keys(h.profile).isLocked()).toBe(true);
});
for (const operation of ['put', 'delete'] as const) it(`binds the actual caught readonly ${operation} poison into native staging`, async () => {
 const h = await resumeFixture('v3'), source = h.resumePorts.keyStoreFor, before = await snapshot(h); let retained!: Parameters<Parameters<ReturnType<typeof source>['withExistingDeviceSetupInitialMetadataKey']>[0]>[0];
 h.resumePorts.keyStoreFor = profile => { const keys = source(profile); return { withExistingDeviceSetupInitialMetadataKey: (work, check) => keys.withExistingDeviceSetupInitialMetadataKey(async scope => { retained = scope; return work(scope); }, check) }; };
 const original = h.resumePorts.stageHello;
 h.resumePorts.stageHello = async (...args) => {
  const rejected = operation === 'put' ? retained.put('forbidden', new Uint8Array([1])) : retained.delete('forbidden'); void rejected.catch(() => {});
  return original(...args);
 };
 expect(await h.resume()).toMatchObject({ store: 'claimed', hello: 'unstaged', held: 'storage-error' }); expect(await snapshot(h)).toEqual(before);
 expect(() => retained.check()).toThrow();
});
for (const change of ['expiry', 'rollback'] as const) it(`does not add metadata after actual encryption crosses ${change}, and retains physical ownership`, async () => {
 const h = await resumeFixture('reserved'), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), add = vi.spyOn(IDBObjectStore.prototype, 'add');
 vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
 let settled = false; const running = h.resume(); void running.finally(() => { settled = true; });
 try {
  await entered.promise; expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.row.device))).toBeNull();
  await h.clock.advance(change === 'expiry' ? 600_000 : -1000); expect(settled).toBe(false);
 } finally { release.resolve(); }
 expect(await running).toMatchObject({ metadataKey: 'unknown', store: 'unclaimed', hello: 'unstaged', held: change === 'expiry' ? 'expired' : 'clock-rollback' });
 expect(add.mock.calls).toHaveLength(0); expect(await probeDeviceSetupStore(h.factory, h.row.device)).toBe('absent');
 expect(await protectedValue(h, metaKeyName)).toBeNull();
});
for (const boundary of ['migration', 'stage'] as const) for (const change of ['expiry', 'rollback'] as const) it(`aborts actual ${boundary} admission when its native cursor crosses ${change}`, async () => {
 const h = await resumeFixture(boundary === 'migration' ? 'v1' : 'v3'), before = await snapshot(h);
 let transition = false, triggered = false; const keyCursor = IDBObjectStore.prototype.openKeyCursor;
 vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor').mockImplementation(function (this: IDBObjectStore, ...args) {
  if (transition && !triggered) { triggered = true; void h.clock.advance(change === 'expiry' ? 600_000 : -1000); }
  return keyCursor.apply(this, args);
 });
 if (boundary === 'migration') { const original = h.resumePorts.migrateStore; h.resumePorts.migrateStore = async (...args) => { transition = true; return original(...args); }; }
 else { const original = h.resumePorts.stageHello; h.resumePorts.stageHello = async (...args) => { transition = true; return original(...args); }; }
 expect(await h.resume()).toMatchObject({ migrated: false, hello: 'unstaged', held: change === 'expiry' ? 'expired' : 'clock-rollback' });
 expect(triggered).toBe(true); expect(await snapshot(h)).toEqual(before);
});
for (const boundary of ['claimStore', 'migrateStore', 'stageHello', 'probeStore'] as const) it(`captures ${boundary} before the final signer/context proof`, async () => {
 const h = await resumeFixture(boundary === 'claimStore' ? 'meta' : boundary === 'migrateStore' ? 'v1' : 'v3'), before = await snapshot(h), method = h.resumePorts[boundary];
 Object.defineProperty(h.resumePorts, boundary, { get() { Object.defineProperty(h.signer, 'pubkey', { value: h.f.people.dad.pubkey, configurable: true }); return method; } });
 expect(await h.resume()).toMatchObject({ held: 'signer-mismatch', store: 'unclaimed', hello: 'unstaged', migrated: false });
 expect(await snapshot(h)).toEqual(before);
});
it('awaits a late signer connection and actual close while retaining both writer owners after cancellation', async () => {
 const h = await resumeFixture('reserved'), entered = deferred(), release = deferred(), closeEntered = deferred(), closeRelease = deferred();
 h.connect.mockImplementation(async () => { entered.resolve(); await release.promise; return h.signer; });
 h.close.mockImplementation(async () => { closeEntered.resolve(); await closeRelease.promise; });
 let settled = false; const running = h.resume(); void running.finally(() => { settled = true; });
 try {
  await entered.promise; h.scope.cancel(); expect(await h.locks.tryHold(writerLockName(h.row.device))).toBeNull(); expect(settled).toBe(false);
  release.resolve(); await closeEntered.promise; expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.row.device))).toBeNull();
 } finally { release.resolve(); closeRelease.resolve(); }
 expect(await running).toMatchObject({ held: 'cancelled', store: 'unclaimed', hello: 'unstaged', metadataKey: 'unknown' });
 expect(await probeDeviceSetupStore(h.factory, h.row.device)).toBe('absent'); expect(h.keys(h.profile).isLocked()).toBe(true);
 const next = await h.locks.tryHold(writerLockName(h.row.device)); expect(next).not.toBeNull(); next?.release();
});
it('preserves signer mismatch through a later falsy close and profile release failure', async () => {
 const h = await resumeFixture('reserved'), wrong = Object.assign(fakeSigner({ key: h.f.people.dad.key, clock: h.clock }), { close: async () => { throw 0; } }), acquire = h.locks.tryHold.bind(h.locks);
 h.connect.mockResolvedValue(wrong);
 h.locks.tryHold = async name => { const owned = await acquire(name); return !owned || name !== writerLockName(h.row.device) ? owned : { release() { owned.release(); throw false; } }; };
 expect(await h.resume()).toMatchObject({ held: 'signer-mismatch', hello: 'unstaged', store: 'unclaimed' });
});
for (const phase of ['reserved', 'meta'] as const) it(`checks actual signer identity after native absent probe before advancing ${phase}`, async () => {
 const h = await resumeFixture(phase), probe = h.resumePorts.probeStore, before = await snapshot(h);
 h.resumePorts.probeStore = async device => { const result = await probe(device); Object.defineProperty(h.signer, 'pubkey', { value: h.f.people.dad.pubkey, configurable: true }); return result; };
 expect(await h.resume()).toMatchObject({ held: 'signer-mismatch', metadataKey: phase === 'reserved' ? 'unknown' : 'present', store: 'unclaimed', hello: 'unstaged' });
 expect(await snapshot(h)).toEqual(before); expect(h.stage).not.toHaveBeenCalled();
 if (phase === 'reserved') expect(await protectedValue(h, metaKeyName)).toBeNull();
});
for (const boundary of ['migration', 'stage'] as const) it(`checks actual signer identity during native ${boundary} admission`, async () => {
 const h = await resumeFixture(boundary === 'migration' ? 'v1' : 'v3'), before = await snapshot(h); let active = false, triggered = false;
 const cursor = IDBObjectStore.prototype.openKeyCursor;
 vi.spyOn(IDBObjectStore.prototype, 'openKeyCursor').mockImplementation(function (this: IDBObjectStore, ...args) {
  if (active && !triggered) { triggered = true; Object.defineProperty(h.signer, 'pubkey', { value: h.f.people.dad.pubkey, configurable: true }); }
  return cursor.apply(this, args);
 });
 if (boundary === 'migration') { const original = h.resumePorts.migrateStore; h.resumePorts.migrateStore = async (...args) => { active = true; return original(...args); }; }
 else { const original = h.resumePorts.stageHello; h.resumePorts.stageHello = async (...args) => { active = true; return original(...args); }; }
 expect(await h.resume()).toMatchObject({ held: 'signer-mismatch', migrated: false, hello: 'unstaged' });
 expect(triggered).toBe(true); expect(await snapshot(h)).toEqual(before);
});
for (const boundary of ['claimStore', 'migrateStore', 'stageHello'] as const) it(`rechecks actual protected bootstrap after captured ${boundary} getter code`, async () => {
 const h = await resumeFixture(boundary === 'claimStore' ? 'meta' : boundary === 'migrateStore' ? 'v1' : 'v3'), before = await snapshot(h);
 const keysDb = await new Promise<IDBDatabase>((yes, no) => { const req = h.factory.open(KEYS_DB); req.onsuccess = () => yes(req.result); req.onerror = () => no(req.error); });
 const method = h.resumePorts[boundary]; let mutation: Promise<void> | null = null;
 Object.defineProperty(h.resumePorts, boundary, { get() {
  if (!mutation) mutation = new Promise<void>((yes, no) => { const tx = keysDb.transaction(VALUES_STORE, 'readwrite'); tx.oncomplete = () => yes(); tx.onabort = () => no(tx.error); tx.objectStore(VALUES_STORE).put(new Uint8Array([0]), keystoreRowKey(h.profile, DEVICE_SETUP_TARGET_BOOTSTRAP_KEY)); });
  return method;
 } });
 try { expect(await h.resume()).toMatchObject({ hello: 'unstaged', migrated: false, held: 'storage-error' }); await mutation; expect(await snapshot(h)).toEqual(before); }
 finally { keysDb.close(); }
});
for (const phase of ['v1', 'v3', 'staged'] as const) it(`reuses every existing key and seed without an RNG draw (${phase})`, async () => {
 const h = await resumeFixture(phase), rng = vi.spyOn(h.rng, 'bytes');
 expect(await h.resume()).toMatchObject({ hello: 'staged', held: null, metadataKey: 'present' }); expect(rng).not.toHaveBeenCalled();
 const args = h.connect.mock.calls[0]![0]; expect(args.client.pubkey).not.toBe(h.row.device); expect([...args.client.secretKey]).toEqual(Array(32).fill(0));
});
it('reports an actual metadata-key addition before a falsy callback failure and reuses it on a separate attempt', async () => {
 const h = await resumeFixture('reserved'), provider = h.resumePorts.keyStoreFor;
 h.resumePorts.keyStoreFor = profile => { const keys = provider(profile); return { withExistingDeviceSetupInitialMetadataKey: (work, check) => keys.withExistingDeviceSetupInitialMetadataKey(scope => work({ ...scope, addMetadataKey: (bytes, added) => scope.addMetadataKey(bytes, () => { added(); throw 0; }) }), check) }; };
 expect(await h.resume()).toMatchObject({ metadataKey: 'added', hello: 'unstaged', store: 'unclaimed', held: 'storage-error' });
 const actual = (await protectedValue(h, metaKeyName))!; expect(actual).toHaveLength(32); expect(await probeDeviceSetupStore(h.factory, h.row.device)).toBe('absent');
 h.resumePorts.keyStoreFor = provider; expect(await h.resume()).toMatchObject({ metadataKey: 'present', hello: 'staged', store: 'claimed', held: null });
 expect(await protectedValue(h, metaKeyName)).toEqual(actual); actual.fill(0);
});
it('does not retry a malformed metadata-key RNG result or create a Store', async () => {
 const h = await resumeFixture('reserved'), draws = vi.spyOn(h.rng, 'bytes').mockReturnValue(new Uint8Array(31));
 expect(await h.resume()).toMatchObject({ metadataKey: 'unknown', store: 'unclaimed', hello: 'unstaged', held: 'invalid-local-state' });
 expect(draws).toHaveBeenCalledTimes(1); expect(await protectedValue(h, metaKeyName)).toBeNull(); expect(await probeDeviceSetupStore(h.factory, h.row.device)).toBe('absent');
});
it('holds a validly sealed different ceremony instead of treating key possession as exact bootstrap ownership', async () => {
 const h = await resumeFixture('v3'), keys = h.keys(h.profile); await keys.unlockGrace();
 const device = (await readDeviceKey(keys))!, meta = (await keys.get(metaKeyName))!, bootBytes = (await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!, boot = JSON.parse(fromUtf8(bootBytes)); keys.lock();
 const resources = new OpeningScope(), vault = createMetaVault(meta, h.rng), codec = createDeviceSetupMetadata({ device, person: h.row.person, vault, scope: resources, check: () => {} });
 let image: ReturnType<typeof sealDeviceSetupTargetInitial>;
 try { image = sealDeviceSetupTargetInitial({ input: { profile: h.profile, reservation: h.row.deviceSetup!, person: h.row.person, device: h.row.device, ceremony: 'ee'.repeat(16), qr: h.qr, inner: boot.inner, wire: boot.wire, highWater: NOW }, codec, check: () => {} }); }
 finally { resources.cancel(); vault.wipe(); device.secretKey.fill(0); bootBytes.fill(0); }
 await mutate(h, ['meta'], tx => { const store = tx.objectStore('meta'); store.clear(); store.put('3', META.schema); for (const [name, value] of Object.entries(image.meta)) store.put(value, name); });
 const before = await snapshot(h); expect(await h.resume()).toMatchObject({ store: 'unclaimed', hello: 'unstaged', held: 'invalid-local-state' }); expect(await snapshot(h)).toEqual(before); expect(h.stage).not.toHaveBeenCalled();
});
it('classifies unknown physical metadata names before requesting their native payload', async () => {
 const h = await resumeFixture('v3'); await mutate(h, ['meta'], tx => tx.objectStore('meta').put(new Uint8Array(1024 * 1024), 'unknown'));
 const before = await snapshot(h), get = vi.spyOn(IDBObjectStore.prototype, 'get');
 const result = await h.resume();
 expect(get.mock.calls.filter((args, index) => (get.mock.contexts[index] as IDBObjectStore).name === 'meta' && args[0] === 'unknown')).toHaveLength(0);
 expect(result).toMatchObject({ hello: 'unstaged', held: 'invalid-local-state' });
 expect(await snapshot(h)).toEqual(before);
});
it('does not infer Store ownership from native presence at the reserved device prefix', async () => {
 const h = await resumeFixture('meta'), foreign = await claimDeviceSetupStore(h.factory, h.row.device); foreign.close(); const before = await snapshot(h);
 expect(await h.resume()).toMatchObject({ store: 'unclaimed', hello: 'unstaged', migrated: false, held: 'invalid-local-state' });
 expect(await snapshot(h)).toEqual(before); expect(h.stage).not.toHaveBeenCalled(); expect(h.migrate).not.toHaveBeenCalled();
});
it('does not add a metadata key when the actual signer changes during retained native encryption', async () => {
 const h = await resumeFixture('reserved'), entered = deferred(), release = deferred(), encrypt = crypto.subtle.encrypt.bind(crypto.subtle), add = vi.spyOn(IDBObjectStore.prototype, 'add');
 vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return encrypt(...args); });
 const running = h.resume();
 try { await entered.promise; Object.defineProperty(h.signer, 'pubkey', { value: h.f.people.dad.pubkey, configurable: true }); }
 finally { release.resolve(); }
 expect(await running).toMatchObject({ held: 'signer-mismatch', metadataKey: 'unknown', store: 'unclaimed', hello: 'unstaged' });
 expect(add.mock.calls).toHaveLength(0); expect(await protectedValue(h, metaKeyName)).toBeNull(); expect(await probeDeviceSetupStore(h.factory, h.row.device)).toBe('absent');
});
it('rejects clock rollback below the authenticated sealed index highWater', async () => {
 const h = await resumeFixture('v3'), keys = h.keys(h.profile); await keys.unlockGrace();
 const device = (await readDeviceKey(keys))!, meta = (await keys.get(metaKeyName))!; keys.lock();
 const resources = new OpeningScope(), vault = createMetaVault(meta, h.rng), codec = createDeviceSetupMetadata({ device, person: h.row.person, vault, scope: resources, check: () => {} });
 let sealed: string;
 try { const raw = await rawDatabase(h.factory, h.row.device); let original: string; try { original = await rawMeta(raw, DEVICE_SETUP_INDEX_META_NAME) as string; } finally { raw.close(); }
  const index = codec.openIndex(original); sealed = codec.sealIndex({ ...index, highWater: NOW + 120 });
 } finally { resources.cancel(); vault.wipe(); device.secretKey.fill(0); }
 await mutate(h, ['meta'], tx => tx.objectStore('meta').put(sealed, DEVICE_SETUP_INDEX_META_NAME));
 const before = await snapshot(h); expect(await h.resume()).toMatchObject({ held: 'clock-rollback', hello: 'unstaged' }); expect(h.stage).not.toHaveBeenCalled(); expect(await snapshot(h)).toEqual(before);
});
it('rejects clock rollback below the original staged hello storedAt', async () => {
 const h = await resumeFixture('staged');
 await mutate(h, ['events', 'outbox'], tx => {
  for (const name of ['events', 'outbox']) { const store = tx.objectStore(name), cursor = store.openCursor(); cursor.onsuccess = () => { if (cursor.result) cursor.result.update({ ...cursor.result.value, ...(name === 'events' ? { storedAt: NOW + 120 } : { createdAt: NOW + 120 }) }); }; }
 });
 const before = await snapshot(h); expect(await h.resume()).toMatchObject({ held: 'clock-rollback', hello: 'unstaged' }); expect(h.stage).not.toHaveBeenCalled(); expect(await snapshot(h)).toEqual(before);
});
for (const boundary of ['metadata', 'claim', 'migration', 'stage'] as const) it(`credits actual ${boundary} completion before callback-triggered cancellation`, async () => {
 const h = await resumeFixture(boundary === 'metadata' ? 'reserved' : boundary === 'claim' ? 'meta' : boundary === 'migration' ? 'v1' : 'v3');
 if (boundary === 'metadata') {
  const provider = h.resumePorts.keyStoreFor;
  h.resumePorts.keyStoreFor = profile => { const keys = provider(profile); return { withExistingDeviceSetupInitialMetadataKey: (work, check) => keys.withExistingDeviceSetupInitialMetadataKey(scope => work({ ...scope, addMetadataKey: (bytes, added) => scope.addMetadataKey(bytes, () => { h.scope.cancel(); added(); }) }), check) }; };
 }
 if (boundary === 'claim') { const original = h.resumePorts.claimStore; h.resumePorts.claimStore = (device, meta, claimed, check) => original(device, meta, () => { h.scope.cancel(); claimed(); }, check); }
 if (boundary === 'migration') { const original = h.resumePorts.migrateStore; h.resumePorts.migrateStore = (device, version, meta, migrated, check) => original(device, version, meta, () => { h.scope.cancel(); migrated(); }, check); }
 if (boundary === 'stage') { const original = h.resumePorts.stageHello; h.resumePorts.stageHello = (device, meta, event, queue, staged, check) => original(device, meta, event, queue, () => { h.scope.cancel(); staged(); }, check); }
 expect(await h.resume()).toMatchObject({ held: 'cancelled', metadataKey: boundary === 'metadata' ? 'added' : 'present',
  store: boundary === 'metadata' ? 'unclaimed' : 'claimed', migrated: boundary === 'migration', hello: boundary === 'stage' ? 'staged' : 'unstaged' });
 expect(h.keys(h.profile).isLocked()).toBe(true);
});

// A keychain that did not answer on a paused set-up's continuation is told as that, plain or inside a failed cleanup's AggregateError; a person's cancel stays cancelled.
it('holds a continuation for the keychain when it did not answer, and keeps cancel and other failures as they were', async () => {
  const named = (name: string): Error => Object.assign(new Error(name), { name });
  for (const [make, reason] of [[() => named('KeychainUnavailable'), 'keychain'], [() => new AggregateError([named('KeychainUnavailable'), named('KeychainUnavailable')], 'cleanup'), 'keychain'],
    [() => new AggregateError([new Error('a'), named('QuotaExceededError')], 'cleanup'), 'storage-error']] as const) {
    const h = await resumeFixture('v3');
    h.resumePorts.keyStoreFor = () => ({ withExistingDeviceSetupInitialMetadataKey: async () => { throw make(); } });
    expect(await h.resume()).toMatchObject({ kind: 'pending', held: reason });
  }
  const h = await resumeFixture('v3');
  h.resumePorts.keyStoreFor = () => ({ withExistingDeviceSetupInitialMetadataKey: async () => { h.scope.cancel(); throw named('KeychainUnavailable'); } });
  expect(await h.resume()).toMatchObject({ kind: 'pending', held: 'cancelled' });
});
