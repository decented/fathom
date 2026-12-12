import { IDBDatabase, IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { readDeviceKey, writerLockName } from './key-names';
import { initializeDeviceSetupTarget } from './device-setup-target';
import { collectDeviceSetupTargetInput, type DeviceSetupTargetCollectionPorts } from './device-setup-target-collection';
import { createDeviceSetupTargetInput } from './device-setup-target-input';
import * as nativeIngress from '../platform/idb/device-setup-ingress-store';
import { OpeningScope } from '../core/opening';
import { dbName } from '../core/store/store';
import { profileKeyStore, type DeviceSetupExistingKeyStore, type ProfileKeyStore } from '../platform/browser/keystore';
import { idbGraceSlots } from '../platform/browser/keystore-storage';
import { openIdbStore } from '../platform/idb/idb-store';
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const slots = new Map<string, string>(), grace = idbGraceSlots(h.factory);
  const strings = { get length() { return slots.size; }, key(index: number) { return [...slots.keys()][index] ?? null; },
    getItem(name: string) { return slots.get(name) ?? null; }, setItem(name: string, value: string) { slots.set(name, value); }, removeItem(name: string) { slots.delete(name); } };
  const stores = new Map<string, ProfileKeyStore & DeviceSetupExistingKeyStore>();
  const keyStoreFor = (profileId: string) => {
    let value = stores.get(profileId);
    if (!value) { value = profileKeyStore({ idb: h.factory, locks: h.locks, profileId, strings, grace, rp: { rpId: 'fathom.test', rpName: 'Fathom' } }); stores.set(profileId, value); }
    return value;
  };
  cleanup.push(() => { for (const key of stores.values()) key.lock(); });
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue');
  const result = await initializeDeviceSetupTarget({ ...h.ports, keyStoreFor }, issued.qr, { scope: h.targetScope, check() {}, onUri() {} });
  if (result.kind !== 'pending') throw Error('fixture target'); const row = (await h.db.profile(result.profile))!, key = keyStoreFor(row.id);
  await key.unlockGrace(); const device = (await readDeviceKey(key))!; cleanup.push(() => { device.secretKey.fill(0); }); key.lock();
  const store = await openIdbStore({ factory: h.factory, devicePubkey: device.pubkey }); cleanup.push(() => store.close());
  const hello = (await store.events()).find(event => event.kind === 1059)!;
  const accepted = await h.source.acceptDeviceSetupSourceHello(hello.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
  const bound = await h.source.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture binding');
  const staged = await h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 }); if (staged.kind !== 'staged' || staged.pending) throw Error('fixture staging');
  const packet = await h.source.readDeviceSetupSourcePacket(bound.fact);
  if (packet.kind !== 'packet') throw Error('fixture packet');
  const wires = packet.wires, scope = new OpeningScope(); cleanup.push(() => scope.cancel());
  const ports = { db: h.db, factory: h.factory, strings, locks: h.locks, clock: h.clock }, control = { scope, check() {} };
  const run = (collect: DeviceSetupTargetCollectionPorts['collect'] = async ({ accept }) => { for (const wire of wires) accept(wire); }) =>
    collectDeviceSetupTargetInput({ ...ports, collect }, row.id, row.deviceSetup!, control);
  return { ...h, row, device, key, store, wires, scope, ports, control, run, bound }; 
}

function owner(h: Awaited<ReturnType<typeof harness>>, collect: DeviceSetupTargetCollectionPorts['collect'] = async ({ accept }) => { for (const wire of h.wires) accept(wire); }) {
  const ports = { ...h.ports, collect }, reference = { profile: h.row.id, reservation: h.row.deviceSetup! };
  const value = createDeviceSetupTargetInput(ports, reference); cleanup.push(() => value.close().catch(() => {})); return { value, ports, reference };
}
it('finite target input construction is inert and copies the native collector and exact marked reference before later retarget', async () => {
  const h = await harness(), reads = vi.spyOn(h.db, 'profile'), opened = vi.spyOn(h.factory, 'open'), observations: unknown[] = [];
  const o = owner(h, async function (this: void, args) {
    const available: boolean[] = [];
    for (const name of [writerLockName(h.row.device), 'fathom-write-' + dbName(h.row.device), 'fathom-keystore-' + h.row.id, 'fathom-keystore-io-' + h.row.id]) { const lease = await h.locks.tryHold(name); available.push(lease !== null); await lease?.release(); }
    observations.push({ receiver: this, fields: Reflect.ownKeys(args), frozen: Object.isFrozen(args), available }); for (const wire of h.wires) args.accept(wire);
  });
  expect(reads).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled(); expect(observations).toEqual([]);
  o.reference.profile = '00'.repeat(16); o.reference.reservation = '11'.repeat(16); o.ports.factory = new IDBFactory(); o.ports.collect = async () => { throw Error('retargeted collector'); };
  expect(await outcome(o.value.receive())).toEqual({ value: { kind: 'stored', received: h.wires.length, added: h.wires.length } });
  expect(observations).toEqual([{ receiver: undefined, fields: ['signal', 'profile', 'reservation', 'accept'], frozen: true, available: [true, true, true, true] }]); expect(o.value.state.known).toEqual({ added: h.wires.length, nativeStarted: true }); expect(await h.store.events()).toHaveLength(h.wires.length + 1);
});
it('finite target input rejects constructor accessors and extra backend authority before getters or native opening', async () => {
  const h = await harness(), o = owner(h), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open');
  expect(() => createDeviceSetupTargetInput({ ...o.ports, get collect() { return getter(); } }, o.reference)).toThrowError();
  expect(() => createDeviceSetupTargetInput({ ...o.ports, get endpoint() { return getter(); } } as never, o.reference)).toThrowError();
  expect(() => createDeviceSetupTargetInput(o.ports, { ...o.reference, get profile() { return getter(); } })).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('finite target input commands reject profile reservation wire backend and decoder overrides before their getters or provider lookup', async () => {
  const h = await harness(), collect = vi.fn(async () => {}), o = owner(h, collect), getter = vi.fn(), reads = vi.spyOn(h.db, 'profile');
  for (const name of ['profile', 'reservation', 'wires', 'backend', 'decoder']) expect(await outcome(o.value.receive(Object.defineProperty({}, name, { enumerable: true, get: getter })))).toHaveProperty('error');
  expect(getter).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled(); expect(reads).not.toHaveBeenCalled(); expect(o.value.state.known).toEqual({ added: null, nativeStarted: false });
});
it('finite target input closed admission refuses before command cancellation getters or provider lookup', async () => {
  const h = await harness(), collect = vi.fn(async () => {}), o = owner(h, collect), getter = vi.fn(); await o.value.close();
  expect(await outcome(o.value.receive({ get signal() { return getter(); } }))).toEqual({ value: { kind: 'refused', reason: 'closed' } }); expect(getter).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled();
});
it('finite target input preaborted genuine signal refuses before input and owns no native failure', async () => {
  const h = await harness(), collect = vi.fn(async () => {}), o = owner(h, collect), abort = new AbortController(); abort.abort(); Object.defineProperty(abort.signal, 'aborted', { value: false });
  expect(await outcome(o.value.receive({ signal: abort.signal }))).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { added: null, nativeStarted: false } } }); expect(collect).not.toHaveBeenCalled(); expect(await outcome(o.value.close())).toEqual({ value: undefined });
});
it('finite target input ignores synthetic abort events while a genuine input collector is still active', async () => {
  const h = await harness(), entered = deferred(), release = deferred(), abort = new AbortController(); unblock.push(release.resolve);
  const o = owner(h, async ({ accept }) => { entered.resolve(); await release.promise; for (const wire of h.wires) accept(wire); }); const result = outcome(o.value.receive({ signal: abort.signal })); await entered.promise; abort.signal.dispatchEvent(new Event('abort')); release.resolve();
  expect(await result).toEqual({ value: { kind: 'stored', received: h.wires.length, added: h.wires.length } });
});
it('finite target input cached close owns the actual cancelled producer terminal before a new facade can start', async () => {
  const h = await harness(), entered = deferred(), release = deferred(); unblock.push(release.resolve); let late: unknown, reentrant: Promise<void> | null = null;
  const one = owner(h, async ({ accept, signal }) => { signal.addEventListener('abort', () => { reentrant = one.value.close(); }); accept(h.wires[0]!); entered.resolve(); await release.promise; try { accept(h.wires[1]!); } catch (error) { late = error; } });
  const two = owner(h), result = outcome(one.value.receive()); await entered.promise;
  const closing = one.value.close(); let done = false; void closing.then(() => { done = true; }, () => { done = true; }); const getter = vi.fn();
  try { expect(reentrant).toBe(closing); expect(one.value.close()).toBe(closing); await tick(); expect(done).toBe(false); expect(await outcome(two.value.receive({ get signal() { return getter(); } }))).toEqual({ value: { kind: 'refused', reason: 'busy' } }); expect(getter).not.toHaveBeenCalled(); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { added: null, nativeStarted: false } } }); expect(late).toMatchObject({ name: 'AbortError' }); expect(await outcome(closing)).toEqual({ value: undefined });
  expect(await two.value.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: h.wires.length });
});
it('finite target input busy admission precedes command getters while its actual producer is pending', async () => {
  const h = await harness(), entered = deferred(), release = deferred(); unblock.push(release.resolve);
  const o = owner(h, async ({ accept }) => { entered.resolve(); await release.promise; for (const wire of h.wires) accept(wire); }), getter = vi.fn(), result = outcome(o.value.receive()); await entered.promise;
  try { expect(await outcome(o.value.receive({ get signal() { return getter(); } }))).toEqual({ value: { kind: 'refused', reason: 'busy' } }); expect(getter).not.toHaveBeenCalled(); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ value: { kind: 'stored' } });
});
it('finite target input preserves actual duplicate authentication with known zero additions', async () => {
  const h = await harness(), o = owner(h); expect(await o.value.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: h.wires.length }); const before = await h.store.readAll();
  expect(await o.value.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: 0 }); expect(o.value.state.known).toEqual({ added: 0, nativeStarted: true }); expect(await h.store.readAll()).toEqual(before);
});
it('finite target input empty producer reports waiting without native zero-addition or readiness credit', async () => {
  const h = await harness(), o = owner(h, async () => {}), read = vi.spyOn(h.db, 'profile'), before = await h.store.readAll();
  expect(await o.value.receive()).toEqual({ kind: 'waiting', received: 0 }); expect(o.value.state.known).toEqual({ added: null, nativeStarted: false }); expect(read).not.toHaveBeenCalled(); expect(await h.store.readAll()).toEqual(before); expect(await outcome(o.value.close())).toEqual({ value: undefined });
});
it.each([false, null, 0, undefined])('finite target input preserves actual producer first falsy failure %s and closes after actual input retirement', async cause => {
  const h = await harness(), o = owner(h, async ({ accept }) => { accept(h.wires[0]!); throw cause; }), before = await h.store.readAll();
  expect(await outcome(o.value.receive())).toEqual({ error: expect.objectContaining({ cause, known: { added: null, nativeStarted: false } }) }); expect(await h.store.readAll()).toEqual(before); expect(await outcome(o.value.close())).toEqual({ value: undefined });
});
it('finite target input retains the same poisoned callback cause even if the real provider catches it', async () => {
  const h = await harness(); let first: unknown, signalled = false;
  const o = owner(h, async ({ accept, signal }) => { try { accept(''); } catch (error) { first = error; } signalled = signal.aborted; throw 0; });
  expect(await outcome(o.value.receive())).toMatchObject({ error: { cause: first, known: { added: null, nativeStarted: false } } }); expect(first).toBeDefined(); expect(signalled).toBe(true); expect(await h.store.events()).toHaveLength(1); expect(await outcome(o.value.close())).toEqual({ value: undefined });
});
it('finite target input retains an actual native close failure as a close hold without certifying cleanup', async () => {
  const h = await harness(), o = owner(h), close = IDBDatabase.prototype.close;
  vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); throw 0; });
  expect(await outcome(o.value.receive())).toMatchObject({ error: { cause: 0, known: { added: null, nativeStarted: true } } });
  expect(await outcome(o.value.close())).toMatchObject({ error: { cause: 0, nativeStarted: true } });
});
it.each([false, null, 0, undefined])('finite target input preserves first native failure %s through a distinct actual writer release failure', async cause => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let released = false;
  h.locks.tryHold = async name => { const actual = await acquire(name); return !actual || name !== writerLockName(h.row.device) ? actual : { async release() { await actual.release(); released = true; throw 'later-native-release'; } }; };
  const ports = { ...h.ports, clock: { nowSeconds() { throw cause; } }, collect: async ({ accept }: Parameters<DeviceSetupTargetCollectionPorts['collect']>[0]) => { for (const wire of h.wires) accept(wire); } };
  const value = createDeviceSetupTargetInput(ports, { profile: h.row.id, reservation: h.row.deviceSetup! }); cleanup.push(() => value.close().catch(() => {}));
  expect(await outcome(value.receive())).toMatchObject({ error: { cause, known: { added: null, nativeStarted: true } } }); expect(released).toBe(true);
  expect(await outcome(value.close())).toMatchObject({ error: { cause, nativeStarted: true } });
});
it('finite target input never certifies close when a failed actual native release leaves the selected writer physically held', async () => {
  const h = await harness(), acquire = h.locks.tryHold.bind(h.locks); let original: Awaited<ReturnType<typeof acquire>> = null;
  h.locks.tryHold = async name => { const actual = await acquire(name); if (!actual || name !== writerLockName(h.row.device)) return actual; original = actual; return { release() { throw 'unretired-native-writer'; } }; };
  const releaseOriginal = async (): Promise<void> => { await original?.release(); };
  const value = createDeviceSetupTargetInput({ ...h.ports, clock: { nowSeconds() { throw false; } }, collect: async ({ accept }) => { for (const wire of h.wires) accept(wire); } }, { profile: h.row.id, reservation: h.row.deviceSetup! }); cleanup.push(() => value.close().catch(() => {}));
  try {
    expect(await outcome(value.receive())).toMatchObject({ error: { cause: false, known: { added: null, nativeStarted: true } } });
    expect(await acquire(writerLockName(h.row.device))).toBeNull();
    const getter = vi.fn(); expect(await outcome(value.receive({ get signal() { return getter(); } }))).toEqual({ value: { kind: 'refused', reason: 'held' } }); expect(getter).not.toHaveBeenCalled();
    expect(await outcome(value.close())).toMatchObject({ error: { cause: false, nativeStarted: true } });
  } finally { await releaseOriginal(); }
});
it('finite target input repeats real marked registry admission after input and never persists a favorable prefix', async () => {
  const h = await harness(), before = await h.store.readAll(), o = owner(h, async ({ accept }) => { for (const wire of h.wires) accept(wire); await h.db.removeProfile(h.row.id); });
  expect(await outcome(o.value.receive())).toMatchObject({ error: { known: { added: null, nativeStarted: true } } }); expect(await h.store.readAll()).toEqual(before); expect('error' in await outcome(o.value.close())).toBe(true);
});
it('finite target input keeps actual late committed additions known while denying cancelled successful data', async () => {
  const h = await harness(), o = owner(h), abort = new AbortController(), commit = nativeIngress.commitDeviceSetupIngress;
  vi.spyOn(nativeIngress, 'commitDeviceSetupIngress').mockImplementation(async args => { await commit(args); abort.abort(); });
  expect(await outcome(o.value.receive({ signal: abort.signal }))).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { added: h.wires.length, nativeStarted: true } } });
  expect(await h.store.events()).toHaveLength(h.wires.length + 1); expect(o.value.state.known).toEqual({ added: h.wires.length, nativeStarted: true });
  expect(await outcome(o.value.close())).toMatchObject({ error: { knownAdded: h.wires.length, nativeStarted: true } });
});
it('finite target input rejects fabricated signal receivers before native or producer work without invoking their shadow methods', async () => {
  const h = await harness(), collect = vi.fn(async () => {}), o = owner(h, collect), getter = vi.fn(), add = vi.fn();
  for (const signal of [{ get aborted() { return getter(); }, addEventListener: add }, Object.create(AbortSignal.prototype)]) expect(await outcome(o.value.receive({ signal: signal as AbortSignal }))).toMatchObject({ error: { cause: expect.any(TypeError), known: { added: null, nativeStarted: false } } });
  expect(getter).not.toHaveBeenCalled(); expect(add).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled(); expect(await outcome(o.value.close())).toEqual({ value: undefined });
});
it('finite target input accepts genuine durable source delivery after the original unconfirmed code expiry without another hello', async () => {
  const h = await harness(), value = createDeviceSetupTargetInput({ ...h.ports, clock: { nowSeconds: () => h.clock.nowSeconds() + 700 }, collect: async ({ accept }) => { for (const wire of h.wires) accept(wire); } }, { profile: h.row.id, reservation: h.row.deviceSetup! }); cleanup.push(() => value.close().catch(() => {}));
  expect(await outcome(value.receive())).toEqual({ value: { kind: 'stored', received: h.wires.length, added: h.wires.length } }); expect(await h.store.events()).toHaveLength(h.wires.length + 1);
});
it('finite target input final Promise handoff fences genuine cancellation after native success and actual listener cleanup', async () => {
  const h = await harness(), abort = new AbortController(), remove = EventTarget.prototype.removeEventListener; let observed = false;
  vi.resetModules();
  vi.spyOn(EventTarget.prototype, 'removeEventListener').mockImplementation(function (this: EventTarget, ...args) {
    const result = remove.call(this, ...args);
    if (!observed && this === abort.signal && args[0] === 'abort') { observed = true; queueMicrotask(() => queueMicrotask(() => abort.abort())); }
    return result;
  });
  const { createDeviceSetupTargetInput: create } = await import('./device-setup-target-input');
  const value = create({ ...h.ports, collect: async ({ accept }) => { for (const wire of h.wires) accept(wire); } }, { profile: h.row.id, reservation: h.row.deviceSetup! }); cleanup.push(() => value.close().catch(() => {}));
  const result = await outcome(value.receive({ signal: abort.signal })); expect(observed).toBe(true); expect(abort.signal.aborted).toBe(true);
  expect(result).toMatchObject({ error: { cause: { name: 'AbortError' }, known: { added: h.wires.length, nativeStarted: true } } }); expect(await h.store.events()).toHaveLength(h.wires.length + 1);
  expect(await outcome(value.close())).toEqual({ value: undefined });
});
it('finite target input preserves first falsy producer cause separately from a later actual caller-listener cleanup failure', async () => {
  const h = await harness(), abort = new AbortController(), remove = EventTarget.prototype.removeEventListener; let detached = false;
  vi.resetModules();
  vi.spyOn(EventTarget.prototype, 'removeEventListener').mockImplementation(function (this: EventTarget, ...args) {
    const result = remove.call(this, ...args); if (this === abort.signal && args[0] === 'abort') { detached = true; throw 0; } return result;
  });
  const { createDeviceSetupTargetInput: create } = await import('./device-setup-target-input');
  const value = create({ ...h.ports, collect: async () => { throw false; } }, { profile: h.row.id, reservation: h.row.deviceSetup! }); cleanup.push(() => value.close().catch(() => {}));
  expect(await outcome(value.receive({ signal: abort.signal }))).toMatchObject({ error: { cause: false, known: { added: null, nativeStarted: false } } }); expect(detached).toBe(true);
  expect(await outcome(value.close())).toEqual({ error: 0 });
});
