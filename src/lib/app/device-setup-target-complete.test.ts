import { IDBDatabase, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { verifySignedEvent } from '../core/events/event';
import { parseWire, wireJson } from '../core/events/wire';
import { epochKeyName, rootKeyName } from '../core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../core/keys/vault';
import { createMetaVault, DEVICE_SETUP_META_PREFIX, metaKeyName } from '../core/keys/meta-seal';
import { openFact, sealFact } from '../core/events/seal';
import { readFactTags } from '../core/events/fact-event';
import { insecureSeededRng } from '../core/ports';
import { utf8 } from '../core/bytes';
import { OpeningScope } from '../core/opening';
import { dbName, META } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { assertDeviceSetupOrdinaryOpening } from '../core/sync/device-setup-open-gate';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetCompleted, checkDeviceSetupTargetCompletedFloors } from '../core/sync/device-setup-target-completed';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots, type DeviceSetupTargetInstallPorts } from './device-setup-target-install';
import { completeDeviceSetupTarget, type DeviceSetupTargetCompletePorts } from './device-setup-target-complete';
import { writerLockName } from './key-names';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness(install = true) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel()); const signer = fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock });
  await prepareDeviceSetupTargetInstallation({ db: h.db, locks: h.locks, rng: h.ports.rng, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, h.s.fx.recordEvents.map(wireJson), { scope, check() {} });
  const installPorts: DeviceSetupTargetInstallPorts = { db: h.db, locks: h.locks, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) };
  if (install) await installDeviceSetupTargetRoots(installPorts, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const ports: DeviceSetupTargetCompletePorts = { db: h.db, locks: h.locks, signer, rng: h.ports.rng, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory: h.factory, device, work, check }) };
  const run = () => completeDeviceSetupTarget(ports, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const roots = [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada].map(vault => ({ vault: vault.vaultId, fp: rootFingerprint(vault.root), bytes: Uint8Array.from(vault.root.match(/../g)!, byte => parseInt(byte, 16)) }));
  cleanup.push(() => { for (const root of roots) root.bytes.fill(0); });
  return { ...h, target, bound, scope, ports, roots, run };
}
it('commits independently proved completed floors atomically while preserving blocked rows and both ordinary gates', async () => {
  const h = await harness(), rows = await h.target.store.readAll(), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const result = await h.run(); expect(result).toMatchObject({ kind: 'completed', profile: h.target.row.id, reservation: h.target.row.deviceSetup, frontierDigest: h.bound.frontier });
  expect(result.ordinary.configsDigest).toMatch(/^[0-9a-f]{64}$/); expect(result.ordinary.floorsDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(Object.keys(result.ordinary).sort()).toEqual(['configsDigest', 'floorsDigest', 'highWater']); expect(Object.isFrozen(result.ordinary)).toBe(true);
  expect(put.mock.instances.every(store => store instanceof IDBObjectStore && store.name === 'meta')).toBe(true);
  expect(await h.target.store.readAll()).toEqual(rows); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); expect(h.target.keys.isLocked()).toBe(true);
  const metaKey = new Uint8Array(32);
  await h.keyStoreFor(h.target.row.id).withExistingDeviceSetupReadKey(async scope => { const raw = await scope.get(metaKeyName); if (!raw) throw Error('fixture meta key'); try { metaKey.set(raw); } finally { raw.fill(0); } }, () => {});
  const vault = createMetaVault(new Uint8Array(metaKey), null), resources = new OpeningScope();
  const codec = createDeviceSetupMetadata({ device: h.target.device, person: h.s.fx.people.mum.pubkey, vault, scope: resources, check() {} });
  const reads = new DeviceSetupReads(h.target.store, resources, () => {});
  try {
    const stored = await loadDeviceSetupMetadata(reads, codec), completed = captureDeviceSetupTargetCompleted({ stored: stored.journals[0]!, expected: { profile: h.target.row.id, reservation: h.target.row.deviceSetup! }, codec, check() {} });
    const floors: Record<string, string> = {};
    for (const floor of completed.floors) floors[floor.name] = (await h.target.store.meta(floor.name))!;
    checkDeviceSetupTargetCompletedFloors({ completed, floors, device: h.target.device, metaKey, check() {} });
    for (const entry of stored.journals) for (const value of entry.proofs.values()) value.fill(0);
    await h.keyStoreFor(h.target.row.id).withExistingDeviceSetupReadKey(async keyStore => {
      await expect(assertDeviceSetupOrdinaryOpening({ rawStore: h.target.store, keyStore, device: h.target.device, person: h.s.fx.people.mum.pubkey, scope: resources, check() {} })).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
    }, () => {});
  } finally { await reads.drain(); resources.cancel(); vault.wipe(); metaKey.fill(0); }
});
it('refuses missing actual roots without any metadata commit', async () => {
  const h = await harness(false), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: false }); expect(put).not.toHaveBeenCalled(); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('rechecks whole floors and held rows after the actual second read-key scope settles', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let scopes = 0, changed = false;
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) {
    await keys.withExistingDeviceSetupReadKey(work, check); if (++scopes === 2) { await h.target.store.commit({ meta: { [META.familyId]: 'foreign floor' } }); changed = true; }
  } });
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: false }); expect(changed).toBe(true); expect(scopes).toBe(2); expect(await h.target.store.meta(META.familyId)).toBe('foreign floor');
});
it('withholds completion if the actual fresh read-key port rejects after its callback', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let scopes = 0;
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); if (++scopes === 2) throw 0; } });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, knownCompleted: false }); expect(scopes).toBe(2); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('keeps both writers through delayed retirement of the actual first key port and dispatches no completion while waiting', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), retired = deferred(), release = deferred(); let scopes = 0, settled = false;
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); if (++scopes === 1) { retired.resolve(); await release.promise; } } });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([retired.promise, running]);
  try {
    expect(settled).toBe(false); expect(scopes).toBe(1); expect(await h.target.store.meta(META.familyId)).toBeNull();
    expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull();
    h.scope.cancel();
  } finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ knownCompleted: false, cause: { name: 'AbortError' } }); expect(scopes).toBe(1);
});
async function negativeCut(h: Awaited<ReturnType<typeof harness>>) {
  const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor); if (!opened.ok) throw Error('fixture removal');
  const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(1, dad.root), bytes = tierKey(dad.root, epoch, tier), name = epochKeyName(tier, epoch);
  const event = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: bytes, content: opened.fact.content,
    counter: readFactTags(original)!.counter, createdAt: h.clock.nowSeconds(), rng: insecureSeededRng('completion-negative-cut') });
  const tags = readFactTags(event)!; await h.target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  cleanup.push(() => { bytes.fill(0); }); return { name, bytes };
}
it('re-proves source authority against actual negative knowledge made readable after sealing and cleanup', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), cut = await negativeCut(h); let scopes = 0, changed = false;
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) {
    await keys.withExistingDeviceSetupReadKey(work, check); if (++scopes === 1) { await keys.withExistingDeviceSetupKey(scope => scope.put(cut.name, cut.bytes), () => {}); changed = true; }
  } });
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: false, cause: { reason: 'sender-not-bound' } }); expect(changed).toBe(true); expect(scopes).toBe(1); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('never exposes writable admission even to a caught same-turn callback during fresh context', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let scopes = 0, attempted = false;
  h.ports.keyStoreFor = () => ({ withExistingDeviceSetupReadKey(work, check) {
    const invocation = ++scopes; return keys.withExistingDeviceSetupReadKey(scope => work({ ...scope, async get(name) {
      const value = await scope.get(name); if (invocation === 2 && name === metaKeyName && !attempted) { attempted = true; try { await scope.put('epoch:forbidden', utf8('forbidden')); } catch { /* poisoned actual owner must still refuse */ } } return value;
    } }), check);
  } });
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: false }); expect(attempted).toBe(true); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('rolls back all completion changes if the final native floor put throws a falsy failure', async () => {
  const h = await harness(), before = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192), snapshot = new Map(await Promise.all(before.names.map(async name => [name, await h.target.store.meta(name)] as const))), put = IDBObjectStore.prototype.put; let attempted = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta' && args[1] === META.records) { attempted = true; throw 0; } return put.apply(this, args); });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, knownCompleted: false }); expect(attempted).toBe(true); expect(await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192)).toEqual(before);
  for (const [name, value] of snapshot) expect(await h.target.store.meta(name)).toBe(value);
  for (const name of Object.values(META)) if (name !== META.schema) expect(await h.target.store.meta(name)).toBeNull();
});
it('retains known native completion when cancellation arrives after dispatch', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put; let cancelled = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta') request.addEventListener('success', () => { cancelled = true; h.scope.cancel(); }); return request; });
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: true, cause: { name: 'AbortError' } }); expect(cancelled).toBe(true); expect(await h.target.store.meta(META.counter)).toBe('0'); expect(await h.target.store.meta(META.mode)).toBe('2'); expect(await h.target.store.meta(META.records)).toMatch(/^m1:/);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('owns both writers until actual native completion delivery after cancellation', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), transaction = IDBDatabase.prototype.transaction; let settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args); if (args[1] === 'readwrite' && tx.objectStoreNames.contains('meta')) {
      let callback: ((event: Event) => void) | null = null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([terminal.promise, running]);
  try {
    h.scope.cancel(); expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull();
  } finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ knownCompleted: true, cause: { name: 'AbortError' } });
});
it('catches queued cancellation from profile release while retaining actual completion evidence', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let queued = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold;
    return { release() { queued = true; queueMicrotask(() => h.scope.cancel()); hold.release(); } }; });
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: true, cause: { name: 'AbortError' } }); expect(queued).toBe(true);
});
it('preserves an earlier falsy port rejection through later throwing profile release', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), acquire = h.locks.tryHold.bind(h.locks);
  h.ports.keyStoreFor = () => ({ async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); throw 0; } });
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold; return { release() { hold.release(); throw Error('later release'); } }; });
  await expect(h.run()).rejects.toMatchObject({ knownCompleted: false, cause: 0 }); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
