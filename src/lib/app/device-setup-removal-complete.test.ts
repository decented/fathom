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

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function open(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => { const request = factory.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function harness(phase: 'initial' | 'pending' | 'installing' | 'partial' | 'installed' | 'completed' = 'completed', foreign = false) {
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
async function keyRows(h: Awaited<ReturnType<typeof harness>>) {
  const db = await open(h.ports.factory, KEYS_DB);
  try { return await new Promise<{ values: unknown[]; grace: unknown[] }>((resolve, reject) => {
    const tx = db.transaction([VALUES_STORE, GRACE_STORE]), values: unknown[] = [], grace: unknown[] = [];
    tx.oncomplete = () => resolve({ values, grace }); tx.onabort = () => reject(tx.error);
    for (const [name, rows] of [[VALUES_STORE, values], [GRACE_STORE, grace]] as const) { const request = tx.objectStore(name).openCursor(); request.onsuccess = () => { if (request.result) { rows.push([request.result.key, request.result.value]); request.result.continue(); } }; }
  }); } finally { db.close(); }
}
async function removed(h: Awaited<ReturnType<typeof harness>>, hash?: string) {
  expect(await h.db.profile(h.row.id)).toBeNull(); expect(await keyRows(h)).toEqual({ values: [], grace: [] });
  expect([...h.slots]).toEqual([['fathom-' + h.row.id + '.deviceSetupIncarnation', 'removing-v1']]);
  const db = await open(h.ports.factory, dbName(h.row.device));
  try {
    expect(db.version).toBe(4); expect([...db.objectStoreNames]).toEqual(['device-setup-removal']);
    const row = await new Promise<Record<string, unknown>>((resolve, reject) => { const tx = db.transaction('device-setup-removal'), request = tx.objectStore('device-setup-removal').get('removed'); let value!: Record<string, unknown>;
      request.onsuccess = () => { value = request.result; }; tx.oncomplete = () => resolve(value); tx.onabort = () => reject(tx.error); });
    expect(row.profile).toBe(h.row.id); expect(row.person).toBe(h.row.person); expect(row.device).toBe(h.row.device); if (hash) expect(row.imageSha256).toBe(hash);
  } finally { db.close(); }
}

it.each(['initial', 'pending', 'installing', 'partial', 'installed', 'completed'] as const)('removes an actual native %s target through registry-last cleanup and an exact permanent image commitment', async phase => {
  const h = await harness(phase), before = await h.image(), hash = deviceSetupRemovalImageDigest(before, () => {}), unlock = vi.spyOn(h.key, 'unlockGrace'), sign = vi.spyOn(h.signer, 'signEvent');
  const result = await h.run(); expect(result).toEqual({ intent: true, stamp: true, receipt: 'receipt-added', store: 'removed', keys: true, wrapping: 'removed', registry: true });
  expect(unlock).not.toHaveBeenCalled(); expect(sign).not.toHaveBeenCalled(); await removed(h, hash);
});
it('holds unprovable other-adult ciphertext before native intent, stamp or erasure', async () => {
  const h = await harness('pending', true), before = await h.image(), keys = await keyRows(h);
  const error = await h.run().catch(error => error); expect(error).toBeInstanceOf(DeviceSetupRemovalHeld);
  expect(error).toMatchObject({ cause: { reason: 'invalid-fact' }, known: { intent: false, stamp: false, receipt: null, store: null, keys: false, wrapping: null, registry: false } });
  expect(await h.image()).toEqual(before); expect(await keyRows(h)).toEqual(keys); expect((await h.db.profile(h.row.id))!.deviceSetup).toBe(h.row.deviceSetup);
});
it.each(['receipt', 'store'] as const)('reuses a completed target original receipt after known %s completion and a late falsy failure', async phase => {
  const h = await harness();
  if (phase === 'receipt') { const actual = receiptModule.addNativeDeviceSetupRemovalReceipt; vi.spyOn(receiptModule, 'addNativeDeviceSetupRemovalReceipt').mockImplementation(async args => { await actual(args); throw false; }); }
  else { const actual = storeModule.removeDeviceSetupStore; vi.spyOn(storeModule, 'removeDeviceSetupStore').mockImplementation(async args => { await actual(args); throw false; }); }
  await expect(h.run()).rejects.toMatchObject({ cause: false, known: { intent: true, stamp: true, receipt: 'receipt-added', store: phase === 'store' ? 'removed' : null, keys: false, registry: false } });
  const before = await keyRows(h), saved = before.values.find(item => (item as unknown[])[0] === h.row.id + '/' + DEVICE_SETUP_REMOVAL_RECEIPT_KEY); expect(saved).toBeDefined(); vi.restoreAllMocks();
  const encrypt = vi.spyOn(crypto.subtle, 'encrypt'), result = await h.run(); expect(result.receipt).toBe('receipt-present'); expect(result.store).toBe(phase === 'store' ? 'already-removed' : 'removed'); expect(encrypt).not.toHaveBeenCalled(); await removed(h);
});
it.each(['source', 'target'] as const)('removes a completed target after a %s identity cut without requiring ordinary readiness', async which => {
  const h = await harness(), target = which === 'source' ? h.base.s.fx.devices.mumPhone.pubkey : h.row.device;
  const event = h.base.s.fx.signAs('mum', { kind: 4469, created_at: h.base.clock.nowSeconds(), tags: [['p', target], ['cut', '0'], ['app', 'fathom']], content: '' });
  const removal = h.base.s.fx.sealWith(h.base.s.fx.devices.dadPhone, 'mum', 'family', { l: '1000000', type: 'device', item: deviceItemId(target), op: 'edit', set: { removal: { by: 'identity', cut: '0', event } } }, 200), tags = readFactTags(removal)!;
  await h.store.commit({ events: { put: [{ id: removal.id, wire: wireJson(removal), kind: removal.kind, author: removal.pubkey, v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.base.clock.nowSeconds() }] } });
  await expect(h.run()).resolves.toMatchObject({ registry: true, keys: true }); await removed(h);
});
it('removes a completed target after source close and QR expiry', async () => {
  const h = await harness(); await h.base.source.close(); await h.base.clock.advance(24 * 60 * 60 * 1000);
  await expect(h.run()).resolves.toMatchObject({ registry: true }); await removed(h);
});
it('checks the broad public handoff after cancellation queued beyond actual profile release', async () => {
  const h = await harness(), actual = h.base.locks, acquire = actual.tryHold.bind(actual); let lost = false;
  h.ports.locks = { withLock: actual.withLock.bind(actual), async tryHold(name) {
    const held = await acquire(name); if (!held || name !== writerLockName(h.row.device)) return held;
    return { release() { held.release(); queueMicrotask(() => queueMicrotask(() => { lost = true; })); } };
  } };
  await expect(h.run(() => { if (lost) throw 0; })).rejects.toMatchObject({ cause: 0, known: { registry: true, keys: true, store: 'removed' } }); await removed(h);
});
it('retains real writers and root bytes through a delayed actual root-provider settlement after cancellation', async () => {
  const h = await harness(), actual = historyModule.closeDeviceSetupHistory; let enter!: () => void, release!: () => void, root!: Uint8Array, settled = false, first = true;
  const entry = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(historyModule, 'closeDeviceSetupHistory').mockImplementation(args => actual({ ...args, async rootFor(vault, fp) {
    const bytes = await args.rootFor(vault, fp); if (bytes && first) { first = false; root = bytes; enter(); await gate; } return bytes;
  } }));
  const pending = h.run().finally(() => { settled = true; }); void pending.catch(() => {}); await entry; h.scope.cancel();
  try {
    await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); expect(root.some(byte => byte !== 0)).toBe(true);
    for (const name of [writerLockName(h.row.device), 'fathom-write-' + dbName(h.row.device)]) { const hold = await h.base.locks.tryHold(name); if (hold) await hold.release(); expect(hold).toBeNull(); }
  } finally { release(); }
  await expect(pending).rejects.toMatchObject({ cause: { name: 'AbortError' }, known: { intent: false, stamp: false, keys: false, registry: false } }); expect(root).toEqual(new Uint8Array(32));
});
