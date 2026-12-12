import { IDBDatabase, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fakeSigner } from '../../../test/fake-signer';
import { readFactTags } from '../core/events/fact-event';
import { verifySignedEvent } from '../core/events/event';
import { parseWire, wireJson } from '../core/events/wire';
import { deviceItemId } from '../core/facts/fields';
import { rootFingerprint } from '../core/keys/vault';
import { rootsIndexName } from '../core/keys/keyring';
import { utf8 } from '../core/bytes';
import { OpeningScope } from '../core/opening';
import { DEVICE_SETUP_META_PREFIX, DEVICE_SETUP_JOURNAL_META_PREFIX } from '../core/keys/meta-seal';
import { dbName } from '../core/store/store';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots, KEYS_DB, VALUES_STORE, GRACE_STORE } from '../platform/browser/keystore-storage';
import * as receiptModule from '../platform/browser/device-setup-native-removal-receipt';
import * as storeModule from '../platform/idb/device-setup-removal-store';
import * as historyModule from '../core/sync/device-setup-history-closure';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { openIdbStore } from '../platform/idb/idb-store';
import { initializeDeviceSetupTarget, DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots } from './device-setup-target-install';
import { completeDeviceSetupTarget } from './device-setup-target-complete';
import { removeDeviceSetupTarget, DeviceSetupRemovalHeld } from './device-setup-removal-initial';
import { writerLockName } from './key-names';
import { inspectDeviceSetupTargetRoute, discoverDeviceSetupTargetRoute } from './device-setup-target-route';
import { clearDeviceSetupReservation } from '../platform/browser/device-setup-clear-reservation';
import { retireDeviceSetupTarget } from './device-setup-target-retire';
import { markDeviceSetupRemovalIntent } from '../platform/browser/device-setup-removal-intent';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function open(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => { const request = factory.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function routeFixture(phase: 'initial' | 'pending' | 'installing' | 'partial' | 'installed' | 'completed' = 'completed', foreign = false) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
  const db = await openDeviceDb({ factory: base.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; },
    getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const grace = idbGraceSlots(base.factory), keys = new Map<string, ReturnType<typeof profileKeyStore>>();
  const keyStoreFor = (profile: string) => { let key = keys.get(profile); if (!key) { key = profileKeyStore({ idb: base.factory, profileId: profile, strings, grace, locks: base.locks,
    rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profile, key); } return key; };
  cleanup.push(() => { for (const key of keys.values()) key.lock(); });
  const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture source issue');
  const target = await initializeDeviceSetupTarget({ ...base.ports, db, keyStoreFor }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
  if (target.kind !== 'pending' || target.store !== 'claimed' || target.hello !== 'staged' || target.held !== null) throw Error('native target fixture initialization');
  const row = (await db.profile(target.profile))!, key = keyStoreFor(row.id), scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const store = await openIdbStore({ factory: base.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  let original!: { wire: string };
  await key.withExistingDeviceSetupReadKey(async scope => { const bytes = (await scope.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY))!; original = JSON.parse(new TextDecoder().decode(bytes)); }, () => {});
  const signer = fakeSigner({ key: base.s.fx.people.mum.key, clock: base.clock });
  if (phase !== 'initial') {
    const accepted = await base.source.acceptDeviceSetupSourceHello(original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
    const bound = await base.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
    const staged = await base.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
    const tiers = new Set([base.s.fx.vaults.mum, base.s.fx.vaults.sam, base.s.fx.vaults.ada].flatMap(vault => Object.values(vault.tiers)));
    const incoming = (await base.sourceStore.events()).filter(event => event.kind === 4460 && (foreign || tiers.has(readFactTags(verifySignedEvent(parseWire(event.wire))!)!.tierId))
      || event.kind === 1059 && verifySignedEvent(parseWire(event.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === row.device));
    await store.commit({ events: { put: incoming.map(event => ({ ...event, authored: false, imported: true })) } });
    if (!['initial', 'pending'].includes(phase)) await prepareDeviceSetupTargetInstallation({ db, locks: base.locks, rng: base.ports.rng, signer, keyStoreFor,
      withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: base.factory, device, work, check }) }, row.id, target.reservation, base.s.fx.recordEvents.map(wireJson), { scope, check() {} });
    if (phase === 'installed' || phase === 'completed') await installDeviceSetupTargetRoots({ db, locks: base.locks, signer, keyStoreFor,
      withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: base.factory, device, work, check }) }, row.id, target.reservation, { scope, check() {} });
    if (phase === 'partial') { const vault = base.s.fx.vaults.mum; await key.unlockGrace(); try { await key.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([rootFingerprint(vault.root)]))); } finally { key.lock(); } }
    if (phase === 'completed') await completeDeviceSetupTarget({ db, locks: base.locks, signer, rng: base.ports.rng, keyStoreFor,
      withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory: base.factory, device, work, check }) }, row.id, target.reservation, { scope, check() {} });
  }
  const ports = { db, factory: base.factory, strings, locks: base.locks };
  const run = (check: () => void = () => {}) => removeDeviceSetupTarget(ports, row.id, target.reservation, { scope, check });
  const image = () => readDeviceSetupRemovalImage({ factory: base.factory, device: row.device, check() {} });
  return { base, row, key, db, slots, strings, store, scope, signer, ports, run, image };
}

const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
for (const [phase, expected] of [['initial', 'initial'], ['pending', 'incoming'], ['installing', 'installing'], ['partial', 'installing'], ['installed', 'installing'], ['completed', 'completed']] as const) {
  it('authenticates actual native ' + phase + ' as ' + expected + ' without changing any captured state', async () => {
    const h = await routeFixture(phase), before = await h.image(), hash = deviceSetupRemovalImageDigest(before, () => {}), slots = [...h.slots], row = await h.db.profile(h.row.id);
    expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).toBe(expected);
    expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(hash); expect([...h.slots]).toEqual(slots); expect(await h.db.profile(h.row.id)).toEqual(row);
    const held = await h.base.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held?.release();
  });
}
for (const phase of ['initial', 'pending', 'completed'] as const) it('routes a ' + phase + ' target that holds a session value (spec 01 §2), and one without', async () => {
  const h = await routeFixture(phase), expected = phase === 'pending' ? 'incoming' : phase;
  await h.key.unlockGrace(); await h.key.put('session', utf8('11'.repeat(32))); h.key.lock();
  expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).toBe(expected);
  await h.key.unlockGrace(); await h.key.delete('session'); h.key.lock();
  expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).toBe(expected);
});
it('authenticates an original protected absent-store image as initial without creating the missing database', async () => {
  const h = await routeFixture('initial'); await h.store.close();
  await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(dbName(h.row.device)); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).toBe('initial');
  await expect(h.image()).rejects.toHaveProperty('reason', 'absent');
});
it('a pending journal with unauthenticated extra history holds instead of selecting initial continuation', async () => {
  const h = await routeFixture('initial'); await h.store.commit({ events: { put: [{ id: 'e'.repeat(64), wire: '{}', kind: 4460, author: h.row.person, v: null, c: null, authored: false, storedAt: 0 }] } });
  const hash = deviceSetupRemovalImageDigest(await h.image(), () => {});
  await expect(inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).rejects.toBeInstanceOf(Error);
  expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(hash);
});
it('a foreign authenticated history image holds instead of selecting initial or later continuation', async () => {
  const h = await routeFixture('pending', true);
  await expect(inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).rejects.toBeInstanceOf(Error);
});
it('a completed image with changed sealed phase metadata holds and leaves its native image intact', async () => {
  const h = await routeFixture('completed'), names = await h.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192);
  const name = names.names.find(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))!; expect(name).toBeTypeOf('string'); const value = (await h.store.meta(name))!;
  await h.store.commit({ meta: { [name]: value.slice(0, Math.floor(value.length / 2)) + (value[Math.floor(value.length / 2)] === 'A' ? 'B' : 'A') + value.slice(Math.floor(value.length / 2) + 1) } }); const hash = deviceSetupRemovalImageDigest(await h.image(), () => {});
  await expect(inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).rejects.toBeInstanceOf(Error);
  expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(hash);
});
it('a genuine removal intent is held before any key/Store provider lookup', async () => {
  const h = await routeFixture('completed'); await markDeviceSetupRemovalIntent({ factory: h.ports.factory, expected: h.row, check() {}, marked() {} });
  const lookup = vi.fn(() => h.ports.factory), ports = { ...h.ports, get factory() { return lookup(); } };
  await expect(inspectDeviceSetupTargetRoute(ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).rejects.toHaveProperty('reason', 'removing'); expect(lookup).not.toHaveBeenCalled();
});
it('pre-cancelled routing refuses before evaluating caller reference or port getters', async () => {
  const scope = new OpeningScope(); scope.cancel(); const lookup = vi.fn();
  const ports = Object.defineProperty({}, 'db', { get: lookup }) as Parameters<typeof inspectDeviceSetupTargetRoute>[0];
  await expect(inspectDeviceSetupTargetRoute(ports, 'a'.repeat(32), 'b'.repeat(32), { scope, check() {} })).rejects.toHaveProperty('name', 'AbortError'); expect(lookup).not.toHaveBeenCalled();
});
it('a retained profile writer makes routing busy without reading the native image', async () => {
  const h = await routeFixture('initial'), held = (await h.base.locks.tryHold(writerLockName(h.row.device)))!;
  try { await expect(inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).rejects.toHaveProperty('reason', 'busy'); } finally { await held.release(); }
});
it('routing readiness waits actual profile release after its successful read-only authentication', async () => {
  const h = await routeFixture('initial'), free = deferred<void>(), entered = deferred<void>(); let finished = false;
  const locks = { withLock: h.base.locks.withLock, async tryHold(name: string) { const held = await h.base.locks.tryHold(name); return held && { async release() { entered.resolve(); await free.promise; await held.release(); } }; } };
  const job = inspectDeviceSetupTargetRoute({ ...h.ports, locks }, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} }).then(value => { finished = true; return value; });
  try { await entered.promise; await tick(); expect(finished).toBe(false); } finally { free.resolve(); } expect(await job).toBe('initial');
});
it.each([false, null, 0])('actual profile release failure %s cannot become routing readiness', async cause => {
  const h = await routeFixture('initial'); const locks = { withLock: h.base.locks.withLock, async tryHold(name: string) { const held = await h.base.locks.tryHold(name); return held && { async release() { await held.release(); throw cause; } }; } };
  expect(await outcome(inspectDeviceSetupTargetRoute({ ...h.ports, locks }, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} }))).toEqual({ error: cause });
});

async function interruptedClear() {
  const h = await routeFixture('completed');
  const clearing = retireDeviceSetupTarget({ db: h.db, locks: h.base.locks, signer: h.signer, rng: h.base.ports.rng,
    keyStoreFor: () => h.key,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.ports.factory, device, work, check }),
    clearReservation: async (expected, cleared, check) => { await clearDeviceSetupReservation({ factory: h.ports.factory, expected, cleared, check }); throw false; },
  }, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} });
  await expect(clearing).rejects.toMatchObject({ cause: false, knownCleared: true, knownRetired: false });
  expect(Object.hasOwn((await h.db.profile(h.row.id))!, 'deviceSetup')).toBe(false); return h;
}
it('a warm original reference can continue only authenticated completed retirement after actual compare-clear', async () => {
  const h = await interruptedClear(), hash = deviceSetupRemovalImageDigest(await h.image(), () => {});
  expect(await inspectDeviceSetupTargetRoute(h.ports, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} })).toBe('completed');
  expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(hash);
});
it('cold recovery discovers the original reference inside the same protected native image owner', async () => {
  const h = await interruptedClear(), hash = deviceSetupRemovalImageDigest(await h.image(), () => {}), slots = [...h.slots];
  expect(await discoverDeviceSetupTargetRoute(h.ports, h.row.id, { scope: h.scope, check() {} })).toEqual({ profile: h.row.id, reservation: h.row.deviceSetup!, route: 'completed' });
  expect(deviceSetupRemovalImageDigest(await h.image(), () => {})).toBe(hash); expect([...h.slots]).toEqual(slots);
});
it('an unmarked completed target rejects a transplanted reference rather than selecting retirement', async () => {
  const h = await interruptedClear(); await expect(inspectDeviceSetupTargetRoute(h.ports, h.row.id, 'f'.repeat(32), { scope: h.scope, check() {} })).rejects.toBeInstanceOf(Error);
});
it('discovery of a still-marked incoming target remains incoming and never uses initial continuation', async () => {
  const h = await routeFixture('pending'); expect(await discoverDeviceSetupTargetRoute(h.ports, h.row.id, { scope: h.scope, check() {} })).toEqual({ profile: h.row.id, reservation: h.row.deviceSetup!, route: 'incoming' });
});
it('a real completed retirement remains ordinarily retired rather than being rediscovered as private readiness', async () => {
  const h = await interruptedClear();
  await retireDeviceSetupTarget({ db: h.db, locks: h.base.locks, signer: h.signer, rng: h.base.ports.rng, keyStoreFor: () => h.key,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.ports.factory, device, work, check }),
    clearReservation: (expected, cleared, check) => clearDeviceSetupReservation({ factory: h.ports.factory, expected, cleared, check }),
  }, h.row.id, h.row.deviceSetup!, { scope: h.scope, check() {} });
  await expect(discoverDeviceSetupTargetRoute(h.ports, h.row.id, { scope: h.scope, check() {} })).rejects.toBeInstanceOf(Error);
});

it.each(['initial', 'pending', 'installing'] as const)('an unmarked %s image never selects initial or installation continuation', async phase => {
  const h = await routeFixture(phase), profile = await h.db.profile(h.row.id); const { deviceSetup: _marker, ...unmarked } = profile!;
  const ports = { ...h.ports, db: { profile: async () => unmarked } };
  await expect(discoverDeviceSetupTargetRoute(ports, h.row.id, { scope: h.scope, check() {} })).rejects.toHaveProperty('reason', 'unsupported-image');
  expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
