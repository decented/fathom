import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { PALETTE } from '../core';
import { rootKeyName, rootsIndexName } from '../core/keys/keyring';
import { metaKeyName } from '../core/keys/meta-seal';
import { rootFingerprint } from '../core/keys/vault';
import { cryptoRng, insecureSeededRng } from '../core/ports';
import { OpeningScope } from '../core/opening';
import { openFathom } from '../core/session';
import { dbName, META } from '../core/store/store';
import { DEVICE_DB_NAME, openDeviceDb } from '../platform/browser/device-db';
import { profileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots } from '../platform/browser/keystore-storage';
import { openIdbStore } from '../platform/idb/idb-store';
import { createProfile } from './profiles';
import { readDeviceKey, writeDeviceKey, writerLockName } from './key-names';
import { createDeviceSetupSourceTransfer } from './device-setup-source-transfer';
import { createDeviceSetupNativeSourceReaderFactory } from './device-setup-source-reader';

const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const profile = '9a'.repeat(16), tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const target = await h.target(issued.qr); target.keys.lock();
  const candidate = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (candidate.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(candidate.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const expected = await h.source.readDeviceSetupSourcePacket(bound.fact); if (expected.kind !== 'packet') throw Error('fixture packet');
  const rows = await h.sourceStore.readAll(), deleted = await h.sourceStore.deletedRows(), page = await h.sourceStore.metaNames('', 8192);
  if (page.more) throw Error('fixture metadata'); const meta: Record<string, string> = {};
  for (const name of page.names) { const value = await h.sourceStore.meta(name); if (value === null) throw Error('fixture metadata row'); meta[name] = value; }
  await h.source.close();
  const sourceStore = await openIdbStore({ factory: h.factory, devicePubkey: h.s.fx.devices.mumPhone.pubkey }); cleanup.push(() => sourceStore.close());
  await sourceStore.commit({ events: { put: rows.events }, parked: { put: rows.parked }, outbox: { put: rows.outbox }, deleted: { put: deleted }, meta });
  const map = new Map<string, string>(), strings = { get length() { return map.size; }, key(index: number) { return [...map.keys()][index] ?? null; },
    getItem(name: string) { return map.get(name) ?? null; }, setItem(name: string, value: string) { map.set(name, value); }, removeItem(name: string) { map.delete(name); } };
  const keys = profileKeyStore({ idb: h.factory, profileId: profile, strings, grace: idbGraceSlots(h.factory), locks: h.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); cleanup.push(() => keys.lock());
  if (!(await keys.unlockGrace())) throw Error('fixture native grace');
  const names = [metaKeyName, ...Object.values(h.s.fx.vaults).flatMap(vault => [rootKeyName(vault.vaultId, rootFingerprint(vault.root)), rootsIndexName(vault.vaultId)])];
  for (const name of names) { const bytes = await h.sourceKeys.get(name); if (!bytes) throw Error('fixture retained native key'); try { await keys.put(name, bytes); } finally { bytes.fill(0); } }
  await writeDeviceKey(keys, h.s.fx.devices.mumPhone); keys.lock();
  const registry = await openDeviceDb({ factory: h.factory, keyRange: IDBKeyRange }); cleanup.push(() => registry.close());
  await createProfile(registry, { rng: insecureSeededRng('native-source-registry'), clock: h.clock }, { id: profile, person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.mumPhone.pubkey,
    role: 'guardian', name: 'Source', colour: PALETTE[0]!, familyId: h.s.fx.familyId, anchor: h.s.fx.people.mum.pubkey });
  const context = { profile, person: h.s.fx.people.mum.pubkey, device: h.s.fx.devices.mumPhone.pubkey };
  const ports = { factory: h.factory, strings, locks: h.locks, clock: h.clock }, factory = createDeviceSetupNativeSourceReaderFactory(ports, context);
  async function reader(signal = new AbortController().signal) { const value = await factory({ signal }); cleanup.push(() => value.close().catch(() => {})); return value; }
  return { ...h, target, bound, expected, sourceStore, keys, registry, map, context, ports, openReader: factory, reader };
}

it('native source reader construction and open are inert and the actual Core packet matches the original retained ciphertext', async () => {
  const h = await fixture(), opened = vi.spyOn(h.factory, 'open'), random = vi.spyOn(cryptoRng, 'bytes');
  const before = await h.sourceStore.readAll(), reader = await h.reader(); expect(opened).not.toHaveBeenCalled(); expect(random).not.toHaveBeenCalled();
  const put = vi.spyOn(IDBObjectStore.prototype, 'put'), remove = vi.spyOn(IDBObjectStore.prototype, 'delete'), encrypt = vi.spyOn(crypto.subtle, 'encrypt');
  const result = await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact));
  expect(result).toEqual({ value: { ...h.expected, index: [expect.stringMatching(/"kind":1059/)] } }); await reader.close();
  expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled(); expect(encrypt).not.toHaveBeenCalled(); // One key-store read (its 16-byte draw); every other draw signs the packet's index wraps (M4 task 6).
  expect(random.mock.calls.filter(call => call[0] === 16)).toEqual([[16]]); expect(await h.sourceStore.readAll()).toEqual(before);
});

it('native source reader composes actual transfer with no native profile Store key-state or key-I/O writer during output', async () => {
  const h = await fixture(), observations: unknown[] = [], random = vi.spyOn(cryptoRng, 'bytes'), put = vi.spyOn(IDBObjectStore.prototype, 'put');
  const transfer = createDeviceSetupSourceTransfer({ open: h.openReader, clock: h.clock, async send(this: void, input) {
    const available: boolean[] = [];
    for (const name of [writerLockName(h.context.device), 'fathom-write-' + dbName(h.context.device), 'fathom-keystore-' + profile, 'fathom-keystore-io-' + profile]) { const lease = await h.locks.tryHold(name); available.push(lease !== null); await lease?.release(); }
    observations.push({ receiver: this, fields: Reflect.ownKeys(input), frozen: Object.isFrozen(input) && Object.isFrozen(input.wires), wires: input.wires, available });
  } }); cleanup.push(() => transfer.close().catch(() => {}));
  expect(await outcome(transfer.send({ fact: h.bound.fact }))).toMatchObject({ value: { kind: 'finished', delivery: 'unverified', occurrences: h.expected.wires.length } });
  expect(observations).toEqual([{ receiver: undefined, fields: ['wires', 'index', 'relays', 'signal'], frozen: true, wires: h.expected.wires, available: [true, true, true, true] }]);
  expect(random.mock.calls.filter(call => call[0] === 16)).toEqual([[16], [16]]); expect(put).not.toHaveBeenCalled();
});

it('native source reader refuses the actual retained ordinary profile writer instead of using its old Core', async () => {
  const h = await fixture(), lease = await h.locks.tryHold(writerLockName(h.context.device)); if (!lease) throw Error('fixture writer');
  const reader = await h.reader(); try { expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toMatchObject({ error: { reason: 'busy' } }); } finally { await lease.release(); }
  await reader.close();
});

it('native source reader copies fixed native ports and selected identity before later host retarget', async () => {
  const h = await fixture(), ports = { ...h.ports }, identity = { ...h.context }, factory = createDeviceSetupNativeSourceReaderFactory(ports, identity);
  ports.factory = new IDBFactory(); identity.device = 'ef'.repeat(32); const reader = await factory({ signal: new AbortController().signal }); cleanup.push(() => reader.close().catch(() => {}));
  expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toEqual({ value: { ...h.expected, index: [expect.stringMatching(/"kind":1059/)] } });
});

it('native source reader rejects constructor accessors and extra backend authority without invoking getters or native open', async () => {
  const h = await fixture(), getter = vi.fn(() => profile), opened = vi.spyOn(h.factory, 'open');
  expect(() => createDeviceSetupNativeSourceReaderFactory(h.ports, { ...h.context, get profile() { return getter(); } })).toThrowError();
  expect(() => createDeviceSetupNativeSourceReaderFactory({ ...h.ports, endpoint: 'wss://forbidden.example' } as never, h.context)).toThrowError();
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});

it('native source reader denies command-selected backend and wire getters before native lookup', async () => {
  const h = await fixture(), reader = await h.reader(), getter = vi.fn(), opened = vi.spyOn(h.ports.factory, 'open');
  expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact, { get wires() { return getter(); } } as never))).toMatchObject({ error: { reason: 'invalid-options' } });
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled(); await reader.close();
});

it.each(['removed', 'child', 'protected'] as const)('native source reader freshly holds actual %s registry state before a native Core', async change => {
  const h = await fixture();
  if (change === 'removed') await h.registry.removeProfile(profile);
  if (change === 'child') {
    const row = await h.registry.profile(profile), db = await new Promise<IDBDatabase>((resolve, reject) => { const request = h.factory.open(DEVICE_DB_NAME); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    try { await new Promise<void>((resolve, reject) => { const tx = db.transaction('profiles', 'readwrite'); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); tx.objectStore('profiles').put({ ...row, role: 'child' }); }); } finally { db.close(); }
  }
  if (change === 'protected') await h.registry.updateProfile(profile, { lock: 'pin' });
  const reader = await h.reader(), random = vi.spyOn(cryptoRng, 'bytes');
  expect('error' in await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toBe(true); expect(random).not.toHaveBeenCalled(); await reader.close();
});

it('native source reader retains actual crypto during cancellation and shares physical close before returning any data', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), abort = new AbortController(); unblock.push(release.resolve);
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let gated = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const result = await decrypt(...args); if (!gated && (args[0] as AesGcmParams).additionalData !== undefined) { gated = true; entered.resolve(); await release.promise; } return result; });
  const reader = await h.reader(abort.signal), result = outcome(reader.readDeviceSetupSourcePacket(h.bound.fact));
  await Promise.race([entered.promise, result.then(() => { throw Error('native source crypto did not enter'); })]); abort.abort(); let settled = false;
  const closing = reader.close(); void closing.then(() => { settled = true; }, () => { settled = true; });
  try { expect(reader.close()).toBe(closing); await tick(); expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.context.device))).toBeNull(); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ error: { name: 'AbortError' } }); expect(await outcome(closing)).toEqual({ value: undefined });
  const lease = await h.locks.tryHold(writerLockName(h.context.device)); expect(lease).not.toBeNull(); await lease?.release();
});

it('native source reader awaits actual asynchronous profile writer release before ciphertext output or shared close', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(), acquire = h.locks.tryHold.bind(h.locks); unblock.push(release.resolve); let gated = false;
  h.locks.tryHold = async name => { const lease = await acquire(name); if (!lease || name !== writerLockName(h.context.device) || gated) return lease; gated = true; return { async release() { entered.resolve(); await release.promise; await lease.release(); } }; };
  const factory = createDeviceSetupNativeSourceReaderFactory(h.ports, h.context), send = vi.fn(async () => {}), transfer = createDeviceSetupSourceTransfer({ open: factory, clock: h.clock, send }); cleanup.push(() => transfer.close().catch(() => {}));
  const result = outcome(transfer.send({ fact: h.bound.fact })); await Promise.race([entered.promise, result.then(() => { throw Error('native release did not enter'); })]);
  const closing = transfer.close(); let done = false; void closing.then(() => { done = true; }, () => { done = true; });
  try { await tick(); expect(done).toBe(false); expect(send).not.toHaveBeenCalled(); expect(await acquire(writerLockName(h.context.device))).toBeNull(); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: false } } }); expect(await outcome(closing)).toEqual({ value: undefined });
});

it.each([false, null, 0, undefined])('native source reader preserves first protected failure %s and separately holds a later actual native close failure', async cause => {
  const h = await fixture(), close = IDBDatabase.prototype.close; let entered = false;
  const clock = { nowSeconds() { entered = true; throw cause; } }, factory = createDeviceSetupNativeSourceReaderFactory({ ...h.ports, clock }, h.context), reader = await factory({ signal: new AbortController().signal });
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); if (entered) throw 'later-actual-close'; });
  expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toEqual({ error: cause }); expect(await outcome(reader.close())).toEqual({ error: 'later-actual-close' });
});

it('native source reader native close uncertainty blocks delivery even when a protected packet was read successfully', async () => {
  const h = await fixture(), close = IDBDatabase.prototype.close; let sourceOpened = false;
  const actualOpen = h.factory.open.bind(h.factory); vi.spyOn(h.factory, 'open').mockImplementation((...args) => { if (args[0] === dbName(h.context.device)) sourceOpened = true; return actualOpen(...args); });
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); if (sourceOpened) throw 0; });
  const reader = await h.reader(); expect('error' in await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toBe(true); expect(await outcome(reader.close())).toEqual({ error: 0 });
});

it('native source reader freshly holds changed native metadata after physical producer settlement', async () => {
  const h = await fixture(), transfer = createDeviceSetupSourceTransfer({ open: h.openReader, clock: h.clock, async send() { await h.sourceStore.commit({ meta: { [META.records]: 'm1:tampered' } }); } }); cleanup.push(() => transfer.close().catch(() => {}));
  expect(await outcome(transfer.send({ fact: h.bound.fact }))).toMatchObject({ error: { known: { dispatched: true, settled: true, fulfilled: true } } });
});

it('native source reader compares a new independently valid native packet after a real source save during output', async () => {
  const h = await fixture(); let saved: unknown, after: unknown;
  const transfer = createDeviceSetupSourceTransfer({ open: h.openReader, clock: h.clock, async send() {
    if (!(await h.keys.unlockGrace())) throw Error('fixture source unlock'); const device = await readDeviceKey(h.keys); if (!device) throw Error('fixture source device');
    let core: Awaited<ReturnType<typeof openFathom>> | null = null;
    try {
      core = await openFathom({ store: h.sourceStore, keyStore: h.keys, locks: h.locks, device, person: h.context.person, signer: null, clock: h.clock, rng: insecureSeededRng('native-concurrent-source') });
      // A fact the packet names (02 §3: device, batch and vault.config facts); an ordinary entry arrives by catch-up and leaves the packet as it was.
      const own = h.s.fx.vaults.mum;
      saved = await core.save({ vaultOwner: h.context.person, tierName: 'private', content: { type: 'vault.config', item: own.vaultId, op: 'create', set: { vault: own.vaultId, roots: { [rootFingerprint(own.root)]: { current: true, n: 1 } }, tiers: {} } } });
    } finally { await core?.close(); device.secretKey.fill(0); h.keys.lock(); }
    const reader = await h.reader(); after = await reader.readDeviceSetupSourcePacket(h.bound.fact); await reader.close();
  } }); cleanup.push(() => transfer.close().catch(() => {}));
  const result = await outcome(transfer.send({ fact: h.bound.fact })); expect(saved).toMatchObject({ ok: true }); expect(after).toMatchObject({ kind: 'packet', wires: expect.any(Array) });
  expect((after as { wires: string[] }).wires).toHaveLength(h.expected.wires.length + 1); expect(result).toMatchObject({ error: { cause: expect.any(TypeError), known: { dispatched: true, settled: true, fulfilled: true } } });
});

it('native source reader closed admission refuses before command getters or native opening', async () => {
  const h = await fixture(), reader = await h.reader(), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open'); await reader.close();
  expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact, { get signal() { return getter(); } }))).toMatchObject({ error: { reason: 'closed' } });
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});

it('native source reader reserves its actual read before another command can inspect cancellation getters', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); unblock.push(release.resolve);
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle); let gated = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => { const result = await decrypt(...args); if (!gated && (args[0] as AesGcmParams).additionalData !== undefined) { gated = true; entered.resolve(); await release.promise; } return result; });
  const reader = await h.reader(), first = outcome(reader.readDeviceSetupSourcePacket(h.bound.fact)), getter = vi.fn();
  await Promise.race([entered.promise, first.then(() => { throw Error('native read did not enter'); })]);
  const second = outcome(reader.readDeviceSetupSourcePacket(h.bound.fact, { get signal() { return getter(); } }));
  try { await tick(); } finally { release.resolve(); }
  const [original, competing] = await Promise.all([first, second]);
  expect(competing).toMatchObject({ error: { reason: 'busy' } }); expect(getter).not.toHaveBeenCalled();
  expect(original).toEqual({ value: { ...h.expected, index: [expect.stringMatching(/"kind":1059/)] } }); await reader.close();
});

it('native source reader observes a separately rejected actual key-I/O release when the protected callback first threw false', async () => {
  const h = await fixture(), lock = h.locks.withLock.bind(h.locks); let entered = false;
  h.locks.withLock = async (name, run) => { try { return await lock(name, run); } finally { if (entered && name === 'fathom-keystore-io-' + profile) throw 0; } };
  const factory = createDeviceSetupNativeSourceReaderFactory({ ...h.ports, clock: { nowSeconds() { entered = true; throw false; } } }, h.context), reader = await factory({ signal: new AbortController().signal });
  expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toEqual({ error: false }); expect(await outcome(reader.close())).toEqual({ error: 0 });
});

it('native source reader transfer close waits the actual producer after native proof retirement and denies cancelled success data', async () => {
  const h = await fixture(), entered = deferred(), release = deferred(); unblock.push(release.resolve);
  const transfer = createDeviceSetupSourceTransfer({ open: h.openReader, clock: h.clock, async send() { entered.resolve(); await release.promise; } }); cleanup.push(() => transfer.close().catch(() => {}));
  const result = outcome(transfer.send({ fact: h.bound.fact })); await Promise.race([entered.promise, result.then(() => { throw Error('actual producer did not enter'); })]);
  let done = false; const closing = transfer.close(); void closing.then(() => { done = true; }, () => { done = true; });
  try { expect(transfer.close()).toBe(closing); await tick(); expect(done).toBe(false); expect(transfer.state.known).toEqual({ dispatched: true, settled: false, fulfilled: false }); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { dispatched: true, settled: true, fulfilled: true } } }); expect(await outcome(closing)).toEqual({ value: undefined });
});

it('native source reader matches exact current registry identity before opening a source Core', async () => {
  const h = await fixture(), factory = createDeviceSetupNativeSourceReaderFactory(h.ports, { ...h.context, person: 'ef'.repeat(32) }), reader = await factory({ signal: new AbortController().signal }), random = vi.spyOn(cryptoRng, 'bytes');
  expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toMatchObject({ error: { reason: 'profile-changed' } }); expect(random).not.toHaveBeenCalled(); await reader.close();
});

it('native source reader repeats actual registry policy after its profile writer physically releases', async () => {
  const h = await fixture(), acquire = h.locks.tryHold.bind(h.locks);
  h.locks.tryHold = async name => { const lease = await acquire(name); return !lease || name !== writerLockName(h.context.device) ? lease : { async release() { await lease.release(); await h.registry.updateProfile(profile, { lock: 'pin' }); } }; };
  const reader = await h.reader(); expect(await outcome(reader.readDeviceSetupSourcePacket(h.bound.fact))).toMatchObject({ error: { reason: 'unsupported-profile' } }); await reader.close();
});

it('native source reader owns actual Core opening cleanup after logical cancellation before releasing native writers', async () => {
  const h = await fixture(), metaEntered = deferred(), metaRelease = deferred(), cleanupEntered = deferred(), cleanupRelease = deferred(), abort = new AbortController();
  unblock.push(metaRelease.resolve, cleanupRelease.resolve);
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle), defer = OpeningScope.prototype.defer; let gated = false, cleanupGated = false;
  vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (...args) => {
    const output = await decrypt(...args), aad = (args[0] as AesGcmParams).additionalData;
    if (!gated && aad !== undefined && new TextDecoder().decode(aad) === 'fathom-keystore-v1|' + profile + '|meta') { gated = true; metaEntered.resolve(); await metaRelease.promise; } return output;
  });
  vi.spyOn(OpeningScope.prototype, 'defer').mockImplementation(function (this: OpeningScope, run) {
    return defer.call(this, () => { const actual = run(); if (cleanupGated) return actual; cleanupGated = true; cleanupEntered.resolve(); return Promise.resolve(actual).then(() => cleanupRelease.promise); });
  });
  const reader = await h.reader(abort.signal), result = outcome(reader.readDeviceSetupSourcePacket(h.bound.fact));
  await Promise.race([metaEntered.promise, result.then(() => { throw Error('actual Core opening did not enter protected metadata'); })]); abort.abort(); metaRelease.resolve();
  const closing = outcome(reader.close()); let done = false; void closing.then(() => { done = true; });
  await Promise.race([cleanupEntered.promise, closing.then(() => { throw Error('actual Core opening cleanup did not enter'); })]);
  try { await tick(); expect(done).toBe(false); expect(await h.locks.tryHold(writerLockName(h.context.device))).toBeNull(); }
  finally { cleanupRelease.resolve(); }
  expect(await result).toMatchObject({ error: { name: 'AbortError' } }); expect(await closing).toEqual({ value: undefined });
});
