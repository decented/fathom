import { IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { verifySignedEvent } from '../core/events/event';
import { parseWire, wireJson } from '../core/events/wire';
import { rootKeyName, rootsIndexName, epochKeyName } from '../core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../core/keys/vault';
import { metaKeyName } from '../core/keys/meta-seal';
import { readFactTags } from '../core/events/fact-event';
import { openFact, sealFact } from '../core/events/seal';
import { insecureSeededRng } from '../core/ports';
import { toHex, utf8 } from '../core/bytes';
import { OpeningScope } from '../core/opening';
import { dbName, META } from '../core/store/store';
import { withExistingDeviceSetupJournalStore, withExistingDeviceSetupStore } from '../platform/idb/device-setup-existing-store';
import { prepareDeviceSetupTargetInstallation } from './device-setup-target-inspect';
import { installDeviceSetupTargetRoots, type DeviceSetupTargetInstallPorts } from './device-setup-target-install';
import { writerLockName } from './key-names';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
function afterEffect(choose: (name: string) => boolean, failure: unknown) {
  const dispatch = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) {
    const request = dispatch.apply(this, args), key = args[1];
    if (this.name === 'values' && typeof key === 'string' && choose(key.slice(key.indexOf('/') + 1))) {
      // The native transaction still commits. Only its later actual result observation rejects.
      request.addEventListener('success', () => Object.defineProperty(request, 'result', { configurable: true, get() { throw failure; } }));
    }
    return request;
  });
}
async function harness(prepare = true) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture confirmation');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture stage');
  const incoming = (await h.sourceStore.events()).filter(row => row.kind === 4460 || row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  await target.store.commit({ events: { put: incoming.map(row => ({ ...row, authored: false, imported: true })) } }); target.keys.lock();
  const scope = new OpeningScope(); cleanup.push(() => scope.cancel()); const signer = fakeSigner({ key: h.s.fx.people.mum.key, clock: h.clock });
  if (prepare) await prepareDeviceSetupTargetInstallation({ db: h.db, locks: h.locks, rng: h.ports.rng, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupJournalStore({ factory: h.factory, device, work, check }) }, target.row.id, target.row.deviceSetup!, h.s.fx.recordEvents.map(wireJson), { scope, check() {} });
  const ports: DeviceSetupTargetInstallPorts = { db: h.db, locks: h.locks, signer, keyStoreFor: h.keyStoreFor,
    withStore: (device, work, check) => withExistingDeviceSetupStore({ factory: h.factory, device, work, check }) };
  const run = () => installDeviceSetupTargetRoots(ports, target.row.id, target.row.deviceSetup!, { scope, check() {} });
  const roots = [h.s.fx.vaults.mum, h.s.fx.vaults.sam, h.s.fx.vaults.ada].map(vault => ({ vault: vault.vaultId, fp: rootFingerprint(vault.root), bytes: Uint8Array.from(vault.root.match(/../g)!, byte => parseInt(byte, 16)) }));
  cleanup.push(() => { for (const root of roots) root.bytes.fill(0); });
  return { ...h, target, bound, scope, ports, roots, run };
}
it('installs only the independently proved frontier and leaves every ordinary floor, blocked row and profile gate held', async () => {
  const h = await harness(), rows = await h.target.store.readAll(), keys = h.keyStoreFor(h.target.row.id), trace: string[] = [];
  afterEffect(name => { trace.push(name); return false; }, null);
  const result = await h.run(); expect(result).toMatchObject({ kind: 'roots-present', frontierDigest: h.bound.frontier, recoveredRejectedWrite: false, attemptedWrites: 6, acknowledgedWrites: 6 });
  expect(result.ordinary.configsDigest).toMatch(/^[0-9a-f]{64}$/); expect(result.ordinary.highWater).not.toBe('0'); expect(Object.keys(result.ordinary).sort()).toEqual(['configsDigest', 'highWater']);
  expect(trace.slice(0, 3).every(name => name.startsWith('roots:'))).toBe(true); expect(trace.slice(3).every(name => name.startsWith('root:'))).toBe(true);
  await keys.withExistingDeviceSetupReadKey(async scope => { for (const root of h.roots) { expect(toHex((await scope.get(rootKeyName(root.vault, root.fp)))!)).toBe(toHex(root.bytes)); expect(JSON.parse(new TextDecoder().decode((await scope.get(rootsIndexName(root.vault)))!))).toContain(root.fp); } }, () => {});
  expect(await h.target.store.readAll()).toEqual(rows); for (const name of Object.values(META)) if (name !== META.schema) expect(await h.target.store.meta(name)).toBeNull();
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); expect(h.target.keys.isLocked()).toBe(true);
});
it('refuses pending state before entering a writable scope', async () => {
  const h = await harness(false), keys = h.keyStoreFor(h.target.row.id), write = vi.fn(keys.withExistingDeviceSetupRootPrefix);
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRootPrefix: write }); await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 0 }); expect(write).not.toHaveBeenCalled();
});
it('reopens a fully installed compatible prefix without another protected put', async () => {
  const h = await harness(); await h.run(); const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  expect(await h.run()).toMatchObject({ kind: 'roots-present', attemptedWrites: 0, acknowledgedWrites: 0 }); expect(put).not.toHaveBeenCalled();
});
it('retains an actual index after-effect after falsy rejection and classifies it through a fresh read-only scope', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), trace: string[] = []; let writeRetired = false, scopes = 0;
  const mutation = afterEffect(name => { trace.push(name); return true; }, 0);
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupRootPrefix(args) {
    try { return await keys.withExistingDeviceSetupRootPrefix(args); } finally { writeRetired = true; }
  }, withExistingDeviceSetupReadKey(work, check) { if (++scopes === 2) expect(writeRetired).toBe(true); return keys.withExistingDeviceSetupReadKey(work, check); } });
  const error = await h.run().then(() => { throw Error('expected held'); }, error => error);
  expect(error).toMatchObject({ cause: 0, attemptedWrites: 1, acknowledgedWrites: 0 }); expect(scopes).toBe(2); expect(trace).toHaveLength(1);
  expect(error.presence.filter((root: { indexed: boolean }) => root.indexed)).toHaveLength(1); expect(error.presence.every((root: { present: boolean }) => !root.present)).toBe(true);
  // A separate explicit invocation re-proves the retained prefix and completes only missing data.
  mutation.mockRestore(); h.ports.keyStoreFor = h.keyStoreFor; expect(await h.run()).toMatchObject({ kind: 'roots-present', attemptedWrites: 5, acknowledgedWrites: 5 });
});
it('accepts complete durable readback after the last root put rejects after persistence without repeating that write', async () => {
  const h = await harness(); let roots = 0, puts = 0;
  afterEffect(name => { puts++; return name.startsWith('root:') && ++roots === 3; }, Error('last put after-effect'));
  expect(await h.run()).toMatchObject({ kind: 'roots-present', recoveredRejectedWrite: true, attemptedWrites: 6, acknowledgedWrites: 5 }); expect(puts).toBe(6);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('keeps both writers through a delayed actual put and its fresh diagnostic after cancellation', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), entered = deferred(), finish = deferred(), diagnostic = deferred(), finishDiagnostic = deferred(); let scopes = 0, settled = false;
  let armed = true; const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) {
    if (this.name === 'values' && armed) { armed = false; const tx = this.transaction; let callback = tx.oncomplete as ((event: Event) => void) | null;
      Object.defineProperty(tx, 'oncomplete', { configurable: true, get: () => null, set(value) { callback = value; } });
      tx.addEventListener('complete', event => { entered.resolve(); void finish.promise.then(() => callback?.call(tx, event)); });
    } return put.apply(this, args);
  });
  h.ports.keyStoreFor = () => ({ ...keys,
    async withExistingDeviceSetupReadKey(work, check) { const invocation = ++scopes; await keys.withExistingDeviceSetupReadKey(work, check); if (invocation === 2) { diagnostic.resolve(); await finishDiagnostic.promise; } } });
  const running = h.run(); void running.then(() => { settled = true; }, () => { settled = true; }); await Promise.race([entered.promise, running]); h.scope.cancel();
  try {
    expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull(); expect(await h.locks.tryHold('fathom-write-' + dbName(h.target.device.pubkey))).toBeNull();
    finish.resolve(); await Promise.race([diagnostic.promise, running]); expect(settled).toBe(false); expect(await h.locks.tryHold(writerLockName(h.target.device.pubkey))).toBeNull();
  } finally { finish.resolve(); finishDiagnostic.resolve(); }
  const error = await running.then(() => { throw Error('expected held'); }, error => error); expect(error).toMatchObject({ cause: { name: 'AbortError' }, attemptedWrites: 1, acknowledgedWrites: 0 });
  expect(error.presence.some((root: { indexed: boolean }) => root.indexed)).toBe(true); expect(error.presence.every((root: { present: boolean }) => !root.present)).toBe(true);
});
it('refuses an actual conflicting final root before any protected write', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), last = h.roots.at(-1)!;
  await keys.withExistingDeviceSetupKey(scope => scope.put(rootKeyName(last.vault, last.fp), new Uint8Array(32).fill(42)), () => {}); const write = vi.fn(keys.withExistingDeviceSetupRootPrefix);
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRootPrefix: write }); await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 0, cause: { reason: 'key-conflict' } }); expect(write).not.toHaveBeenCalled();
});
it('preserves unknown indexed history without entering a writable scope', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), name = rootsIndexName(h.roots[0]!.vault), bytes = utf8(JSON.stringify(['42'.repeat(32)]));
  await keys.withExistingDeviceSetupKey(scope => scope.put(name, bytes), () => {}); const write = vi.fn(keys.withExistingDeviceSetupRootPrefix); h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRootPrefix: write });
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 0, cause: { reason: 'history-not-ready' } }); expect(write).not.toHaveBeenCalled();
  await keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(name)).toEqual(bytes); }, () => {});
});
it('refuses a changed ordinary floor after the actual write scope retires without rolling back installed roots', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id);
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupRootPrefix(args) { const result = await keys.withExistingDeviceSetupRootPrefix(args); await h.target.store.commit({ meta: { [META.familyId]: 'changed floor' } }); return result; } });
  const error = await h.run().then(() => { throw Error('expected held'); }, error => error); expect(error).toMatchObject({ attemptedWrites: 6, acknowledgedWrites: 6 }); expect(error.presence.every((root: { indexed: boolean; present: boolean }) => root.indexed && root.present)).toBe(true);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); expect(await h.target.store.meta(META.familyId)).toBe('changed floor');
});
async function negativeCut(h: Awaited<ReturnType<typeof harness>>) {
  const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor); if (!opened.ok) throw Error('fixture removal');
  const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(1, dad.root), bytes = tierKey(dad.root, epoch, tier), name = epochKeyName(tier, epoch);
  const event = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: bytes, content: opened.fact.content,
    counter: readFactTags(original)!.counter, createdAt: h.clock.nowSeconds(), rng: insecureSeededRng('root-write-negative-cut') });
  const tags = readFactTags(event)!; await h.target.store.commit({ events: { put: [{ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: tags.tierId, c: tags.counter, authored: false, imported: true, storedAt: h.clock.nowSeconds() }] } });
  cleanup.push(() => { bytes.fill(0); }); return { name, bytes };
}
for (const mutation of ['negative-cut', 'root-conflict'] as const) it(`refuses an actual closing admission callback attempting ${mutation} before any prefix put`, async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), value = mutation === 'negative-cut' ? await negativeCut(h) : {
    name: rootKeyName(h.roots[0]!.vault, h.roots[0]!.fp), bytes: new Uint8Array(32).fill(42),
  }; let metaReads = 0, attempted = false; const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupRootPrefix(args) {
    return keys.withExistingDeviceSetupRootPrefix({ ...args, inspect: scope => args.inspect({ ...scope, async get(name) {
      const raw = await scope.get(name); if (name === metaKeyName && ++metaReads === 2) { attempted = true; await scope.put(value.name, value.bytes); } return raw;
    } }) });
  } });
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 0, acknowledgedWrites: 0, cause: { name: 'DeviceSetupExistingKeyHeld' } });
  expect(attempted).toBe(true); expect(metaReads).toBe(2); expect(put).not.toHaveBeenCalled();
  await keys.withExistingDeviceSetupReadKey(async scope => { expect(await scope.get(value.name)).toBeNull(); }, () => {});
});
for (const phase of ['before-prefix', 'after-prefix'] as const) it(`re-proves a genuine newly readable identity cut ${phase}`, async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), { name, bytes } = await negativeCut(h); let scopes = 0, changed = false;
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupReadKey(work, check) {
    await keys.withExistingDeviceSetupReadKey(work, check);
    if (phase === 'before-prefix' && ++scopes === 1) { await keys.withExistingDeviceSetupKey(scope => scope.put(name, bytes), () => {}); changed = true; }
  }, async withExistingDeviceSetupRootPrefix(args) {
    const result = await keys.withExistingDeviceSetupRootPrefix(args);
    if (phase === 'after-prefix') { await keys.withExistingDeviceSetupKey(scope => scope.put(name, bytes), () => {}); changed = true; } return result;
  } });
  const error = await h.run().then(() => { throw Error('expected held'); }, error => error); expect(changed).toBe(true);
  expect(error).toMatchObject({ attemptedWrites: phase === 'before-prefix' ? 0 : 6, cause: { reason: 'sender-not-bound' } });
  if (phase === 'after-prefix') expect(error.presence.every((root: { indexed: boolean; present: boolean }) => root.indexed && root.present)).toBe(true);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
it('withholds the public result on queued profile-release cancellation with durable progress intact', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let queued = false;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold;
    return { release() { queued = true; queueMicrotask(() => h.scope.cancel()); hold.release(); } }; });
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 6, acknowledgedWrites: 6, cause: { name: 'AbortError' } }); expect(queued).toBe(true);
});
it('preserves a falsy write rejection through a throwing profile release and keeps its actual partial-state observation', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); afterEffect(() => true, 0);
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const hold = await acquire(name); if (!hold || name !== writerLockName(h.target.device.pubkey)) return hold;
    return { release() { hold.release(); throw Error('later release failure'); } }; });
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 1, acknowledgedWrites: 0, cause: 0, presence: expect.any(Array) });
});
it('withholds presence and a favorable result when the actual fresh read-only port rejects after its callback', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id); let scopes = 0;
  h.ports.keyStoreFor = () => ({ ...keys, async withExistingDeviceSetupReadKey(work, check) {
    await keys.withExistingDeviceSetupReadKey(work, check); if (++scopes === 2) throw 0;
  } });
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 6, acknowledgedWrites: 6, cause: 0, presence: null });
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup);
});
it('keeps the first actual falsy write failure when fresh native readback itself becomes uncertain', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), get = IDBObjectStore.prototype.get; let scopes = 0, readingBack = false;
  afterEffect(() => true, 0);
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupReadKey(work, check) {
    if (++scopes === 2) readingBack = true; return keys.withExistingDeviceSetupReadKey(work, check);
  } });
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, ...args) {
    if (readingBack && this.name === 'values' && typeof args[0] === 'string' && args[0].includes('/roots:')) throw Error('actual readback failed');
    return get.apply(this, args);
  });
  await expect(h.run()).rejects.toMatchObject({ attemptedWrites: 1, acknowledgedWrites: 0, cause: 0, presence: null });
});
it('withholds a favorable installed result when the actual ordinary-key trial hits a falsy protected provider failure', async () => {
  const h = await harness(), keys = h.keyStoreFor(h.target.row.id), own = h.s.fx.vaults.mum, name = rootKeyName(own.vaultId, rootFingerprint(own.root)); let scopes = 0, reads = 0, failed = false, finalScope = false;
  h.ports.keyStoreFor = () => ({ ...keys, withExistingDeviceSetupReadKey(work, check) { if (++scopes === 2) finalScope = true; return keys.withExistingDeviceSetupReadKey(work, check); } });
  const get = IDBObjectStore.prototype.get;
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function(this: IDBObjectStore, ...args) {
    if (finalScope && this.name === 'values' && args[0] === h.target.row.id + '/' + name && ++reads === 4) { failed = true; throw 0; }
    return get.apply(this, args);
  });
  await expect(h.run()).rejects.toMatchObject({ cause: 0, attemptedWrites: 6, acknowledgedWrites: 6, presence: null }); expect(failed).toBe(true); expect(reads).toBe(4);
  expect((await h.db.profile(h.target.row.id))!.deviceSetup).toBe(h.target.row.deviceSetup); expect(await h.target.store.meta(META.familyId)).toBeNull();
});
