import { DEVICE_SETUP_IMAGE_LIMITS } from '../core/sync/device-setup-store';
import { createDeviceSetupTargetHelloTransfer, type DeviceSetupTargetHelloTransferPorts } from './device-setup-target-hello-transfer';
import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { readDeviceKey, writerLockName } from './key-names';
import { initializeDeviceSetupTarget } from './device-setup-target';
import { readDeviceSetupTargetHello } from './device-setup-target-hello';
import { receiveDeviceSetupTargetBatch } from './device-setup-target-ingress';
import { OpeningScope } from '../core/opening';
import { insecureSeededRng } from '../core/ports';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, metaKeyName } from '../core/keys/meta-seal';
import { dbName, META } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots } from '../platform/browser/keystore-storage';
import { openIdbStore } from '../platform/idb/idb-store';
import * as initial from './device-setup-removal-initial';
import * as imageModule from '../platform/idb/device-setup-removal-image';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const base = await deviceSetupPairFixture(); cleanup.push(() => base.close());
  const db = await openDeviceDb({ factory: base.factory, keyRange: IDBKeyRange }); cleanup.push(() => db.close());
  const slots = new Map<string, string>(), strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; }, getItem(name: string) { return slots.get(name) ?? null; },
    setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const grace = idbGraceSlots(base.factory), keys = new Map<string, ReturnType<typeof profileKeyStore>>();
  const keyStoreFor = (profile: string) => { let key = keys.get(profile); if (!key) { key = profileKeyStore({ idb: base.factory, profileId: profile, strings, grace, locks: base.locks,
    rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); keys.set(profile, key); } return key; };
  cleanup.push(() => { for (const key of keys.values()) key.lock(); });
  const issued = await base.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await initializeDeviceSetupTarget({ ...base.ports, db, keyStoreFor }, issued.qr, { scope: base.targetScope, check() {}, onUri() {} });
  if (target.kind !== 'pending' || target.held !== null || target.hello !== 'staged') throw Error('fixture initialization');
  const row = (await db.profile(target.profile))!, key = keyStoreFor(row.id); await key.unlockGrace(); const device = (await readDeviceKey(key))!; key.lock(); cleanup.push(() => { device.secretKey.fill(0); });
  const store = await openIdbStore({ factory: base.factory, devicePubkey: row.device }); cleanup.push(() => store.close());
  const hello = (await store.events()).find(event => event.kind === 1059)!, scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports = { db, factory: base.factory, strings, locks: base.locks, clock: base.clock }, control = { scope, check() {} };
  const run = () => readDeviceSetupTargetHello(ports, row.id, row.deviceSetup!, control);
  const highWater = async (value: number) => key.withExistingDeviceSetupReadKey(async source => {
    const raw = (await source.get(metaKeyName))!, vault = createMetaVault(raw, insecureSeededRng('hello-index-test')), work = new OpeningScope();
    try { const codec = createDeviceSetupMetadata({ device, person: row.person, vault, scope: work, check() {} }), index = codec.openIndex((await store.meta(DEVICE_SETUP_INDEX_META_NAME))!);
      await store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: codec.sealIndex({ ...index, highWater: value }) } }); }
    finally { work.cancel(); vault.wipe(); raw.fill(0); }
  }, () => {});
  return { ...base, db, key, keyStoreFor, device, row, store, hello, scope, ports, control, run, highWater, slots };
}

it('reads only the exact original outer hello without any native write, signer or ordinary opening', async () => {
  const h = await harness(), before = await h.store.readAll(), databases = await h.factory.databases(), savedSlots = [...h.slots];
  for (const method of ['add', 'put', 'delete', 'clear'] as const) vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(() => { throw Error('hello read attempted a native write'); });
  const value = await h.run(); expect(value).toEqual({ kind: 'hello', profile: h.row.id, reservation: h.row.deviceSetup, device: h.row.device, source: h.s.fx.devices.mumPhone.pubkey, wire: h.hello.wire, relays: expect.any(Array) });
  expect(value.relays.length).toBeGreaterThan(0); expect(Object.isFrozen(value.relays)).toBe(true);
  expect(Object.isFrozen(value)).toBe(true); expect(Object.keys(value).sort()).toEqual(['device','kind','profile','relays','reservation','source','wire']);
  expect(await h.store.readAll()).toEqual(before); expect(await h.factory.databases()).toEqual(databases); expect([...h.slots]).toEqual(savedSlots);
});
it('repeats the same retained wire without nonce consumption or queue receipts', async () => {
  const h = await harness(), before = await h.store.readAll(); expect(await h.run()).toEqual(await h.run()); expect(await h.store.readAll()).toEqual(before);
});
it('refuses an already cancelled read before the actual registry provider', async () => {
  const h = await harness(), read = vi.spyOn(h.db, 'profile'); h.scope.cancel(); await expect(h.run()).rejects.toMatchObject({ cause: { name: 'AbortError' } }); expect(read).not.toHaveBeenCalled();
});
it('refuses a busy profile before factory, strings or clock getters', async () => {
  const h = await harness(), hold = await h.locks.tryHold(writerLockName(h.row.device)), read = vi.fn(() => h.factory); expect(hold).not.toBeNull();
  try { await expect(readDeviceSetupTargetHello({ ...h.ports, get factory() { return read(); } }, h.row.id, h.row.deviceSetup!, h.control)).rejects.toMatchObject({ cause: { reason: 'busy' } }); }
  finally { await hold!.release(); } expect(read).not.toHaveBeenCalled();
});
it('refuses a changed actual reservation before any native key lookup', async () => {
  const h = await harness(), factory = vi.fn(() => h.factory);
  await expect(readDeviceSetupTargetHello({ ...h.ports, get factory() { return factory(); } }, h.row.id, 'ab'.repeat(16), h.control)).rejects.toMatchObject({ cause: { reason: 'invalid-context' } }); expect(factory).not.toHaveBeenCalled();
});
it('fences a factory getter that cancels before returning native ports', async () => {
  const h = await harness(), read = vi.fn(() => h.ports.strings);
  await expect(readDeviceSetupTargetHello({ ...h.ports, get factory() { h.scope.cancel(); return h.factory; }, get strings() { return read(); } }, h.row.id, h.row.deviceSetup!, h.control)).rejects.toMatchObject({ cause: { name: 'AbortError' } }); expect(read).not.toHaveBeenCalled();
});
it.each([false, null, 0, undefined])('preserves an exact falsy provider error %s while later release also fails', async cause => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks), locks = { ...h.locks, async tryHold(name: string) { const hold = await acquire(name); return hold && { async release() { await hold.release(); throw Error('later release'); } }; } };
  await expect(readDeviceSetupTargetHello({ ...h.ports, locks, get clock(): typeof h.clock { throw cause; } }, h.row.id, h.row.deviceSetup!, h.control)).rejects.toMatchObject({ cause });
});
it('checks the current expiry rather than treating retained pending state as a wire grant', async () => {
  const h = await harness(), before = await h.store.readAll(); await h.clock.advance(600000);
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'expired' } }); expect(await h.store.readAll()).toEqual(before);
});
it('checks the actual saved authenticated index clock floor', async () => {
  const h = await harness(); await h.highWater(h.clock.nowSeconds() + 50); const before = await h.store.readAll();
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'clock-rollback' } }); expect(await h.store.readAll()).toEqual(before);
});
it('refuses a clock that rolls back during actual cleanup', async () => {
  const h = await harness(), at = h.clock.nowSeconds(); let reads = 0; h.ports.clock = { ...h.clock, nowSeconds() { return ++reads < 3 ? at + 1 : at; } };
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'clock-rollback' } });
});
it('requires the actual staged event and queue rather than only the sealed bootstrap', async () => {
  const h = await harness(); await h.store.commit({ events: { del: [h.hello.id] }, outbox: { del: ['event:' + h.hello.id] } });
  const native = await new Promise<IDBDatabase>((resolve,reject) => { const request = h.factory.open(dbName(h.row.device)); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve,reject) => { const tx = native.transaction('fact-meta','readwrite'); tx.objectStore('fact-meta').put({ source: 'state', id: 'revision', value: 0 }); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); } finally { native.close(); }
  const before = await h.store.readAll();
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'unstaged' } }); expect(await h.store.readAll()).toEqual(before);
});
it('holds a changed blocked outgoing queue without normalizing or repairing it', async () => {
  const h = await harness(), queue = (await h.store.outbox())[0]!; await h.store.commit({ outbox: { put: [{ ...queue, relays: { 'wss://unapproved.example': { state: 'ok', attempts: 1, nextAt: null } } }] } });
  const before = await h.store.readAll(); await expect(h.run()).rejects.toBeDefined(); expect(await h.store.readAll()).toEqual(before);
});
it('holds a typed barrier and preserves its original hello', async () => {
  const h = await harness(); await h.store.commit({ deleted: { put: [{ type: 'event', id: h.hello.id, author: h.hello.author, c: null, at: h.clock.nowSeconds() }] } }); const before = await h.store.readAll();
  await expect(h.run()).rejects.toBeDefined(); expect(await h.store.readAll()).toEqual(before);
});
it('holds ordinary floors without installing or clearing anything', async () => {
  const h = await harness(); await h.store.commit({ meta: { [META.mode]: '2' } }); const before = await h.store.readAll();
  await expect(h.run()).rejects.toBeDefined(); expect(await h.store.readAll()).toEqual(before);
});
it('refuses a removing incarnation without deleting wrapping or registry state', async () => {
  const h = await harness(), name = 'fathom-' + h.row.id + '.deviceSetupIncarnation'; h.slots.set(name, 'removing-v1'); const before = await h.store.readAll();
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'removing' } }); expect(h.slots.get(name)).toBe('removing-v1'); expect(await h.db.profile(h.row.id)).toEqual(h.row); expect(await h.store.readAll()).toEqual(before);
});
it('does not recreate a missing original Store', async () => {
  const h = await harness(); await h.store.close(); await new Promise<void>((resolve, reject) => { const request = h.factory.deleteDatabase(dbName(h.row.device)); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  await expect(h.run()).rejects.toBeDefined(); expect((await h.factory.databases()).some(db => db.name === dbName(h.row.device))).toBe(false);
});
it('compares physical rows after protected readers actually retire', async () => {
  const h = await harness(), close = DeviceSetupProtectedRead.prototype.close; let changed = false;
  vi.spyOn(DeviceSetupProtectedRead.prototype, 'close').mockImplementation(async function (this: DeviceSetupProtectedRead) { await close.call(this); if (!changed) { changed = true; await h.store.commit({ meta: { [META.counter]: 'changed-after-secret-retirement' } }); } });
  await expect(h.run()).rejects.toMatchObject({ cause: { reason: 'changed-image' } }); expect(changed).toBe(true); expect(await h.store.meta(META.counter)).toBe('changed-after-secret-retirement');
});
it('keeps the initial audit inside the bound the whole operation has for its rows', async () => {
  const h = await harness(), actual = initial.inspectInitialDeviceSetupTargetImage;
  vi.spyOn(initial, 'inspectInitialDeviceSetupTargetImage').mockImplementation(async capture => { capture.charge(DEVICE_SETUP_IMAGE_LIMITS.bytes); return actual(capture); });
  await expect(h.run()).rejects.toBeDefined();
});
it('keeps the writer through a cancelled late actual image read and drains before returning', async () => {
  const h = await harness(), actual = imageModule.readDeviceSetupRemovalImage, entered = deferred(), finish = deferred(); let settled = false;
  vi.spyOn(imageModule, 'readDeviceSetupRemovalImage').mockImplementation(async args => { const result = await actual(args); entered.resolve(); await finish.promise; return result; });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([entered.promise, running.then(() => { throw Error('image did not enter'); })]); h.scope.cancel(); await tick();
  expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.row.device))).toBeNull(); finish.resolve(); await expect(running).rejects.toMatchObject({ cause: { name: 'AbortError' } });
  const held = await h.locks.tryHold(writerLockName(h.row.device)); expect(held).not.toBeNull(); await held!.release();
});
it('denies wire data after queued profile release cancellation', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks), entered = deferred(), finish = deferred(); let settled = false;
  const locks = { ...h.locks, async tryHold(name: string) { const hold = await acquire(name); return hold && { async release() { entered.resolve(); await finish.promise; await hold.release(); } }; } };
  const running = readDeviceSetupTargetHello({ ...h.ports, locks }, h.row.id, h.row.deviceSetup!, h.control); void running.then(() => { settled = true; }, () => { settled = true; });
  await Promise.race([entered.promise, running.then(() => { throw Error('release did not enter'); })]); h.scope.cancel(); await tick(); expect(settled).toBe(false); finish.resolve();
  await expect(running).rejects.toMatchObject({ cause: { name: 'AbortError' } });
});
it('checks expiry again after the actual profile release', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks), locks = { ...h.locks, async tryHold(name: string) { const hold = await acquire(name); return hold && { async release() { await hold.release(); await h.clock.advance(600000); } }; } };
  await expect(readDeviceSetupTargetHello({ ...h.ports, locks }, h.row.id, h.row.deviceSetup!, h.control)).rejects.toMatchObject({ cause: { reason: 'expired' } });
});
it('refuses incoming ciphertext instead of resetting to initial hello authority', async () => {
  const h = await harness(), accepted = await h.source.acceptDeviceSetupSourceHello(h.hello.wire); if (accepted.kind !== 'candidate') throw Error('fixture acceptance');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); const packet = await h.source.readDeviceSetupSourcePacket(bound.fact); if (packet.kind !== 'packet') throw Error('fixture packet');
  await receiveDeviceSetupTargetBatch(h.ports, h.row.id, h.row.deviceSetup!, packet.wires, h.control); const before = await h.store.readAll();
  await expect(h.run()).rejects.toBeDefined(); expect(await h.store.readAll()).toEqual(before);
});

function transfer(h: Awaited<ReturnType<typeof harness>>, send: DeviceSetupTargetHelloTransferPorts['send']) {
  const controller = createDeviceSetupTargetHelloTransfer({ ...h.ports, send });
  cleanup.push(async () => { await controller.close().catch(() => {}); });
  return { controller, reference: { profile: h.row.id, reservation: h.row.deviceSetup! } };
}
const transferOutcome = <T>(work: Promise<T>) => work.then(value => ({ value }), error => ({ error }));

it('hello transfer construction is inert and its original ciphertext port has no native or destination authority', async () => {
  const h = await harness(), read = vi.spyOn(h.db,'profile'), receivers: unknown[] = [], inputs: unknown[] = [];
  const send = vi.fn(async function(this: unknown,input: Readonly<{ wire: string; relays: readonly string[]; signal: AbortSignal }>) { receivers.push(this); inputs.push(input); });
  const p = transfer(h,send); expect(read).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  const before = await h.store.readAll(), result = await p.controller.send(p.reference);
  expect(result).toEqual({ kind: 'finished', delivery: 'unverified', ...p.reference, device: h.row.device, source: h.s.fx.devices.mumPhone.pubkey });
  expect(send).toHaveBeenCalledTimes(1); expect(receivers).toEqual([undefined]);
  const input = inputs[0] as { wire: string; relays: readonly string[]; signal: AbortSignal }; expect(Object.keys(input).sort()).toEqual(['profile','relays','reservation','signal','wire']); expect(input.relays.length).toBeGreaterThan(0); expect(Object.isFrozen(input.relays)).toBe(true); expect(Object.isFrozen(input)).toBe(true); expect(input.wire).toBe(h.hello.wire); expect(input.signal).toBeInstanceOf(AbortSignal);
  expect(p.controller.state.known).toEqual({ dispatched: true, settled: true, fulfilled: true }); expect(await h.store.readAll()).toEqual(before);
});
it('hello transfer holds neither actual native writer during physical I/O', async () => {
  const h = await harness(); let available = false;
  const p = transfer(h,async () => {
    const profile = await h.locks.tryHold(writerLockName(h.row.device)), store = await h.locks.tryHold('fathom-write-' + dbName(h.row.device));
    const keys = await h.locks.tryHold('fathom-keystore-' + h.row.id), io = await h.locks.tryHold('fathom-keystore-io-' + h.row.id);
    try { available = profile !== null && store !== null && keys !== null && io !== null; await tick(); }
    finally { await io?.release(); await keys?.release(); await store?.release(); await profile?.release(); }
  });
  expect((await p.controller.send(p.reference)).kind).toBe('finished'); expect(available).toBe(true);
});
it('hello transfer reuses the exact original wire without writes, queue receipts or nonce consumption', async () => {
  const h = await harness(), before = await h.store.readAll(), send = vi.fn(async () => {}), p = transfer(h,send);
  for (const method of ['add','put','delete','clear'] as const) vi.spyOn(IDBObjectStore.prototype,method).mockImplementation(() => { throw Error('transfer attempted a native write'); });
  expect((await p.controller.send(p.reference)).kind).toBe('finished'); expect((await p.controller.send(p.reference)).kind).toBe('finished');
  expect(send.mock.calls.map(call => (call as unknown as [{ wire: string }])[0].wire)).toEqual([h.hello.wire,h.hello.wire]); expect(await h.store.readAll()).toEqual(before);
});
it('hello transfer freshly checks negative native history after actual I/O without overwriting it', async () => {
  const h = await harness(); let changed!: Awaited<ReturnType<typeof h.store.readAll>>;
  const p = transfer(h,async () => { await h.store.commit({ deleted: { put: [{ type: 'event', id: h.hello.id, author: h.hello.author, c: null, at: h.clock.nowSeconds() }] } }); changed = await h.store.readAll(); });
  const outcome = await transferOutcome(p.controller.send(p.reference));
  expect(outcome).toMatchObject({ error: { known: { dispatched: true, settled: true, fulfilled: true } } }); expect(await h.store.readAll()).toEqual(changed);
});
it('hello transfer expiry during I/O holds after physical fulfillment without peer completion', async () => {
  const h = await harness(), p = transfer(h,async () => { await h.clock.advance(600000); });
  const outcome = await transferOutcome(p.controller.send(p.reference)); expect(outcome).toMatchObject({ error: { cause: { cause: { reason: 'expired' } }, known: { dispatched: true, settled: true, fulfilled: true } } });
});
it('hello transfer clocks cannot roll back between the two independently owned native reads', async () => {
  const h = await harness(); let now = h.clock.nowSeconds() + 1; h.ports.clock = { ...h.clock, nowSeconds: () => now };
  const p = transfer(h,async () => { now--; });
  expect(await transferOutcome(p.controller.send(p.reference))).toMatchObject({ error: { cause: { message: 'Hello transfer clock rollback' }, known: { dispatched: true, settled: true, fulfilled: true } } });
});
it('hello transfer does not dispatch an expired, changed or cancelled original reference', async () => {
  const h = await harness(), send = vi.fn(async () => {}), p = transfer(h,send), abort = new AbortController(); abort.abort();
  expect(await transferOutcome(p.controller.send({ ...p.reference, signal: abort.signal }))).toMatchObject({ error: { known: { dispatched: false, settled: false, fulfilled: false } } });
  expect(await transferOutcome(p.controller.send({ ...p.reference, reservation: 'ab'.repeat(16) }))).toMatchObject({ error: { known: { dispatched: false } } });
  await h.clock.advance(600000); expect(await transferOutcome(p.controller.send(p.reference))).toMatchObject({ error: { known: { dispatched: false } } }); expect(send).not.toHaveBeenCalled();
});
it('hello transfer ignores synthetic abort events and caller signal shadow methods', async () => {
  const h = await harness(), abort = new AbortController(), shadow = vi.fn(() => { throw false; });
  Object.defineProperties(abort.signal,{ aborted: { get: shadow }, addEventListener: { get: shadow }, removeEventListener: { get: shadow } });
  const p = transfer(h,async () => { abort.signal.dispatchEvent(new Event('abort')); });
  const outcome = await transferOutcome(p.controller.send({ ...p.reference, signal: abort.signal }));
  expect(outcome).toMatchObject({ value: { kind: 'finished', delivery: 'unverified' } }); expect(shadow).not.toHaveBeenCalled();
});
it('hello transfer close retains a late actual producer and publishes one completion before abort reentry', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(); let nested: Promise<void> | undefined;
  const p = transfer(h,async ({signal}) => { signal.addEventListener('abort',() => { nested = p.controller.close(); }); entered.resolve(); await finish.promise; });
  const outcome = transferOutcome(p.controller.send(p.reference)); await Promise.race([entered.promise, outcome.then(() => { throw Error('transfer did not enter physical I/O'); })]); let settled = false; const closing = p.controller.close(); void closing.then(() => { settled = true; });
  try { expect(nested).toBe(closing); expect(p.controller.close()).toBe(closing); await tick(); expect(settled).toBe(false); expect(p.controller.state.known).toEqual({ dispatched: true, settled: false, fulfilled: false }); }
  finally { finish.resolve(); }
  expect(await outcome).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: true, settled: true, fulfilled: true } } }); await closing; expect(p.controller.state.phase).toBe('closed');
});
it('hello transfer caller cancellation cannot detach real I/O or substitute success for known dispatch', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), abort = new AbortController(); let child: AbortSignal | undefined;
  const p = transfer(h,async ({ signal }) => { child = signal; entered.resolve(); await finish.promise; });
  let settled = false; const outcome = transferOutcome(p.controller.send({ ...p.reference, signal: abort.signal })); void outcome.then(() => { settled = true; }); await Promise.race([entered.promise, outcome.then(() => { throw Error('transfer did not enter physical I/O'); })]); abort.abort();
  try { await tick(); expect(settled).toBe(false); expect(p.controller.state.known.settled).toBe(false); expect(child?.aborted).toBe(true); }
  finally { finish.resolve(); }
  expect(await outcome).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: true, settled: true, fulfilled: true } } });
});
it.each([false,null,0,undefined])('hello transfer preserves first producer failure %s across a later falsy cleanup hold', async cause => {
  const h = await harness(), p = transfer(h,async () => { vi.spyOn(OpeningScope.prototype,'cancel').mockImplementationOnce(() => { throw 'later-transfer-cleanup'; }); throw cause; });
  expect(await transferOutcome(p.controller.send(p.reference))).toMatchObject({ error: { cause, known: { dispatched: true, settled: true, fulfilled: false } } });
  expect(await transferOutcome(p.controller.close())).toEqual({ error: 'later-transfer-cleanup' });
});
it('hello transfer reserves across facades before any refused caller reference getters', async () => {
  const h = await harness(), entered = deferred(), finish = deferred(), one = transfer(h,async () => { entered.resolve(); await finish.promise; }), two = transfer(h,async () => {}), getter = vi.fn(() => h.row.id);
  const result = transferOutcome(one.controller.send(one.reference)); await Promise.race([entered.promise, result.then(() => { throw Error('transfer did not enter physical I/O'); })]);
  try { expect(await two.controller.send({ get profile() { return getter(); }, reservation: h.row.deviceSetup! })).toEqual({ kind: 'refused', reason: 'busy' }); expect(getter).not.toHaveBeenCalled(); await two.controller.close(); expect(one.controller.state.known.settled).toBe(false); }
  finally { finish.resolve(); }
  expect(await result).toMatchObject({ value: { kind: 'finished', delivery: 'unverified' } });
});
it('closed hello transfer refuses without reading options or native ports', async () => {
  const h = await harness(), p = transfer(h,async () => {}), getter = vi.fn(() => h.row.id), read = vi.spyOn(h.db,'profile'); await p.controller.close();
  expect(await p.controller.send({ get profile() { return getter(); }, reservation: h.row.deviceSetup! })).toEqual({ kind: 'refused', reason: 'closed' }); expect(getter).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
});

it('hello transfer denies success after native completion when caller abort arrives during final listener cleanup', async () => {
  const h = await harness(), abort = new AbortController(), p = transfer(h,async ({signal}) => { signal.addEventListener('abort',() => abort.abort(),{ once: true }); });
  expect(await transferOutcome(p.controller.send({ ...p.reference, signal: abort.signal }))).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: true, settled: true, fulfilled: true } } });
});
