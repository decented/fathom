import { IDBFactory, IDBDatabase, IDBTransaction, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { utf8, toHex } from '../core/bytes';
import { rootFingerprint } from '../core/keys/vault';
import { createMetaVault } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import { dbName, META } from '../core/store/store';
import { wireJson } from '../core/events/wire';
import { captureDeviceSetupChain } from '../core/sync/device-setup-chain';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetPending } from '../core/sync/device-setup-target-pending';
import { prepareDeviceSetupTargetInstalling } from '../core/sync/device-setup-target-installing';
import { prepareDeviceSetupTargetCompleted } from '../core/sync/device-setup-target-completed';
import { wireDigest } from '../core/sync/record-wrap';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { DEVICE_DB_NAME, openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots, KEYS_DB, VALUES_STORE, GRACE_STORE } from '../platform/browser/keystore-storage';
import * as receiptModule from '../platform/browser/device-setup-native-removal-receipt';
import * as storeModule from '../platform/idb/device-setup-removal-store';
import * as intentModule from '../platform/browser/device-setup-removal-intent';
import * as keyEraseModule from '../platform/browser/device-setup-native-key-erase';
import * as retireModule from '../platform/browser/device-setup-removal-retire';
import { readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { createV1, openIdbStore } from '../platform/idb/idb-store';
import { initializeDeviceSetupTarget } from './device-setup-target';
import { removeInitialDeviceSetupTarget, DeviceSetupInitialRemovalHeld } from './device-setup-removal-initial';
import { writerLockName, readDeviceKey } from './key-names';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
  const db = await openDeviceDb({ factory: base.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; }, getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const keys = new Map<string, ReturnType<typeof profileKeyStore>>(), grace = idbGraceSlots(base.factory);
  const keyStoreFor = (profile: string) => { let key = keys.get(profile); if (!key) { key = profileKeyStore({ idb: base.factory, profileId: profile, strings, grace, locks: base.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profile, key); } return key; };
  cleanup.push(() => { for (const key of keys.values()) key.lock(); });
  const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture source issue');
  const target = await initializeDeviceSetupTarget({ ...base.ports, db, keyStoreFor }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
  if (target.kind !== 'pending' || target.store !== 'claimed' || target.hello !== 'staged' || target.held !== null) throw Error('native target fixture initialization: ' + JSON.stringify(target));
  const row = (await db.profile(target.profile))!, key = keyStoreFor(row.id), scopes: OpeningScope[] = []; cleanup.push(() => { for (const scope of scopes) scope.cancel(); });
  const ports = { db, factory: base.factory, strings, locks: base.locks };
  const run = (check = () => {}) => { const scope = new OpeningScope(); scopes.push(scope); return removeInitialDeviceSetupTarget(ports, row.id, target.reservation, { scope, check }); };
  const image = () => readDeviceSetupRemovalImage({ factory: base.factory, device: row.device, check() {} });
  return { base, db, row, key, ports, slots, strings, scopes, run, image };
}
async function open(factory: IDBFactory, name: string): Promise<IDBDatabase> { return new Promise((resolve, reject) => { const request = factory.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); }
async function change(h: Awaited<ReturnType<typeof harness>>, name: string, stores: string[], edit: (tx: IDBTransaction) => void) {
  const db = await open(h.ports.factory, name);
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); edit(tx); }); } finally { db.close(); }
}
async function keyRows(h: Awaited<ReturnType<typeof harness>>) {
  const db = await open(h.ports.factory, KEYS_DB);
  try { return await new Promise<{ values: unknown[]; grace: unknown[] }>((resolve, reject) => {
    const tx = db.transaction([VALUES_STORE, GRACE_STORE]), values: unknown[] = [], grace: unknown[] = [];
    tx.oncomplete = () => resolve({ values, grace }); tx.onabort = () => reject(tx.error);
    for (const [name, rows] of [[VALUES_STORE, values], [GRACE_STORE, grace]] as const) { const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { if (request.result) { rows.push([request.result.key, request.result.value]); request.result.continue(); } }; }
  }); } finally { db.close(); }
}
async function removed(h: Awaited<ReturnType<typeof harness>>) {
  expect(await h.db.profile(h.row.id)).toBeNull(); expect(await keyRows(h)).toEqual({ values: [], grace: [] });
  expect([...h.slots]).toEqual([['fathom-' + h.row.id + '.deviceSetupIncarnation', 'removing-v1']]);
  const db = await open(h.ports.factory, dbName(h.row.device)); try { expect(db.version).toBe(4); expect([...db.objectStoreNames]).toEqual(['device-setup-removal']); } finally { db.close(); }
}
async function laterPhase(h: Awaited<ReturnType<typeof harness>>, phase: 'installing' | 'completed') {
  const scope = new OpeningScope(), loaded: DeviceSetupStoredMetadata[] = []; let device: Awaited<ReturnType<typeof readDeviceKey>> = null, meta: Uint8Array | null = null;
  let store: Awaited<ReturnType<typeof openIdbStore>> | null = null, reads: DeviceSetupReads | null = null, vault: ReturnType<typeof createMetaVault> | null = null;
  try {
    await h.key.unlockGrace(); device = await readDeviceKey(h.key); meta = await h.key.get('meta'); if (!device || !meta) throw Error('fixture material');
    store = await openIdbStore({ factory: h.ports.factory, devicePubkey: h.row.device }); reads = new DeviceSetupReads(store, scope, () => {}); vault = createMetaVault(new Uint8Array(meta), h.base.ports.rng);
    const codec = createDeviceSetupMetadata({ device, person: h.row.person, vault, scope, check() {} }), expected = { profile: h.row.id, reservation: h.row.deviceSetup! }, original = await loadDeviceSetupMetadata(reads, codec); loaded.push(original);
    const pending = captureDeviceSetupTargetPending({ stored: original.journals[0]!, expected, codec, check() {} });
    const chain = captureDeviceSetupChain(h.base.s.fx.recordEvents.map(wireJson), pending.qr.anchor, pending.qr.familyId, () => {}), sourceBinding = '55'.repeat(32), recipientBinding = '66'.repeat(32);
    const frontier = Object.values(h.base.s.fx.vaults).map(value => ({ vault: value.vaultId, fp: rootFingerprint(value.root) })).sort((a, b) => a.vault < b.vault ? -1 : 1);
    const digest = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', chain.pin.familyId, chain.pin.head, h.row.person, pending.qr.device, sourceBinding, frontier.map(value => [value.vault, value.fp])]));
    // Real sealed later phases with unproved frontier scalars must still HOLD here.
    const installing = prepareDeviceSetupTargetInstalling({ loaded: original, reads, expected, basis: { chain, sourceBinding, recipientBinding, frontier, digest }, codec, check() {} }); await store.commit({ meta: installing.meta });
    if (phase === 'completed') {
      const current = await loadDeviceSetupMetadata(reads, codec); loaded.push(current);
      const completed = prepareDeviceSetupTargetCompleted({ loaded: current, reads, expected, ordinary: { chain, recipientBinding, configsDigest: '77'.repeat(32), highWater: '9' }, device, metaKey: meta, rng: h.base.ports.rng, codec, check() {} }); await store.commit({ meta: completed.writeMeta });
    }
  } finally { scope.cancel(); await reads?.drain(); vault?.wipe(); meta?.fill(0); device?.secretKey.fill(0); await store?.close(); h.key.lock(); for (const item of loaded) for (const entry of item.journals) for (const bytes of entry.proofs.values()) bytes.fill(0); }
}
it('removes the actual initial target through original receipt, native4, zero, wrapping and final registry without ordinary unlock or signer work', async () => {
  const h = await harness(), get = vi.spyOn(h.key, 'get'), unlock = vi.spyOn(h.key, 'unlockGrace'), pair = vi.spyOn(h.base.ports, 'pairSigner'); expect(h.key.isLocked()).toBe(true);
  const result = await h.run(); expect(result).toEqual({ intent: true, stamp: true, receipt: 'receipt-added', store: 'removed', keys: true, wrapping: 'removed', registry: true }); expect(Object.isFrozen(result)).toBe(true);
  expect(get).not.toHaveBeenCalled(); expect(unlock).not.toHaveBeenCalled(); expect(pair).not.toHaveBeenCalled(); await removed(h);
});
it('removes an initial target that holds a session value (spec 01 §2): it is on the name list, and erased with the rest', async () => {
  const h = await harness(); await h.key.unlockGrace(); await h.key.put('session', new TextEncoder().encode('11'.repeat(32))); h.key.lock();
  expect(await h.run()).toEqual({ intent: true, stamp: true, receipt: 'receipt-added', store: 'removed', keys: true, wrapping: 'removed', registry: true }); await removed(h);
});
it('removes an initial target with no session value, made before the session key: given up, not migrated', async () => {
  const h = await harness(); await h.key.unlockGrace(); await h.key.delete('session'); h.key.lock();
  expect(await h.run()).toEqual({ intent: true, stamp: true, receipt: 'receipt-added', store: 'removed', keys: true, wrapping: 'removed', registry: true }); await removed(h);
});
it('authenticates initial native3 revision0 before either hello or outbox exists', async () => {
  const h = await harness(); await change(h, dbName(h.row.device), ['events', 'outbox', 'fact-meta'], tx => { tx.objectStore('events').clear(); tx.objectStore('outbox').clear(); tx.objectStore('fact-meta').clear(); tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: 0 }); });
  await expect(h.run()).resolves.toMatchObject({ registry: true, store: 'removed' }); await removed(h);
});
for (const version of [1, 2] as const) it('authenticates the complete supported native' + version + ' initial image before exact native4 replacement', async () => {
  const h = await harness(), image = await h.image(), name = dbName(h.row.device);
  await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(name); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  await new Promise<void>((resolve, reject) => {
    const request = h.ports.factory.open(name, version); request.onupgradeneeded = () => {
      const db = request.result, tx = request.transaction!; createV1(db); if (version === 2) db.createObjectStore('blob-meta', { keyPath: 'sha256' });
      for (const store of [...db.objectStoreNames]) for (const cell of image.stores[store]!) {
        if (store === 'meta') { if (cell.key === META.schema) { if (version === 2) tx.objectStore(store).add('2', cell.key); } else tx.objectStore(store).add(cell.value, cell.key as IDBValidKey); }
        else tx.objectStore(store).add(cell.value);
      }
    };
    request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error);
  });
  expect((await h.image()).nativeVersion).toBe(version); await expect(h.run()).resolves.toMatchObject({ registry: true, store: 'removed' }); await removed(h);
});
for (const meta of ['present', 'absent'] as const) it('claims only an actually absent Store with optional meta ' + meta, async () => {
  const h = await harness(); await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(dbName(h.row.device)); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  if (meta === 'absent') await change(h, KEYS_DB, [VALUES_STORE], tx => tx.objectStore(VALUES_STORE).delete(h.row.id + '/meta'));
  await expect(h.run()).resolves.toMatchObject({ registry: true, store: 'removed' }); await removed(h);
});
it('holds valid but unexpected pending roots before any intent or permanent stamp', async () => {
  const h = await harness(), vault = '11'.repeat(16), bytes = new Uint8Array(32).fill(3), fp = rootFingerprint(toHex(bytes));
  await h.key.unlockGrace(); await h.key.put('roots:' + vault, utf8(JSON.stringify([fp]))); await h.key.put('root:' + vault + ':' + fp, bytes); h.key.lock(); bytes.fill(0);
  const before = await h.image(), native = await keyRows(h);
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'unsupported-image' }, known: { intent: false, stamp: false, keys: false, registry: false } });
  expect(await h.image()).toEqual(before); expect(await keyRows(h)).toEqual(native); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup); expect(h.slots.get('fathom-' + h.row.id + '.deviceSetupIncarnation')).toBe('v1');
});
it('holds a native profile alias before marking or replacing the target Store', async () => {
  const h = await harness(), before = await h.image(), native = await keyRows(h);
  await change(h, DEVICE_DB_NAME, ['profiles'], tx => tx.objectStore('profiles').put({ ...h.row, id: 'aa'.repeat(16), person: 'bb'.repeat(32), device: h.row.device.slice(0, 16) + 'dd'.repeat(24) }));
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'alias' }, known: { intent: false, stamp: false, store: null, keys: false } });
  expect(await h.image()).toEqual(before); expect(await keyRows(h)).toEqual(native); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
for (const phase of ['installing', 'completed'] as const) it('holds the genuinely sealed fresh ' + phase + ' phase for its later full authentication owner', async () => {
  const h = await harness(); await laterPhase(h, phase); const before = await h.image(), native = await keyRows(h);
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'unsupported-phase' }, known: { intent: false, stamp: false, keys: false, registry: false } });
  expect(await h.image()).toEqual(before); expect(await keyRows(h)).toEqual(native); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
for (const corruption of ['wire', 'orphan-queue', 'revision', 'relays'] as const) it('preserves unsupported initial physical ' + corruption + ' before any intent', async () => {
  const h = await harness(), image = await h.image(), event = image.stores.events![0]!.value as Record<string, unknown>, queue = image.stores.outbox![0]!.value as Record<string, unknown>;
  await change(h, dbName(h.row.device), ['events', 'outbox', 'fact-meta'], tx => {
    if (corruption === 'wire') tx.objectStore('events').put({ ...event, wire: (event.wire as string) + ' ' });
    if (corruption === 'orphan-queue') { tx.objectStore('events').clear(); tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: 0 }); }
    if (corruption === 'revision') tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: 2 });
    if (corruption === 'relays') tx.objectStore('outbox').put({ ...queue, relays: { 'wss://relay.example': { state: 'pending', attempts: 0, nextAt: null } } });
  });
  const before = await h.image(), native = await keyRows(h); await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'unsupported-image' }, known: { intent: false, keys: false } });
  expect(await h.image()).toEqual(before); expect(await keyRows(h)).toEqual(native); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
for (const phase of ['receipt', 'store'] as const) it('reuses the immutable original receipt after an actual known ' + phase + ' completion and late falsy failure', async () => {
  const h = await harness();
  if (phase === 'receipt') { const actual = receiptModule.addNativeDeviceSetupRemovalReceipt; vi.spyOn(receiptModule, 'addNativeDeviceSetupRemovalReceipt').mockImplementation(async args => { await actual(args); throw false; }); }
  else { const actual = storeModule.removeDeviceSetupStore; vi.spyOn(storeModule, 'removeDeviceSetupStore').mockImplementation(async args => { await actual(args); throw false; }); }
  await expect(h.run()).rejects.toMatchObject({ cause: false, known: { intent: true, stamp: true, receipt: 'receipt-added', store: phase === 'store' ? 'removed' : null, keys: false, registry: false } });
  const before = await keyRows(h), saved = before.values.find(item => (item as unknown[])[0] === h.row.id + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY); expect(saved).toBeDefined(); vi.restoreAllMocks();
  const seal = vi.spyOn(crypto.subtle, 'encrypt'), result = await h.run(); expect(result.receipt).toBe('receipt-present'); expect(result.store).toBe(phase === 'store' ? 'already-removed' : 'removed'); expect(seal).not.toHaveBeenCalled(); await removed(h);
});
it('preserves an intervening Store image on both the first receipt attempt and exact warm retry', async () => {
  const h = await harness(), image = await h.image(), event = image.stores.events![0]!.value as Record<string, unknown>, add = receiptModule.addNativeDeviceSetupRemovalReceipt;
  vi.spyOn(receiptModule, 'addNativeDeviceSetupRemovalReceipt').mockImplementation(async args => { const status = await add(args); await change(h, dbName(h.row.device), ['events'], tx => tx.objectStore('events').put({ ...event, wire: (event.wire as string) + ' ' })); return status; });
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'changed-image' }, known: { receipt: 'receipt-added', store: null, keys: false } }); vi.restoreAllMocks();
  const changed = await h.image(), native = await keyRows(h); expect(changed).not.toEqual(image); const encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'changed-image' }, known: { receipt: 'receipt-present', store: null, keys: false } });
  expect(encrypt).not.toHaveBeenCalled(); expect(await h.image()).toEqual(changed); expect(await keyRows(h)).toEqual(native);
});
it('never erases a Store appearing after authenticated absence and original receipt persistence', async () => {
  const h = await harness(), name = dbName(h.row.device); await new Promise<void>((resolve, reject) => { const request = h.ports.factory.deleteDatabase(name); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  const add = receiptModule.addNativeDeviceSetupRemovalReceipt;
  vi.spyOn(receiptModule, 'addNativeDeviceSetupRemovalReceipt').mockImplementation(async args => {
    const status = await add(args); await new Promise<void>((resolve, reject) => { const request = h.ports.factory.open(name, 1); request.onupgradeneeded = () => request.result.createObjectStore('foreign').put('kept', 'id'); request.onsuccess = () => { request.result.close(); resolve(); }; request.onerror = () => reject(request.error); }); return status;
  });
  await expect(h.run()).rejects.toMatchObject({ known: { receipt: 'receipt-added', store: null, keys: false } }); vi.restoreAllMocks();
  const db = await open(h.ports.factory, name); try {
    expect(db.version).toBe(1); expect([...db.objectStoreNames]).toEqual(['foreign']);
    expect(await new Promise<unknown>((resolve, reject) => { const request = db.transaction('foreign').objectStore('foreign').get('id'); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); })).toBe('kept');
  } finally { db.close(); }
});
it('does not repair a native plain-row reset while resuming an original receipt', async () => {
  const h = await harness(), add = receiptModule.addNativeDeviceSetupRemovalReceipt;
  vi.spyOn(receiptModule, 'addNativeDeviceSetupRemovalReceipt').mockImplementation(async args => { await add(args); throw false; }); await expect(h.run()).rejects.toBeInstanceOf(DeviceSetupInitialRemovalHeld); vi.restoreAllMocks();
  const before = await h.image(), native = await keyRows(h), mark = intentModule.markDeviceSetupRemovalIntent;
  vi.spyOn(intentModule, 'markDeviceSetupRemovalIntent').mockImplementation(async args => { await change(h, DEVICE_DB_NAME, ['profiles'], tx => tx.objectStore('profiles').put(h.row)); return mark(args); });
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'mismatch' }, known: { intent: false, store: null, keys: false } });
  expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup); expect(await keyRows(h)).toEqual(native); expect(await h.image()).toEqual(before);
});
it('holds a receipt under a reverted stamp without correcting it or touching Store/keys', async () => {
  const h = await harness(), add = receiptModule.addNativeDeviceSetupRemovalReceipt;
  vi.spyOn(receiptModule, 'addNativeDeviceSetupRemovalReceipt').mockImplementation(async args => { await add(args); throw false; }); await expect(h.run()).rejects.toBeInstanceOf(DeviceSetupInitialRemovalHeld); vi.restoreAllMocks();
  h.slots.set('fathom-' + h.row.id + '.deviceSetupIncarnation', 'v1'); const native = await keyRows(h), before = await h.image();
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'receipt-context' }, known: { intent: false, stamp: false, store: null, keys: false } }); expect(await keyRows(h)).toEqual(native); expect(await h.image()).toEqual(before); expect(h.slots.get('fathom-' + h.row.id + '.deviceSetupIncarnation')).toBe('v1');
});
it('holds a native4 shell whose original protected receipt is missing instead of resealing one', async () => {
  const h = await harness(), remove = storeModule.removeDeviceSetupStore;
  vi.spyOn(storeModule, 'removeDeviceSetupStore').mockImplementation(async args => { await remove(args); throw false; }); await expect(h.run()).rejects.toBeInstanceOf(DeviceSetupInitialRemovalHeld); vi.restoreAllMocks();
  await change(h, KEYS_DB, [VALUES_STORE], tx => tx.objectStore(VALUES_STORE).delete(h.row.id + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY));
  const before = await keyRows(h), encrypt = vi.spyOn(crypto.subtle, 'encrypt'); await expect(h.run()).rejects.toMatchObject({ known: { intent: false, store: null, keys: false } });
  expect(encrypt).not.toHaveBeenCalled(); expect(await keyRows(h)).toEqual(before); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe('rm1:' + h.row.deviceSetup);
});
it('retains known key erasure on late failure, and the retry finishes without creating raw/grace state (02 §3)', async () => {
  const h = await harness(), erase = keyEraseModule.eraseNativeDeviceSetupKeys;
  vi.spyOn(keyEraseModule, 'eraseNativeDeviceSetupKeys').mockImplementation(async args => { await erase(args); throw false; });
  await expect(h.run()).rejects.toMatchObject({ cause: false, known: { store: 'removed', keys: true, wrapping: null, registry: false } }); expect(await keyRows(h)).toEqual({ values: [], grace: [] }); vi.restoreAllMocks();
  const encrypt = vi.spyOn(crypto.subtle, 'encrypt'), unlock = vi.spyOn(h.key, 'unlockGrace'); await expect(h.run()).resolves.toMatchObject({ store: 'already-removed', keys: true, wrapping: 'removed', registry: true }); expect(encrypt).not.toHaveBeenCalled(); expect(unlock).not.toHaveBeenCalled(); await removed(h);
});
it('credits final actual registry deletion before a later falsy native-provider failure', async () => {
  const h = await harness(), retire = retireModule.retireDeviceSetupRemovalProfile;
  vi.spyOn(retireModule, 'retireDeviceSetupRemovalProfile').mockImplementation(async args => { await retire(args); throw 0; });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, known: { store: 'removed', keys: true, wrapping: 'removed', registry: true } }); await removed(h);
});
it('checks queued profile-release cancellation after physical cleanup in the public handoff', async () => {
  const h = await harness(), actual = h.base.locks; let lost = false;
  h.ports.locks = { withLock: actual.withLock.bind(actual), async tryHold(name) { const held = await actual.tryHold(name); if (!held) return null; return { release() { held.release(); queueMicrotask(() => queueMicrotask(() => { lost = true; })); } }; } };
  await expect(h.run(() => { if (lost) throw ''; })).rejects.toMatchObject({ cause: '', known: { registry: true } }); await removed(h);
});
for (const failure of [false, 0, '', undefined]) it('adopts a profile hold before first falsy cancellation and preserves it through release failure ' + String(failure), async () => {
  const h = await harness(), actual = h.base.locks; let lost = false;
  h.ports.locks = { withLock: actual.withLock.bind(actual), async tryHold(name) { const held = await actual.tryHold(name); if (!held) return null; lost = true; return { release() { held.release(); throw Error('late profile release'); } }; } };
  await expect(h.run(() => { if (lost) throw failure; })).rejects.toMatchObject({ cause: failure, known: { intent: false, keys: false, registry: false } });
  const next = await actual.tryHold(writerLockName(h.row.device)); expect(next).not.toBeNull(); next!.release(); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
it('waits for the actual asynchronous profile release before publishing a completed result', async () => {
  const h = await harness(), actual = h.base.locks, entered = deferred(), release = deferred(); let settled = false;
  h.ports.locks = { withLock: actual.withLock.bind(actual), async tryHold(name) { const held = await actual.tryHold(name); if (!held) return null; return { async release() { entered.resolve(); await release.promise; held.release(); } }; } };
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; });
  try { expect(await Promise.race([entered.promise.then(() => 'release'), running.then(() => 'returned', () => 'rejected')])).toBe('release'); await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); expect(await actual.tryHold(writerLockName(h.row.device))).toBeNull(); await removed(h); } finally { release.resolve(); }
  await expect(running).resolves.toMatchObject({ registry: true }); const next = await actual.tryHold(writerLockName(h.row.device)); expect(next).not.toBeNull(); next!.release();
});
it('holds a busy actual profile writer before acquiring the key owner or mutating the registry', async () => {
  const h = await harness(), hold = await h.base.locks.tryHold(writerLockName(h.row.device)), opened = vi.spyOn(IDBFactory.prototype, 'open'); expect(hold).not.toBeNull();
  try { await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'busy' }, known: { intent: false, keys: false } }); expect(opened.mock.calls.some(args => args[0] === KEYS_DB)).toBe(false); } finally { hold!.release(); }
});
