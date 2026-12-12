import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '../../core/store/store';
import { OpeningScope } from '../../core/opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../core/ports';
import { newDeviceKey } from '../../core/events/fact-event';
import { getPublicKey } from 'nostr-tools/pure';
import { openFathom } from '../../core/session';
import { memoryStore } from '../../core/store/memory';
import { dbName } from '../../core/store/store';
import { webLocks } from '../../platform/browser/locks';
import { openIdbStore } from '../../platform/idb/idb-store';
import { createPhysicalRetirement } from './physical-retirement';
import { observeRetiringLocks, observeRetiringStore } from './retirement-ports';

const cleanup: (() => void | Promise<void>)[] = [];
beforeEach(() => vi.stubGlobal('IDBKeyRange', IDBKeyRange));
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));
function manager(enter?: Promise<void>, retire?: Promise<void>) {
  let held = false;
  const native = { async request(name: string, a: unknown, b?: unknown): Promise<unknown> {
    const callback = (typeof a === 'function' ? a : b) as (lock: Lock) => Promise<unknown>;
    if (enter) await enter; held = true;
    try { return await callback({ name, mode: 'exclusive' } as Lock); }
    finally { try { if (retire) await retire; } finally { held = false; } }
  } } as unknown as LockManager;
  return { native, get held() { return held; } };
}

it('actual late native writer acquisition stays owned through physical release after ordinary cancellation', async () => {
  const entered = deferred<void>(), freed = deferred<void>(), native = manager(entered.promise, freed.promise), physical = createPhysicalRetirement();
  cleanup.push(() => { entered.resolve(); freed.resolve(); }); const locks = observeRetiringLocks(webLocks(native.native), physical), scope = new OpeningScope();
  const opening = outcome(scope.acquire(() => locks.tryHold('ordinary-profile'), held => held?.release())); scope.cancel();
  expect(await opening).toMatchObject({ error: { name: 'AbortError' } }); let done = false; const retired = physical.drain().then(() => { done = true; });
  await tick(); expect(done).toBe(false); entered.resolve(); await tick(); expect(native.held).toBe(true); expect(done).toBe(false);
  freed.resolve(); await scope.retired(); await retired; expect(native.held).toBe(false);
});
it('a live native held resource keeps its owner until the real release request retires', async () => {
  const free = deferred<void>(), native = manager(undefined, free.promise), physical = createPhysicalRetirement(); cleanup.push(() => free.resolve());
  const held = (await observeRetiringLocks(webLocks(native.native), physical).tryHold('profile'))!;
  let done = false; const drained = physical.drain().then(() => { done = true; }); const release = held.release(); expect(held.release()).toBe(release);
  await tick(); expect(native.held).toBe(true); expect(done).toBe(false); free.resolve(); await release; await drained; expect(native.held).toBe(false);
});
it.each([false, null])('actual native release failure %s remains a private hold after its physical effect', async cause => {
  const free = deferred<void>(), native = manager(undefined, free.promise), physical = createPhysicalRetirement(); cleanup.push(() => free.reject(cause));
  const held = (await observeRetiringLocks(webLocks(native.native), physical).tryHold('profile'))!;
  const release = outcome(Promise.resolve(held.release())), result = outcome(physical.drain()); free.reject(cause);
  expect(await release).toEqual({ error: cause }); expect(await result).toEqual({ error: cause }); expect(native.held).toBe(false);
  expect(await outcome(physical.drain())).toEqual({ error: cause });
});
it('a rejected native writer callback stays a handled work error after real release', async () => {
  const native = manager(), physical = createPhysicalRetirement(), locks = observeRetiringLocks(webLocks(native.native), physical);
  expect(await outcome(locks.withLock('write', async () => { throw 0; }))).toEqual({ error: 0 }); await physical.drain(); expect(native.held).toBe(false);
});
it('native method lookup reentrancy cannot observe a false empty owner', async () => {
  const physical = createPhysicalRetirement(), gate = deferred<void>(); cleanup.push(() => gate.resolve()); let done = false, drained: Promise<void> | null = null;
  const actual = { get withLock() { drained = physical.drain().then(() => { done = true; }); return async <T>(_name: string, work: () => Promise<T>) => { await gate.promise; return work(); }; }, async tryHold() { return null; } };
  const work = observeRetiringLocks(actual, physical).withLock('write', async () => 42); await tick(); expect(done).toBe(false); gate.resolve(); expect(await work).toBe(42); await drained;
});
it('a real Store late handle stays owned from its pending factory through actual native close', async () => {
  const factory = new IDBFactory(), imported = deferred<void>(), close = deferred<void>(), physical = createPhysicalRetirement(), scope = new OpeningScope();
  let native: Store | null = null;
  const acquiring = observeRetiringStore(async () => {
    await imported.promise; const store = await openIdbStore({ factory, devicePubkey: 'a'.repeat(64) }); native = store;
    await store.commit({ meta: { synthetic: 'present' } }); const actualClose = store.close.bind(store);
    return new Proxy(store, { get(target, key) { if (key === 'close') return async () => { await close.promise; await actualClose(); }; const value: unknown = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value; } });
  }, physical);
  cleanup.push(async () => { imported.resolve(); close.resolve(); const handle = await acquiring; await handle.close(); });
  const opening = outcome(scope.acquire(() => acquiring, value => value.close())); scope.cancel(); expect(await opening).toMatchObject({ error: { name: 'AbortError' } });
  let done = false; const drained = physical.drain().then(() => { done = true; }); imported.resolve(); await acquiring; await tick(); expect(done).toBe(false);
  expect(await (native as Store | null)?.meta('synthetic')).toBe('present'); close.resolve(); await scope.retired(); await drained;
});
it('a handed-off real Store keeps its actual resource owner until close and preserves method receivers', async () => {
  const physical = createPhysicalRetirement(), factory = new IDBFactory(); const store = await observeRetiringStore(() => openIdbStore({ factory, devicePubkey: 'b'.repeat(64) }), physical);
  cleanup.push(() => store.close()); await store.commit({ meta: { synthetic: 'present' } }); expect(await store.meta('synthetic')).toBe('present');
  let done = false; const drained = physical.drain().then(() => { done = true; }); await tick(); expect(done).toBe(false); const closed = store.close(); expect(store.close()).toBe(closed); await closed; await drained;
});
it('a real Store close failing after effect remains the exact original private hold', async () => {
  const factory = new IDBFactory(), physical = createPhysicalRetirement(); const native = await openIdbStore({ factory, devicePubkey: 'c'.repeat(64) });
  const store = await observeRetiringStore(async () => new Proxy(native, { get(target, key) { if (key === 'close') return async () => { await native.close(); throw false; }; const value: unknown = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value; } }), physical);
  cleanup.push(() => store.close().catch(() => {})); expect(await outcome(store.close())).toEqual({ error: false }); expect(await outcome(physical.drain())).toEqual({ error: false });
});
it('a failed Store factory preserves its work cause without a phantom live handle', async () => {
  const physical = createPhysicalRetirement(); expect(await outcome(observeRetiringStore(async () => { throw 0; }, physical))).toEqual({ error: 0 }); await physical.drain();
});

it('actual ordinary core bounded close stays prompt while root ownership retains its queued native writer cleanup', async () => {
  const physical = createPhysicalRetirement(), locks = observeRetiringLocks(inProcessLocks(), physical), rng = insecureSeededRng('root-actual-core-wipe');
  const device = newDeviceKey(rng), gate = deferred<void>(), entered = deferred<void>();
  const core = await openFathom({ store: memoryStore(), keyStore: memoryKeyStore(), locks, rng, clock: fixedClock(1_800_000_000), device,
    person: getPublicKey(new Uint8Array(32).fill(0x33)), signer: null, pause: async () => {} });
  cleanup.push(async () => { gate.resolve(); await core.close(); device.secretKey.fill(0); });
  const blocking = locks.withLock('fathom-write-' + dbName(device.pubkey), async () => { entered.resolve(); await gate.promise; }); await entered.promise;
  let closed = false; const closing = core.close().then(() => { closed = true; }); await tick(); expect(closed).toBe(true); await closing;
  expect(core.snapshot()).toBeNull(); expect(core.writable).toBe(false); let done = false;
  const retired = physical.drain().then(() => { done = true; }); await tick(); expect(done).toBe(false); gate.resolve(); await blocking; await retired;
});
it('actual ordinary core void release wrapper cannot hide the native profile-release lifetime from root admission', async () => {
  const physical = createPhysicalRetirement(), actual = inProcessLocks(), free = deferred<void>(), rng = insecureSeededRng('root-actual-core-native-release');
  const device = newDeviceKey(rng), native = { withLock: actual.withLock, async tryHold(name: string) {
    const held = await actual.tryHold(name); return held && { async release() { await free.promise; await held.release(); } };
  } };
  const core = await openFathom({ store: memoryStore(), keyStore: memoryKeyStore(), locks: observeRetiringLocks(native, physical), rng,
    clock: fixedClock(1_800_000_000), device, person: getPublicKey(new Uint8Array(32).fill(0x33)), signer: null });
  cleanup.push(async () => { free.resolve(); await core.close(); device.secretKey.fill(0); }); await core.close();
  const name = 'fathom-db-' + dbName(device.pubkey); expect(await actual.tryHold(name)).toBeNull(); let done = false;
  const retired = physical.drain().then(() => { done = true; }); await tick(); expect(done).toBe(false); free.resolve(); await retired;
  const available = await actual.tryHold(name); expect(available).not.toBeNull(); await available?.release();
});

it('actual core opening observation retains late protected key bytes after public cancellation', async () => {
  const physical = createPhysicalRetirement(), rng = insecureSeededRng('root-actual-core-late-key'), device = newDeviceKey(rng), abort = new AbortController();
  const read = deferred<Uint8Array | null>(), entered = deferred<void>(), late = new Uint8Array(32).fill(17), keys = memoryKeyStore();
  const source = { ...keys, async get(name: string) { if (name === 'meta') { entered.resolve(); return read.promise; } return keys.get(name); } };
  cleanup.push(() => { read.resolve(late); device.secretKey.fill(0); });
  const opening = outcome(openFathom({ store: memoryStore(), keyStore: source, locks: observeRetiringLocks(inProcessLocks(), physical), rng, clock: fixedClock(1_800_000_000),
    device, person: getPublicKey(new Uint8Array(32).fill(0x33)), signer: null, signal: abort.signal, observeOpeningRetirement: actual => physical.watch(actual, true) }));
  await entered.promise; abort.abort(); expect(await opening).toMatchObject({ error: { name: 'AbortError' } }); let done = false;
  const retired = physical.drain().then(() => { done = true; }); await tick(); expect(done).toBe(false); expect(late.some(Boolean)).toBe(true);
  read.resolve(late); await retired; expect(late).toEqual(new Uint8Array(32));
});
it('an opening observer failure cancels its admitted actual scope before any native core writer is touched', async () => {
  const rng = insecureSeededRng('root-observer-failure'), device = newDeviceKey(rng), actual: Promise<void>[] = [], lock = vi.fn(); cleanup.push(() => { device.secretKey.fill(0); });
  const result = await outcome(openFathom({ store: memoryStore(), keyStore: memoryKeyStore(), locks: { withLock: lock, tryHold: lock }, rng, clock: fixedClock(1_800_000_000),
    device, person: getPublicKey(new Uint8Array(32).fill(0x33)), signer: null, observeOpeningRetirement: retired => { actual.push(retired); throw 0; } }));
  expect(result).toEqual({ error: 0 }); expect(lock).not.toHaveBeenCalled(); expect(actual).toHaveLength(1); await Promise.all(actual);
});

it.each([false, null, 0])('native writer release failure %s after a successful callback remains a cleanup hold', async cause => {
  const physical = createPhysicalRetirement(), work = vi.fn(async () => 42);
  const locks = observeRetiringLocks({ async withLock(_name, callback) { await callback(); throw cause; }, async tryHold() { return null; } }, physical);
  expect(await outcome(locks.withLock('write', work))).toEqual({ error: cause }); expect(work).toHaveBeenCalledTimes(1); expect(await outcome(physical.drain())).toEqual({ error: cause });
});
it('a native release cause replacing an earlier writer callback error remains separately held', async () => {
  const physical = createPhysicalRetirement(), locks = observeRetiringLocks({ async withLock(_name, callback) { try { await callback(); } finally { throw false; } }, async tryHold() { return null; } }, physical);
  expect(await outcome(locks.withLock('write', async () => { throw 0; }))).toEqual({ error: false }); expect(await outcome(physical.drain())).toEqual({ error: false });
});
it('an early native response cannot hide the actual callback body or supply private release evidence', async () => {
  const physical = createPhysicalRetirement(), actual = deferred<void>(); cleanup.push(() => actual.resolve());
  const locks = observeRetiringLocks({ withLock<T>(_name: string, callback: () => Promise<T>) { void callback().catch(() => {}); return Promise.resolve(42 as T); }, async tryHold() { return null; } }, physical);
  expect(await locks.withLock('write', async () => { await actual.promise; return 42; })).toBe(42); let retired = false;
  const drained = outcome(physical.drain()).finally(() => { retired = true; }); await tick(); expect(retired).toBe(false); actual.resolve(); expect(await drained).toMatchObject({ error: { message: 'native writer returned before its callback retired' } });
});
