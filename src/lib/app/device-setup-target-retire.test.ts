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
import { insecureSeededRng, type KeyStore } from '../core/ports';
import { utf8 } from '../core/bytes';
import { OpeningScope } from '../core/opening';
import { dbName, META } from '../core/store/store';
import { openFathom } from '../core/session';
import { nextBatchTemplate } from '../core/pipeline/batching';
import { buildLedger } from '../core/model/ledger';
import { liveEpochBinding } from '../core/sync/epoch-trial';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { assertDeviceSetupOrdinaryOpening } from '../core/sync/device-setup-open-gate';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetCompleted, checkDeviceSetupTargetCompletedFloors } from '../core/sync/device-setup-target-completed';
import { withExistingDeviceSetupCompletionStore, withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots, type DeviceSetupTargetInstallPorts } from './device-setup-target-install';
import { completeDeviceSetupTarget, type DeviceSetupTargetCompletePorts } from './device-setup-target-complete';
import { openDeviceDb } from '../platform/browser/device-db';
import { clearDeviceSetupReservation } from '../platform/browser/device-setup-clear-reservation';
import { retireDeviceSetupTarget, type DeviceSetupTargetRetirePorts } from './device-setup-target-retire';
import { writerLockName } from './key-names';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness(complete = true) {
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
  await installDeviceSetupTargetRoots(installPorts, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const completePorts: DeviceSetupTargetCompletePorts = { db: h.db, locks: h.locks, signer, rng: h.ports.rng, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupCompletionStore({ factory: h.factory, device, work, check }) };
  if (complete) await completeDeviceSetupTarget(completePorts, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const db = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  for (const row of await h.db.profiles()) {
    const { cursor: _cursor, published: _published, deviceSetup, ...insert } = row;
    if (deviceSetup !== undefined) await db.reserveDeviceSetupProfile(insert, deviceSetup); else await db.addProfile(insert);
  }
  const ports: DeviceSetupTargetRetirePorts = { db, locks: h.locks, signer, rng: h.ports.rng, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }),
    clearReservation: (expected, cleared, check) => clearDeviceSetupReservation({ factory: h.factory, expected, cleared, check }) };
  const run = () => retireDeviceSetupTarget(ports, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const roots = [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada].map(vault => ({ vault: vault.vaultId, fp: rootFingerprint(vault.root), bytes: Uint8Array.from(vault.root.match(/../g)!, byte => parseInt(byte, 16)) }));
  cleanup.push(() => { for (const root of roots) root.bytes.fill(0); });
  return { ...h, db, target, bound, scope, ports, roots, run };
}
async function gate(h: Awaited<ReturnType<typeof harness>>) {
  return h.keyStoreFor(h.target.row.id).withExistingDeviceSetupReadKey(async keyStore => assertDeviceSetupOrdinaryOpening({ rawStore: h.target.store, keyStore, device: h.target.device, person: h.target.row.person, scope: h.scope, check() {} }), () => {});
}
async function index(h: Awaited<ReturnType<typeof harness>>) {
  const result: { value: ReturnType<ReturnType<typeof createDeviceSetupMetadata>['openIndex']> | null } = { value: null };
  await h.keyStoreFor(h.target.row.id).withExistingDeviceSetupReadKey(async keys => {
    const meta = await keys.get(metaKeyName); if (!meta) throw Error('fixture meta'); const vault = createMetaVault(meta, null), scope = new OpeningScope();
    try { const codec = createDeviceSetupMetadata({ device: h.target.device, person: h.target.row.person, vault, scope, check() {} }); result.value = codec.openIndex((await h.target.store.meta('device-setup:index:v1'))!); }
    finally { scope.cancel(); vault.wipe(); }
  }, () => {});
  if (!result.value) throw Error('fixture index'); return result.value;
}
it('clears the exact actual reservation and retires only the owned completed journal/proofs before ordinary opening', async () => {
  const h = await harness(), before = await index(h), rows = await h.target.store.readAll(), floors = new Map(await Promise.all(Object.values(META).map(async name => [name, await h.target.store.meta(name)] as const)));
  const result = await h.run(); expect(result).toMatchObject({ kind: 'retired', profile: h.target.row.id, reservation: h.target.row.deviceSetup, frontierDigest: h.bound.frontier });
  expect(Object.hasOwn((await h.db.profile(h.target.row.id))!, 'deviceSetup')).toBe(false);
  expect(await h.target.store.readAll()).toEqual(rows); for (const [name, value] of floors) expect(await h.target.store.meta(name)).toBe(value);
  const names = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192); expect(names.names).toHaveLength(1); expect(names.names[0]).toBe('device-setup:index:v1'); expect(await index(h)).toEqual({ ...before, entries: [] }); await gate(h);
  const keys = h.keyStoreFor(h.target.row.id); await keys.unlockGrace();
  const session = await openFathom({ store: h.target.store, keyStore: keys, locks: h.locks, device: h.target.device, person: h.target.row.person, signer: null,
    rng: h.ports.rng, clock: h.clock });
  try { expect(session.snapshot()!.ledger.devices.get(h.target.device.pubkey)!.bindingFactId).toBe(h.bound.fact); expect(session.snapshot()!.records.at(-1)!.familyId).toBe(h.s.fx.familyId); } finally { await session.close(); keys.lock(); }
});
it('holds installing state and never attempts marker clearing without a completed image', async () => {
  const h = await harness(false), clear = vi.fn(h.ports.clearReservation); h.ports.clearReservation = clear;
  await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(clear).not.toHaveBeenCalled(); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('keeps the core gate after a durable clear and resumes that exact absent-marker completed image', async () => {
  const h = await harness(), clear = h.ports.clearReservation;
  h.ports.clearReservation = async (expected, cleared, check) => { await clear(expected, cleared, check); throw 0; };
  await expect(h.run()).rejects.toMatchObject({ cause: 0, knownCleared: true, knownRetired: false }); expect(Object.hasOwn((await h.db.profile(h.target.row.id))!, 'deviceSetup')).toBe(false);
  await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
  h.ports.clearReservation = clear; expect(await h.run()).toMatchObject({ kind: 'retired' }); await gate(h);
});
it('does not recreate a removed actual profile, even with a valid completed image', async () => {
  const h = await harness(), clear = vi.fn(h.ports.clearReservation); h.ports.clearReservation = clear; await h.db.removeProfile(h.target.row.id);
  await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(clear).not.toHaveBeenCalled(); expect(await h.db.profile(h.target.row.id)).toBeNull(); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it('requires every exact raw completed floor before a marker clear', async () => {
  const h = await harness(), clear = vi.fn(h.ports.clearReservation); h.ports.clearReservation = clear; await h.target.store.commit({ meta: { [META.counter]: '1' } });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(clear).not.toHaveBeenCalled(); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('rechecks actual floor integrity after final protected admission retires before clearing', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), clear = vi.fn(h.ports.clearReservation); let inspected = false;
  h.ports.clearReservation = clear; h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRetirement(args) {
    return keys.withExistingDeviceSetupRetirement({ ...args, async inspect(scope) { await args.inspect(scope); await h.target.store.commit({ meta: { [META.counter]: '1' } }); inspected = true; } });
  } });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(clear).not.toHaveBeenCalled(); expect(inspected).toBe(true);
});
it('observes an actual clear-capability getter floor mutation before granting marker clearing', async () => {
  const h = await harness(), clear = h.ports.clearReservation, effect: { value: Promise<void> | null } = { value: null }; let entered = false;
  Object.defineProperty(h.ports, 'clearReservation', { get() { entered = true; effect.value = h.target.store.commit({ meta: { [META.counter]: '1' } }); void effect.value.catch(() => {}); return clear; } });
  try { await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(entered).toBe(true); expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); }
  finally { await effect.value; }
});
it('retains the completed core hold if post-clear Store parity changes', async () => {
  const h = await harness(), clear = h.ports.clearReservation;
  h.ports.clearReservation = async (expected, cleared, check) => { const result = await clear(expected, cleared, check); await h.target.store.commit({ meta: { [META.counter]: '1' } }); return result; };
  await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: false }); expect(Object.hasOwn((await h.db.profile(h.target.row.id))!, 'deviceSetup')).toBe(false); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it.each(['get', 'put', 'delete'] as const)('poisons retained readonly %s after clear before any metadata retirement dispatch', async operation => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), clear = h.ports.clearReservation, retained: { value: KeyStore | null } = { value: null }; let attempted = false;
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRetirement(args) { return keys.withExistingDeviceSetupRetirement({ ...args, async inspect(scope) { retained.value = scope; await args.inspect(scope); } }); } });
  h.ports.clearReservation = async (expected, cleared, check) => { const result = await clear(expected, cleared, check), scope = retained.value!; attempted = true;
    const rejected = operation === 'get' ? scope.get(metaKeyName) : operation === 'put' ? scope.put('epoch:forbidden', new Uint8Array(32)) : scope.delete(metaKeyName); void rejected.catch(() => {}); return result; };
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: false, cause: { name: 'DeviceSetupExistingKeyHeld' } }); expect(attempted).toBe(true);
  expect(put.mock.instances.filter(store => store instanceof IDBObjectStore && (store.name === 'meta' || store.name === 'values'))).toHaveLength(0); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it.each(['get', 'put', 'delete'] as const)('reports native retirement truth when retained readonly %s poisons on the last request success', async operation => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), retained: { value: KeyStore | null } = { value: null }, put = IDBObjectStore.prototype.put; let attempted = false;
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRetirement(args) { return keys.withExistingDeviceSetupRetirement({ ...args, async inspect(scope) { retained.value = scope; await args.inspect(scope); } }); } });
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args);
    if (this.name === 'meta' && args[1] === 'device-setup:index:v1') request.addEventListener('success', () => {
      attempted = true; const scope = retained.value!, rejected = operation === 'get' ? scope.get(metaKeyName) : operation === 'put' ? scope.put('epoch:forbidden', new Uint8Array(32)) : scope.delete(metaKeyName); void rejected.catch(() => {});
    }); return request;
  });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: true, cause: { name: 'DeviceSetupExistingKeyHeld' } }); expect(attempted).toBe(true);
  expect((await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192)).names).toEqual(['device-setup:index:v1']);
  await keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get('epoch:forbidden')).toBeNull(); expect(await scope.get(metaKeyName)).toHaveLength(32); }, () => {});
});
it('aborts queued retirement deletes when retained-view poison occurs during native dispatch', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), retained: { value: KeyStore | null } = { value: null }, remove = IDBObjectStore.prototype.delete, before = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192); let attempted = false;
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRetirement(args) { return keys.withExistingDeviceSetupRetirement({ ...args, async inspect(scope) { retained.value = scope; await args.inspect(scope); } }); } });
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function(this: IDBObjectStore, ...args) { const request = remove.apply(this, args); if (this.name === 'meta' && !attempted) { attempted = true; void retained.value!.get(metaKeyName).catch(() => {}); } return request; });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: false, cause: { name: 'DeviceSetupExistingKeyHeld' } }); expect(attempted).toBe(true); expect(await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192)).toEqual(before); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it('keeps known actual retirement when the specialized port rejects only after its native commit and cleanup', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let retired = false;
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupRetirement(args) { await keys.withExistingDeviceSetupRetirement(args); retired = true; throw 0; } });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, knownCleared: true, knownRetired: true }); expect(retired).toBe(true); await gate(h);
});
it.each(['negative-cut', 'root-conflict'] as const)('retains the completed journal after an actual post-clear protected %s veto', async change => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), clear = h.ports.clearReservation;
  let name: string, bytes: Uint8Array, changed = false, attempted = false;
  if (change === 'root-conflict') { const root = h.roots[0]!; name = rootKeyName(root.vault, root.fp); bytes = new Uint8Array(32).fill(42); }
  else {
    const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor); if (!opened.ok) throw Error('fixture removal');
    const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(2, dad.root); bytes = tierKey(dad.root, epoch, tier); name = epochKeyName(tier, epoch);
    const event = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: bytes, content: opened.fact.content,
      counter: readFactTags(original)!.counter, createdAt: h.clock.nowSeconds(), rng: insecureSeededRng('post-clear-negative-cut') }), tags = readFactTags(event)!;
    await h.target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  }
  const before = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192);
  h.ports.clearReservation = async (expected, cleared, check) => { const result = await clear(expected, cleared, check); attempted = true; await keys.withExistingDeviceSetupKey(scope => scope.put(name, bytes), () => {}); changed = true; return result; };
  try {
    await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: false }); expect(attempted).toBe(true); expect(changed).toBe(false);
    expect(Object.hasOwn((await h.db.profile(h.target.row.id))!, 'deviceSetup')).toBe(false); expect(await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192)).toEqual(before);
    await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
  } finally { bytes.fill(0); }
});
it('withholds retirement if final protected admission rejects after a favorable proof', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let inspected = false;
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRetirement(args) { return keys.withExistingDeviceSetupRetirement({ ...args, async inspect(scope) { await args.inspect(scope); inspected = true; throw 0; } }); } });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, knownCleared: false, knownRetired: false }); expect(inspected).toBe(true); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
});
it('retains the journal when actual final generic read-port cleanup changes a protected root', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), root = h.roots[0]!; let scopes = 0, changed = false;
  const wrong = new Uint8Array(32).fill(42);
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupReadKey(work, check) {
    await keys.withExistingDeviceSetupReadKey(work, check);
    if (++scopes === 1) { await keys.withExistingDeviceSetupKey(scope => scope.put(rootKeyName(root.vault, root.fp), wrong), () => {}); changed = true; }
  } });
  try { await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(changed).toBe(true); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' }); }
  finally { wrong.fill(0); }
});
it('owns all writers through the actual final protected commit promise after logical cancellation', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), entered = deferred(), release = deferred(); let settled = false;
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRetirement(args) { return keys.withExistingDeviceSetupRetirement({ ...args, async commit(check) { entered.resolve(); await release.promise; await args.commit(check); } }); } });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([entered.promise, running]);
  try { h.scope.cancel(); expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull();
    expect(await h.locks.tryHold('fathom-keystore-' + h.target.row.id)).toBeNull(); expect(await h.locks.tryHold('fathom-keystore-io-' + h.target.row.id)).toBeNull(); }
  finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ knownCleared: false, knownRetired: false, cause: { name: 'AbortError' } });
});
it('rolls back all retirement deletes on a native index-put failure and allows a fresh explicit recovery', async () => {
  const h = await harness(), before = await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192), put = IDBObjectStore.prototype.put; let failed = false;
  const mutation = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { if (this.name === 'meta' && args[1] === 'device-setup:index:v1') { failed = true; throw 0; } return put.apply(this, args); });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, knownCleared: true, knownRetired: false }); expect(failed).toBe(true); expect(await h.target.store.metaNames(DEVICE_SETUP_META_PREFIX, 8192)).toEqual(before); await expect(gate(h)).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
  mutation.mockRestore(); expect(await h.run()).toMatchObject({ kind: 'retired' }); await gate(h);
});
it('preserves actual retired knowledge on cancellation after native retirement dispatch', async () => {
  const h = await harness(), put = IDBObjectStore.prototype.put; let cancelled = false;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) { const request = put.apply(this, args); if (this.name === 'meta') request.addEventListener('success', () => { cancelled = true; h.scope.cancel(); }); return request; });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: true, cause: { name: 'AbortError' } }); expect(cancelled).toBe(true); expect(Object.hasOwn((await h.db.profile(h.target.row.id))!, 'deviceSetup')).toBe(false);
});
it('holds both actual writers through delayed native clear terminal delivery', async () => {
  const h = await harness(), terminal = deferred(), release = deferred(), transaction = IDBDatabase.prototype.transaction; let settled = false;
  vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function(this: IDBDatabase, ...args) {
    const tx = transaction.apply(this, args); if (args[1] === 'readwrite' && tx.objectStoreNames.contains('profiles')) {
      let callback: ((event: Event) => void) | null = null; Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { terminal.resolve(); void release.promise.then(() => callback?.call(tx, event)); });
    } return tx;
  });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([terminal.promise, running]);
  try { h.scope.cancel(); expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull(); } finally { release.resolve(); }
  await expect(running).rejects.toMatchObject({ knownCleared: true, knownRetired: false, cause: { name: 'AbortError' } });
});
it('accepts a legitimate later source cut preserving the target binding and advanced high-water', async () => {
  const h = await harness(), source = h.s.fx.devices.mumPhone.pubkey, person = h.target.row.person, completedHighWater = (await h.target.store.meta(META.highWater))!;
  const template = nextBatchTemplate(h.source.snapshot()!, await h.sourceStore.events(), source, person, h.ports.rng, h.clock.nowSeconds()); if (!template) throw Error('fixture needs closing batch');
  const signed = h.s.fx.signAs('mum', template);
  const saved = await h.source.save({ vaultOwner: person, tierName: 'family', content: { type: 'batch', item: signed.id.slice(0, 32), op: 'create', set: { batch: signed } } }); expect(saved.ok).toBe(true);
  const chain = h.source.snapshot()!.ledger.chainFor(source, person), last = chain.at(-1)!; expect(last.eventId).toBe(signed.id);
  const cut = `${last.n}:${last.eventId}`, removal = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut), tags = readFactTags(removal)!;
  const rows = (await h.sourceStore.events()).filter(row => row.kind === 4460);
  await h.target.store.commit({ events: { put: [...rows.map(row => ({ ...row, authored: false, imported: true })), { id: removal.id, wire: wireJson(removal), kind: removal.kind, author: removal.pubkey,
    v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  const ledger = buildLedger({ ...h.s.input(), events: [...rows.map(row => verifySignedEvent(parseWire(row.wire))!), removal] });
  expect(ledger.devices.get(source)!.cut).toBe(cut); expect(liveEpochBinding(ledger, source, person)).toBeNull(); expect(liveEpochBinding(ledger, h.target.device.pubkey, person)!.bindingFactId).toBe(h.bound.fact);
  expect(BigInt(h.source.snapshot()!.highWater)).toBeGreaterThan(BigInt(completedHighWater));
  expect(await h.run()).toMatchObject({ kind: 'retired' }); await gate(h);
});
it('still refuses a later source cut that invalidates the target binding', async () => {
  const h = await harness(), removal = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), tags = readFactTags(removal)!, clear = vi.fn(h.ports.clearReservation); h.ports.clearReservation = clear;
  await h.target.store.commit({ events: { put: [{ id: removal.id, wire: wireJson(removal), kind: removal.kind, author: removal.pubkey, v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false }); expect(clear).not.toHaveBeenCalled();
});
it('catches queued profile-release cancellation after both durable gates have retired', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let queued = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold;
    return { release() { queued = true; queueMicrotask(() => h.scope.cancel()); hold.release(); } }; });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: true, knownRetired: true, cause: { name: 'AbortError' } }); expect(queued).toBe(true);
});
it('retains a first falsy read-port failure through a later throwing profile release', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), acquire = h.locks.tryHold.bind(h.locks);
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupReadKey(work, check) { await keys.withExistingDeviceSetupReadKey(work, check); throw 0; } });
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold; return { release() { hold.release(); throw Error('later release'); } }; });
  await expect(h.run()).rejects.toMatchObject({ knownCleared: false, knownRetired: false, cause: 0 });
});
