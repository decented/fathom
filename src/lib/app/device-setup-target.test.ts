import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { fromUtf8, toHex } from '../core/bytes';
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
import { captureDeviceSetupTargetPending } from '../core/sync/device-setup-target-pending';
import { openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore, type ProfileKeyStore } from '../platform/browser/keystore';
import { memoryGraceSlots } from '../platform/browser/keystore-storage';
import { checkAllowAlways } from '../platform/browser/signer';
import { claimDeviceSetupStore, probeDeviceSetupStore } from '../platform/idb/device-setup-fresh-store';
import { claimDeviceSetupTargetStore } from '../platform/idb/device-setup-target-store';
import { openIdbStore } from '../platform/idb/idb-store';
import { memoryDeviceDb } from './device-db-memory';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, initializeDeviceSetupTarget, type DeviceSetupTargetPorts, type DeviceSetupTargetKeyScope } from './device-setup-target';
import { firstRunNeeds } from './first-run';
import { readDeviceKey, writerLockName, readSignerConnection } from './key-names';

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
  const stores = new Map<string, ProfileKeyStore>();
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

for (const native of [false, true]) it(`creates a gated pending profile and atomically staged genuine hello without ordinary family state (${native ? 'native' : 'memory'} registry)`, async () => {
  const h = await fixture(native), result = await h.run(); expect(result).toMatchObject({ kind: 'pending', profile: h.profile, store: 'claimed', hello: 'staged', held: null });
  const row = (await h.db.profile(h.profile))!; expect(row.deviceSetup).toHaveLength(32); expect(row.person).toBe(h.f.people.mum.pubkey); expect(row.device).toBe(h.predicted.pubkey); expect(firstRunNeeds(row)).toBe('none');
  expect(row.familyId).toBeUndefined(); expect(row.anchor).toBeUndefined(); expect(h.close).toHaveBeenCalledTimes(1);
  const keys = h.keys(h.profile); expect(keys.isLocked()).toBe(true); await keys.unlockGrace();
  const device = (await readDeviceKey(keys))!; cleanup.push(() => { device.secretKey.fill(0); });
  const meta = (await keys.get(metaKeyName))!; expect(meta).toHaveLength(32);
  const vault = createMetaVault(meta, null), scope = new OpeningScope(); cleanup.push(() => { scope.cancel(); vault.wipe(); });
  const store = await openIdbStore({ factory: h.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  const reads = new DeviceSetupReads(store, scope, () => {}), codec = createDeviceSetupMetadata({ device, person: row.person, vault, scope, check: () => {} });
  const loaded = await loadDeviceSetupMetadata(reads, codec); expect(loaded.journals).toHaveLength(1);
  const pending = captureDeviceSetupTargetPending({ stored: loaded.journals[0]!, expected: { profile: row.id, reservation: row.deviceSetup! }, codec, check: () => {} });
  const events = await store.events(), queues = await store.outbox(); expect(events).toHaveLength(1); expect(queues).toHaveLength(1);
  expect(events[0]).toMatchObject({ id: pending.hello.outer.id, wire: pending.hello.wire, kind: 1059, authored: false }); expect(queues[0]).toMatchObject({ ref: pending.hello.outer.id, type: 'event', relays: {} });
  const opened = openDeviceSetupMessage(events[0]!.wire, h.f.devices.mumPhone, scope, () => {}); expect(opened.kind).toBe('hello'); expect(opened.inner.id).toBe(pending.hello.inner.id);
  for (const name of [META.anchor, META.familyId, META.records, META.counter, META.highWater]) expect(await store.meta(name)).toBeNull();
  const bootstrap = (await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!; const boot = JSON.parse(fromUtf8(bootstrap)); bootstrap.fill(0); expect(boot.profile).toBe(row.id); expect(boot.qr).toBe(h.qr); expect(boot.wire).toBe(pending.hello.wire);
  await expect(openFathom({ store, keyStore: keys, locks: h.locks, device, person: row.person, rng: h.rng, clock: h.clock, signer: null })).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
  await reads.drain();
});

it('pairs on a new session key, stored before the pairing and beside the URI, never on the device key (spec 01 §2)', async () => {
  const h = await fixture(); let client = '', stored: Uint8Array | null = null;
  h.ports.pairSigner = async (args) => { client = args.client.pubkey; stored = args.client.secretKey.slice(); return { signer: h.signer, bunkerUri: 'bunker://' + h.f.people.mum.pubkey + '?relay=wss%3A%2F%2Frelay.primal.net' }; };
  expect(await h.run()).toMatchObject({ kind: 'pending', held: null });
  const row = (await h.db.profile(h.profile))!; expect(client).toMatch(/^[0-9a-f]{64}$/); expect(client).not.toBe(row.device); expect(client).not.toBe(row.person);
  const keys = h.keys(h.profile); await keys.unlockGrace();
  const read = await readSignerConnection(keys); keys.lock();
  if (read.kind !== 'connected') throw Error('not connected');
  expect(read.client.pubkey).toBe(client); expect(read.client.secretKey).toEqual(stored);
});
it('rejects an actual preexisting native Store before key lookup, protected writes or signer pairing', async () => {
  const h = await fixture(), collided = await claimDeviceSetupStore(h.factory, h.predicted.pubkey); collided.close();
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'namespace-collision' }); expect(h.keys).not.toHaveBeenCalled(); expect(h.pair).not.toHaveBeenCalled(); expect(await h.db.profiles()).toEqual([]);
});
it('holds an actual existing same-person row before key lookup or pairing', async () => {
  const h = await fixture(); await h.db.addProfile({ id: '99'.repeat(16), person: h.f.people.mum.pubkey, device: '77'.repeat(32), role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'namespace-collision' }); expect(h.keys).not.toHaveBeenCalled(); expect(h.pair).not.toHaveBeenCalled();
});
for (const native of [false, true]) it(`a same-person profile added while the person approves in the signer is the collision, not "storage may be full" (R11-03, ${native ? 'native' : 'memory'} registry)`, async () => {
  const h = await fixture(native), pair = h.pair.getMockImplementation()!;
  h.pair.mockImplementation(async (...args) => {
    await h.db.addProfile({ id: '99'.repeat(16), person: h.f.people.mum.pubkey, device: '77'.repeat(32), role: 'adult', name: 'Ada', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
    return pair(...args);
  });
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'namespace-collision' }); expect(h.close).toHaveBeenCalledTimes(1);
  expect((await h.db.profiles()).map(row => row.id)).toEqual(['99'.repeat(16)]);
});
it('refuses actual wrong paired identity before registry reservation and cleans only its fresh key namespace', async () => {
  const h = await fixture(), wrong = Object.assign(fakeSigner({ key: h.f.people.dad.key, clock: h.clock }), { close: h.close }); h.pair.mockResolvedValue({ signer: wrong, bunkerUri: 'bunker://' + wrong.pubkey });
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'signer-mismatch' }); expect(await h.db.profiles()).toEqual([]); expect(h.close).toHaveBeenCalledTimes(1);
  expect([...h.slots]).toEqual([['fathom-' + h.profile + '.deviceSetupIncarnation', 'v1']]); expect(await h.grace.slot('fathom-' + h.profile).get()).toBeNull();
});
for (const property of ['signer', 'pubkey', 'bunkerUri'] as const) it(`fences cancellation from the paired ${property} getter and closes the captured connection under its writer`, async () => {
  const h = await fixture(), permission = vi.fn(checkAllowAlways), entered = deferred(), release = deferred();
  h.ports.checkAllowAlways = permission;
  const paired = { signer: h.signer, bunkerUri: 'bunker://' + h.signer.pubkey };
  const owner = property === 'pubkey' ? h.signer : paired;
  const value = property === 'pubkey' ? h.signer.pubkey : paired[property];
  const getter = vi.fn(() => { h.scope.cancel(); return value; });
  Object.defineProperty(owner, property, { configurable: true, get: getter });
  h.pair.mockResolvedValue(paired);
  h.close.mockImplementation(async () => { entered.resolve(); await release.promise; });
  const running = h.run(); await entered.promise;
  expect(await h.locks.tryHold('fathom-write-' + dbName(h.predicted.pubkey))).toBeNull();
  expect(await h.locks.tryHold('fathom-keystore-' + h.profile)).toBeNull();
  release.resolve(); expect(await running).toEqual({ kind: 'refused', reason: 'cancelled' });
  expect(permission).not.toHaveBeenCalled(); expect(getter).toHaveBeenCalledTimes(1); expect(h.close).toHaveBeenCalledTimes(1); expect(await h.db.profiles()).toEqual([]);
});
it('captures paired signer and URI once rather than validating and using different getter results', async () => {
  const h = await fixture(), signerGet = vi.fn(() => h.signer), uri = 'bunker://' + h.signer.pubkey, uriGet = vi.fn(() => uri);
  const paired = Object.defineProperties({}, { signer: { get: signerGet }, bunkerUri: { get: uriGet } });
  h.pair.mockResolvedValue(paired as { signer: typeof h.signer; bunkerUri: string });
  expect(await h.run()).toMatchObject({ kind: 'pending', hello: 'staged', held: null });
  expect(signerGet).toHaveBeenCalledTimes(1); expect(uriGet).toHaveBeenCalledTimes(1); expect(h.close).toHaveBeenCalledTimes(1);
});
it('refuses a reserved namespace mutation from the final commit getter before staging the hello', async () => {
  const h = await fixture(), claim = h.ports.claimStore;
  let mutation: Promise<void> | undefined;
  const profile = h.db.profile.bind(h.db);
  vi.spyOn(h.db, 'profile').mockImplementation(async id => { await mutation; return profile(id); });
  h.ports.claimStore = async (...args) => {
    const store = await claim(...args), commit = store.commit;
    Object.defineProperty(store, 'commit', { get() { mutation = commit.call(store, { meta: { 'device-setup:orphan': 'unexpected' } }); return commit; } });
    return store;
  };
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'unstaged', held: 'storage-error' });
  const store = await openIdbStore({ factory: h.factory, devicePubkey: h.predicted.pubkey }); cleanup.push(() => store.close());
  expect(await store.meta('device-setup:orphan')).toBe('unexpected'); expect(await store.events()).toEqual([]); expect(await store.outbox()).toEqual([]);
});
it('retains registry durability when actual reservation succeeds after logical cancellation, without claiming a Store', async () => {
  const h = await fixture(true), reserve = h.db.reserveDeviceSetupProfile.bind(h.db);
  vi.spyOn(h.db, 'reserveDeviceSetupProfile').mockImplementation(async (...args) => { const row = await reserve(...args); h.scope.cancel(); return row; });
  expect(await h.run()).toMatchObject({ kind: 'pending', profile: h.profile, store: 'unclaimed', hello: 'unstaged', held: 'cancelled' });
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32); expect(await probeDeviceSetupStore(h.factory, h.predicted.pubkey)).toBe('absent'); expect(await h.grace.slot('fathom-' + h.profile).get()).not.toBeNull(); expect(h.keys(h.profile).isLocked()).toBe(true);
});
it('retains positively claimed schema and sealed seed when cancellation follows actual native claim, before migration', async () => {
  const h = await fixture(true);
  h.ports.claimStore = (device, meta, claimed, check) => claimDeviceSetupTargetStore({ factory: h.factory, device, meta,
    claimed() { claimed(); h.scope.cancel(); }, check });
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'unstaged', held: 'cancelled' });
  const raw = await rawDatabase(h.factory, h.predicted.pubkey); cleanup.push(() => raw.close());
  expect(raw.version).toBe(1); expect(raw.objectStoreNames.contains('fact-meta')).toBe(false); expect(await rawMeta(raw, DEVICE_SETUP_INDEX_META_NAME)).toMatch(/^m1:/);
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32); expect(await h.grace.slot('fathom-' + h.profile).get()).not.toBeNull();
});
it('keeps its atomically seeded v1 after an actual native migration abort', async () => {
  const h = await fixture(), create = IDBDatabase.prototype.createObjectStore;
  vi.spyOn(IDBDatabase.prototype, 'createObjectStore').mockImplementation(function (this: IDBDatabase, name, options) {
    if (this.name === dbName(h.predicted.pubkey) && name === 'fact-meta') throw new Error('controlled migration failure');
    return create.call(this, name, options);
  });
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'unstaged', held: 'storage-error' });
  const raw = await rawDatabase(h.factory, h.predicted.pubkey); cleanup.push(() => raw.close());
  expect(raw.version).toBe(1); expect(raw.objectStoreNames.contains('fact-meta')).toBe(false); expect(await rawMeta(raw, DEVICE_SETUP_INDEX_META_NAME)).toMatch(/^m1:/);
  expect(await h.grace.slot('fathom-' + h.profile).get()).not.toBeNull();
});
it('rolls back the complete actual hello transaction on native outbox failure while retaining its initial seed', async () => {
  const h = await fixture(), put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    if (this.name === 'outbox') throw new Error('controlled outbox failure');
    return key === undefined ? put.call(this, value) : put.call(this, value, key);
  });
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'unstaged', held: 'storage-error' });
  const store = await openIdbStore({ factory: h.factory, devicePubkey: h.predicted.pubkey }); cleanup.push(() => store.close());
  expect(await store.events()).toEqual([]); expect(await store.outbox()).toEqual([]); expect(await store.meta(DEVICE_SETUP_INDEX_META_NAME)).toMatch(/^m1:/);
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32);
});
it('reports actual hello durability when cancellation arrives immediately after its actual commit', async () => {
  const h = await fixture(), claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => { const store = await claim(...args), commit = store.commit; store.commit = async write => { await commit.call(store, write); h.scope.cancel(); }; return store; };
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: 'cancelled' });
  const store = await openIdbStore({ factory: h.factory, devicePubkey: h.predicted.pubkey }); cleanup.push(() => store.close());
  expect(await store.events()).toHaveLength(1); expect(await store.outbox()).toHaveLength(1); expect(await h.grace.slot('fathom-' + h.profile).get()).not.toBeNull();
});
it('keeps the actual staged result and key namespace through a late signer close failure', async () => {
  const h = await fixture(); h.close.mockRejectedValue(new Error('controlled close failure'));
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: 'storage-error' });
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32); expect(await h.grace.slot('fathom-' + h.profile).get()).not.toBeNull(); expect(h.keys(h.profile).isLocked()).toBe(true);
});
for (const failure of ['profile', 'meta-key'] as const) it(`holds a durable reservation on late ${failure} conflict before claiming any Store`, async () => {
  const h = await fixture(), keyStoreFor = h.ports.keyStoreFor;
  h.ports.keyStoreFor = id => {
    const keys = keyStoreFor(id);
    return { withFreshDeviceSetupKey: (key, work, check) => keys.withFreshDeviceSetupKey(key, async scope => {
      const view: DeviceSetupTargetKeyScope = { ...scope,
        async get(name) { const value = await scope.get(name); if (name === metaKeyName && failure === 'meta-key' && value) value[0] = value[0]! ^ 1; return value; },
        async put(name, value) { await scope.put(name, value); if (name === metaKeyName && failure === 'profile') await h.db.removeProfile(h.profile); },
      };
      return work(view);
    }, check) };
  };
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'unclaimed', hello: 'unstaged', held: failure === 'profile' ? 'profile-changed' : 'invalid-local-state' });
  expect(await probeDeviceSetupStore(h.factory, h.predicted.pubkey)).toBe('absent'); expect(await h.grace.slot('fathom-' + h.profile).get()).not.toBeNull();
  if (failure === 'profile') expect(await h.db.profile(h.profile)).toBeNull();
});
for (const stage of ['pair', 'permission', 'cleanup'] as const) it(`checks exact QR expiry after actual ${stage} settlement`, async () => {
  const h = await fixture();
  if (stage === 'pair') h.pair.mockImplementation(async () => { await h.clock.advance(600_000); return { signer: h.signer, bunkerUri: 'bunker://' + h.signer.pubkey }; });
  if (stage === 'permission') h.ports.checkAllowAlways = async () => { await h.clock.advance(600_000); };
  if (stage === 'cleanup') h.close.mockImplementation(async () => { await h.clock.advance(600_000); });
  expect(await h.run()).toMatchObject(stage === 'cleanup'
    ? { kind: 'pending', store: 'claimed', hello: 'staged', held: 'expired' }
    : { kind: 'refused', reason: 'expired' });
  expect(h.close).toHaveBeenCalledTimes(1);
  if (stage !== 'cleanup') { expect(await h.db.profiles()).toEqual([]); expect(await h.grace.slot('fathom-' + h.profile).get()).toBeNull(); }
});
for (const method of ['readAll', 'deletedRows'] as const) it(`holds final ${method} expiry without exposing an in-lease hello staged after the final clock callback`, async () => {
  const h = await fixture(), claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => {
    const store = await claim(...args);
    if (method === 'readAll') { const read = store.readAll; store.readAll = async () => { const value = await read.call(store); await h.clock.advance(600_000); return value; }; }
    else { const read = store.deletedRows; store.deletedRows = async () => { const value = await read.call(store); await h.clock.advance(600_000); return value; }; }
    return store;
  };
  const result = await h.run(); expect(result).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: 'expired' });
  expect(Object.keys(result).sort()).toEqual(['held', 'hello', 'kind', 'profile', 'reservation', 'store']);
  const store = await openIdbStore({ factory: h.factory, devicePubkey: h.predicted.pubkey }); cleanup.push(() => store.close());
  const keys = h.keys(h.profile); await keys.unlockGrace();
  const bootstrap = (await keys.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!, original = JSON.parse(fromUtf8(bootstrap)); bootstrap.fill(0);
  const events = await store.events(); expect(events).toHaveLength(1); expect(events[0]!.wire).toBe(original.wire);
  expect(JSON.parse(original.inner).created_at).toBe(NOW); expect(await store.outbox()).toMatchObject([{ type: 'event', ref: events[0]!.id, relays: {} }]);
  expect(await store.meta(META.anchor)).toBeNull(); expect(await store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32);
  const device = (await readDeviceKey(keys))!; cleanup.push(() => { device.secretKey.fill(0); });
  await expect(openFathom({ store, keyStore: keys, locks: h.locks, device, person: h.f.people.mum.pubkey, rng: h.rng, clock: h.clock, signer: null })).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it('retains keys and registry on a raced orphan Store collision and never migrates or seeds it', async () => {
  const h = await fixture(true), claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => { const other = await claimDeviceSetupStore(h.factory, args[0]); const tx = other.transaction('meta', 'readwrite'); tx.objectStore('meta').put('untouched', 'sentinel'); await new Promise<void>(yes => { tx.oncomplete = () => yes(); }); other.close(); return claim(...args); };
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'unclaimed', hello: 'unstaged', held: 'namespace-collision' });
  const raw = await new Promise<IDBDatabase>((yes, no) => { const open = h.factory.open(dbName(h.predicted.pubkey)); open.onsuccess = () => yes(open.result); open.onerror = () => no(open.error); });
  expect(raw.version).toBe(1); expect(await new Promise(yes => { const get = raw.transaction('meta').objectStore('meta').get('sentinel'); get.onsuccess = () => yes(get.result); })).toBe('untouched'); raw.close();
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32);
});
it('holds the native writer and key ownership through a physically late pairing and its close after cancellation', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), closing = deferred(), closed = deferred();
  h.pair.mockImplementation(async () => { entered.resolve(); await release.promise; return { signer: h.signer, bunkerUri: 'bunker://' + h.signer.pubkey }; });
  h.close.mockImplementation(async () => { closing.resolve(); await closed.promise; });
  const running = h.run(); await entered.promise; h.scope.cancel();
  expect(await h.locks.tryHold(writerLockName(h.predicted.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.predicted.pubkey))).toBeNull();
  release.resolve(); await closing.promise; expect(await h.locks.tryHold('fathom-write-' + dbName(h.predicted.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-' + h.profile)).toBeNull();
  closed.resolve(); expect(await running).toEqual({ kind: 'refused', reason: 'cancelled' }); expect(await h.db.profiles()).toEqual([]);
  const held = await h.locks.tryHold(writerLockName(h.predicted.pubkey)); expect(held).not.toBeNull(); held!.release();
});

for (const failure of [0, false, new Error('controlled profile release failure')]) it(`reports actual staged durability through throwing final profile release (${String(failure)})`, async () => {
  const h = await fixture(true), acquire = h.locks.tryHold.bind(h.locks), released = vi.fn();
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => {
    const hold = await acquire(name); if (!hold || name !== writerLockName(h.predicted.pubkey)) return hold;
    return { release() { hold.release(); released(); throw failure; } };
  });
  expect(await h.run()).toMatchObject({ kind: 'pending', profile: h.profile, store: 'claimed', hello: 'staged', held: 'storage-error' });
  expect(released).toHaveBeenCalledTimes(1); expect(h.keys(h.profile).isLocked()).toBe(true); expect(h.close).toHaveBeenCalledTimes(1);
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32);
  const store = await openIdbStore({ factory: h.factory, devicePubkey: h.predicted.pubkey }); cleanup.push(() => store.close());
  expect(await store.events()).toHaveLength(1); expect(await store.outbox()).toMatchObject([{ type: 'event', relays: {} }]);
  const available = await acquire(writerLockName(h.predicted.pubkey)); expect(available).not.toBeNull(); available!.release();
});
for (const timing of ['synchronous', 'queued', 'getter'] as const) it(`catches ${timing} profile-release cancellation after staged durability`, async () => {
  const h = await fixture(), acquire = h.locks.tryHold.bind(h.locks); let released = 0;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => {
    const hold = await acquire(name); if (!hold || name !== writerLockName(h.predicted.pubkey)) return hold;
    const release = () => { hold.release(); released++; if (timing === 'queued') queueMicrotask(() => h.scope.cancel()); else h.scope.cancel(); };
    return timing === 'getter' ? { get release() { h.scope.cancel(); return release; } } : { release };
  });
  expect(await h.run()).toMatchObject({ kind: 'pending', profile: h.profile, store: 'claimed', hello: 'staged', held: 'cancelled' });
  expect(released).toBe(1); expect(h.keys(h.profile).isLocked()).toBe(true); expect(h.close).toHaveBeenCalledTimes(1);
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32);
});
for (const reason of ['signer-mismatch', 'expired'] as const) it(`preserves first ${reason} refusal through failing signer cleanup and profile release`, async () => {
  const h = await fixture(), acquire = h.locks.tryHold.bind(h.locks);
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => {
    const hold = await acquire(name); if (!hold || name !== writerLockName(h.predicted.pubkey)) return hold;
    return { release() { hold.release(); throw false; } };
  });
  h.close.mockRejectedValue(0);
  if (reason === 'signer-mismatch') {
    const wrong = Object.assign(fakeSigner({ key: h.f.people.dad.key, clock: h.clock }), { close: h.close });
    h.pair.mockResolvedValue({ signer: wrong, bunkerUri: 'bunker://' + wrong.pubkey });
  } else h.pair.mockImplementation(async () => { await h.clock.advance(600_000); return { signer: h.signer, bunkerUri: 'bunker://' + h.signer.pubkey }; });
  expect(await h.run()).toEqual({ kind: 'refused', reason }); expect(h.close).toHaveBeenCalledTimes(1); expect(await h.db.profiles()).toEqual([]);
  expect(await h.grace.slot('fathom-' + h.profile).get()).toBeNull(); expect(h.keys(h.profile).isLocked()).toBe(true);
});

for (const timing of ['synchronous', 'queued'] as const) for (const change of ['expiry', 'rollback'] as const) it(`rechecks actual QR ${change} after ${timing} final profile release`, async () => {
  const h = await fixture(), acquire = h.locks.tryHold.bind(h.locks);
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => {
    const hold = await acquire(name); if (!hold || name !== writerLockName(h.predicted.pubkey)) return hold;
    return { release() { hold.release(); const advance = () => { void h.clock.advance(change === 'expiry' ? 600_000 : -1000); }; if (timing === 'queued') queueMicrotask(advance); else advance(); } };
  });
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: change === 'expiry' ? 'expired' : 'clock-rollback' });
  expect((await h.db.profile(h.profile))?.deviceSetup).toHaveLength(32); expect(h.keys(h.profile).isLocked()).toBe(true);
});

for (const change of ['expiry', 'rollback'] as const) it(`checks queued ${change} from the closing actual clock callback before public handoff`, async () => {
  const h = await fixture(), acquire = h.locks.tryHold.bind(h.locks), now = h.clock.nowSeconds.bind(h.clock); let triggered = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => {
    const hold = await acquire(name); if (!hold || name !== writerLockName(h.predicted.pubkey)) return hold;
    return { release() { hold.release(); vi.spyOn(h.clock, 'nowSeconds').mockImplementation(() => {
      if (!triggered) { triggered = true; queueMicrotask(() => { void h.clock.advance(change === 'expiry' ? 600_000 : -1000); }); }
      return now();
    }); } };
  });
  expect(await h.run()).toMatchObject({ kind: 'pending', store: 'claimed', hello: 'staged', held: change === 'expiry' ? 'expired' : 'clock-rollback' });
  expect(triggered).toBe(true); expect(h.keys(h.profile).isLocked()).toBe(true);
});

// A keychain that does not answer (the desktop app's `KeychainUnavailable`) is told as that, whether the refusal comes plain or inside the AggregateError a failed cleanup makes
// of it (platform/browser/device-setup-fresh-key.ts), and a reason the work gave is not lost when the cleanup fails too.
const named = (name: string): Error => Object.assign(new Error(name), { name });
const failingKeys = (h: Awaited<ReturnType<typeof fixture>>, wrap: (error: unknown) => unknown): void => {
  h.ports.keyStoreFor = profile => { const keys = h.keys(profile); return Object.assign(Object.create(keys), { withFreshDeviceSetupKey: (key: Uint8Array, work: never, check: () => void) => (keys.withFreshDeviceSetupKey as Function).call(keys, key, work, check).catch((error: unknown) => { throw wrap(error); }) }); };
};
it('says keychain for a keychain that did not answer, plain or inside the cleanup failure', async () => {
  for (const make of [() => named('KeychainUnavailable'), () => new AggregateError([named('KeychainUnavailable'), named('KeychainUnavailable')], 'Device setup key cleanup failed')]) {
    const h = await fixture();
    h.ports.keyStoreFor = () => ({ ...h.keys(h.profile), withFreshDeviceSetupKey: async () => { throw make(); } }) as never;
    expect(await h.run()).toEqual({ kind: 'refused', reason: 'keychain' });
  }
});
it('keeps the reason the work gave when the cleanup fails too, and a person\'s cancel stays cancelled', async () => {
  const h = await fixture();
  h.pair.mockRejectedValue(new Error('signer away'));
  failingKeys(h, error => new AggregateError([error, named('KeychainUnavailable')], 'Device setup key cleanup failed'));
  expect(await h.run()).toMatchObject({ kind: 'refused', reason: 'signer-unavailable' });
  const cancelled = await fixture();
  cancelled.ports.keyStoreFor = () => ({ ...cancelled.keys(cancelled.profile), withFreshDeviceSetupKey: async () => { cancelled.scope.cancel(); throw named('KeychainUnavailable'); } }) as never;
  expect(await cancelled.run()).toEqual({ kind: 'refused', reason: 'cancelled' });
});
it('says storage-error, as before, for a failure that is neither a held reason nor the keychain', async () => {
  const h = await fixture();
  h.ports.keyStoreFor = () => ({ ...h.keys(h.profile), withFreshDeviceSetupKey: async () => { throw new AggregateError([new Error('a'), named('QuotaExceededError')], 'x'); } }) as never;
  expect(await h.run()).toEqual({ kind: 'refused', reason: 'storage-error' });
});
