import { useWebSocketImplementation } from 'nostr-tools/pool';
import { ControlledSignetSocket } from '../../../../test/fixtures/signet-sdk-transport';
import { IDBDatabase, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeInputFixture } from '../../../../test/fixtures/device-setup-native-input';
import { createApp, type AppComposition } from './root';
import { writerLockName } from '../../app/key-names';
import { dbName } from '../../core/store/store';
import * as nativeIngress from '../../platform/idb/device-setup-ingress-store';
type Collect = NonNullable<AppComposition['deviceSetupInputTransport']>['collect'];
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture(transport?: NonNullable<AppComposition['deviceSetupInputTransport']>) {
  const h = await nativeInputFixture(cleanup);
  ControlledSignetSocket.configure(h.s.fx.people.mum.key.secretKey); ControlledSignetSocket.requests = []; ControlledSignetSocket.all = []; ControlledSignetSocket.observe = null; ControlledSignetSocket.observerErrors = [];
  useWebSocketImplementation(ControlledSignetSocket as unknown as typeof WebSocket); vi.stubGlobal('WebSocket', class { constructor() { throw Error('unexpected native SDK socket'); } });
  vi.stubGlobal('indexedDB', h.factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel); vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: h.strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: nativeLocks, onLine: false, userAgent: 'target-input-test', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win, { deviceSetupInputTransport: transport }); cleanup.push(() => app.dispose().catch(() => {}));
  return { ...h, app, win };
}
async function admitted(h: Awaited<ReturnType<typeof fixture>>, kind: 'camera-continuation' | 'pending') {
  const entry = kind === 'pending' ? h.app.deviceSetup.pending() : h.app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {}));
  const value = await entry.ready, reference = { profile: h.row.id, reservation: h.row.deviceSetup! };
  const resumed = await value.resume(reference); if (resumed.kind !== 'pending' || resumed.held !== null) throw Error('actual Root staged target resume');
  const receive = (options: { signal?: AbortSignal } = {}) => 'prepare' in value ? value.receive(Object.defineProperties({ ...reference }, Object.getOwnPropertyDescriptors(options))) : value.receive(options);
  return { entry, value, reference, receive };
}
for (const kind of ['camera-continuation', 'pending'] as const) {
  it(`actual Root ${kind} defaults to unavailable target input before caller getters`, async () => {
    const h = await fixture(), o = await admitted(h, kind), getter = vi.fn();
    expect(o.value.inputAvailable).toBe(false); expect(await o.receive({ get signal() { return getter(); } })).toEqual({ kind: 'refused', reason: 'not-ready' }); expect(getter).not.toHaveBeenCalled();
  });
  it(`actual Root ${kind} receives real source ciphertext with no writer during input and retains a marked target for explicit Continue`, async () => {
    const observations: unknown[] = []; let h!: Awaited<ReturnType<typeof fixture>>;
    const original = vi.fn<Collect>(async function (this: void, input) {
      const available: boolean[] = [];
      for (const name of [writerLockName(h.row.device), 'fathom-write-' + dbName(h.row.device), 'fathom-keystore-' + h.row.id, 'fathom-keystore-io-' + h.row.id]) { const lease = await h.locks.tryHold(name); available.push(lease !== null); await lease?.release(); }
      observations.push({ receiver: this, fields: Reflect.ownKeys(input), frozen: Object.isFrozen(input), available }); for (const wire of h.wires) input.accept(wire);
    });
    const transport = { collect: original }; h = await fixture(transport); const o = await admitted(h, kind), replacement = vi.fn(async () => {}), before = ControlledSignetSocket.requests.length; transport.collect = replacement;
    expect(o.value.inputAvailable).toBe(true); expect(original).not.toHaveBeenCalled();
    expect(await o.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: h.wires.length });
    expect(observations).toEqual([{ receiver: undefined, fields: ['signal', 'accept', 'relays', 'device', 'authenticate', 'open'], frozen: true, available: [true, true, true, true] }]); expect(replacement).not.toHaveBeenCalled(); expect(ControlledSignetSocket.requests).toHaveLength(before); expect(ControlledSignetSocket.all.every(socket => socket.readyState === 3)).toBe(true);
    expect(o.value.state.input).toEqual({ known: { added: h.wires.length, nativeStarted: true }, result: { kind: 'stored', received: h.wires.length, added: h.wires.length } });
    expect(await h.store.events()).toHaveLength(h.wires.length + 1); expect((await h.app.db.profile(h.row.id))?.deviceSetup).toBe(h.row.deviceSetup); expect(h.app.runtime.current()).toBeNull();
    await o.entry.close(); expect(h.app.deviceSetup.mode()).toBe('ordinary'); expect(o.value.state.input?.result).toBeNull(); expect(o.value.state.input?.known.added).toBe(h.wires.length);
  });
  it(`actual Root ${kind} retains actual authenticated duplicate zero additions`, async () => {
    let h!: Awaited<ReturnType<typeof fixture>>; h = await fixture({ async collect({ accept }) { for (const wire of h.wires) accept(wire); } }); const o = await admitted(h, kind);
    expect(await o.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: h.wires.length }); const before = await h.store.readAll();
    expect(await o.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: 0 }); expect(o.value.state.input?.known).toEqual({ added: 0, nativeStarted: true }); expect(await h.store.readAll()).toEqual(before);
  });
  it(`actual Root ${kind} genuine preabort wins over a lying own signal field before any input`, async () => {
    const collect = vi.fn<Collect>(async () => {}), h = await fixture({ collect }), o = await admitted(h, kind), abort = new AbortController(); abort.abort(); Object.defineProperty(abort.signal, 'aborted', { value: false });
    expect(await outcome(o.receive({ signal: abort.signal }))).toMatchObject({ error: { name: 'AbortError' } }); expect(collect).not.toHaveBeenCalled(); expect(await h.store.events()).toHaveLength(1);
  });
  it(`actual Root ${kind} empty target input supplies no native zero-addition credit`, async () => {
    const collect = vi.fn<Collect>(async () => {}), h = await fixture({ collect }), o = await admitted(h, kind), before = await h.store.readAll();
    expect(await o.receive()).toEqual({ kind: 'waiting', received: 0 }); expect(o.value.state.input?.known).toEqual({ added: null, nativeStarted: false }); expect(await h.store.readAll()).toEqual(before); expect(h.app.runtime.current()).toBeNull();
  });
  it(`actual Root ${kind} reserves its receive lane before command getters and rejects authority overrides without lookup`, async () => {
    const collect = vi.fn<Collect>(async () => {}), h = await fixture({ collect }), o = await admitted(h, kind), getter = vi.fn();
    expect(await outcome(o.receive(Object.defineProperty({}, 'backend', { get: getter })))).toHaveProperty('error'); expect(getter).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled();
    let nested: ReturnType<typeof o.receive> | null = null;
    expect(await o.receive({ get signal() { nested = o.receive({ get signal() { return getter(); } }); return undefined; } })).toEqual({ kind: 'waiting', received: 0 });
    expect(await nested).toEqual({ kind: 'refused', reason: 'busy' }); expect(getter).not.toHaveBeenCalled();
  });
  it(`actual Root ${kind} Back hides input data and joins the actual producer before ordinary renewal`, async () => {
    const entered = deferred(), release = deferred(); unblock.push(release.resolve); let signalled = false;
    const h = await fixture({ async collect({ accept, signal }) { accept(h.hello.wire); entered.resolve(); await release.promise; signalled = signal.aborted; } }), o = await admitted(h, kind), result = outcome(o.receive());
    await Promise.race([entered.promise, result.then(() => { throw Error('actual input producer did not enter'); })]);
    const closing = o.entry.close(); let done = false; void closing.then(() => { done = true; }, () => { done = true; });
    try { expect(o.value.state.input?.result).toBeNull(); expect(o.value.state.input?.known).toEqual({ added: null, nativeStarted: false }); await tick(); expect(done).toBe(false); expect(h.app.deviceSetup.mode()).not.toBe('ordinary'); expect(() => h.app.ordinary(() => {})).toThrowError(); }
    finally { release.resolve(); }
    expect(await result).toMatchObject({ error: { known: { added: null, nativeStarted: false } } }); await closing; expect(signalled).toBe(true); expect(o.value.state.input?.result).toBeNull(); expect(h.app.deviceSetup.mode()).toBe('ordinary'); expect(await h.store.events()).toHaveLength(1);
  });
  it(`actual Root ${kind} accepts genuine durable input after unconfirmed QR expiry`, async () => {
    let h!: Awaited<ReturnType<typeof fixture>>; h = await fixture({ async collect({ accept }) { for (const wire of h.wires) accept(wire); } }); const o = await admitted(h, kind);
    vi.spyOn(Date, 'now').mockReturnValue((h.clock.nowSeconds() + 700) * 1000);
    expect(await o.receive()).toEqual({ kind: 'stored', received: h.wires.length, added: h.wires.length }); expect((await h.app.db.profile(h.row.id))?.deviceSetup).toBe(h.row.deviceSetup);
  });
  it(`actual Root ${kind} native cleanup failure holds close and blocks every fresh command before getters`, async () => {
    // Armed once the collector runs: the pending device's relay context (its key, read before the collector) closes its database cleanly.
    let h!: Awaited<ReturnType<typeof fixture>>, armed = false; h = await fixture({ async collect({ accept }) { armed = true; for (const wire of h.wires) accept(wire); } }); const o = await admitted(h, kind), close = IDBDatabase.prototype.close;
    const spy = vi.spyOn(IDBDatabase.prototype, 'close').mockImplementation(function (this: IDBDatabase) { close.call(this); if (armed) throw 0; });
    const received = await outcome(o.receive()); spy.mockRestore(); expect(received).toMatchObject({ error: { cause: 0, known: { added: null, nativeStarted: true } } });
    const getter = vi.fn(), options = { get profile() { return getter(); }, get reservation() { return getter(); }, get signal() { return getter(); } };
    for (const command of [() => o.value.hello(options), () => o.value.transferHello(options), () => o.value.receive(options), () => o.value.resume(options)]) expect(await outcome<unknown>(command())).toHaveProperty('error');
    if ('prepare' in o.value) { const pending = o.value; for (const command of [() => pending.prepare(options), () => pending.remove(options)]) expect(await outcome<unknown>(command())).toHaveProperty('error'); }
    expect(getter).not.toHaveBeenCalled(); expect(await outcome(o.entry.close())).toHaveProperty('error'); expect(() => h.app.ordinary(() => {})).toThrow();
  });
  it(`actual Root ${kind} adopts actual late native additions while denying cancelled data and ordinary renewal`, async () => {
    const abort = new AbortController(); let h!: Awaited<ReturnType<typeof fixture>>;
    h = await fixture({ async collect({ accept }) { for (const wire of h.wires) accept(wire); } }); const o = await admitted(h, kind), commit = nativeIngress.commitDeviceSetupIngress;
    vi.spyOn(nativeIngress, 'commitDeviceSetupIngress').mockImplementation(async args => { await commit(args); abort.abort(); });
    expect(await outcome(o.receive({ signal: abort.signal }))).toMatchObject({ error: { known: { added: h.wires.length, nativeStarted: true } } });
    expect(o.value.state.input?.known).toEqual({ added: h.wires.length, nativeStarted: true }); expect(o.value.state.input?.result).toBeNull(); expect(await h.store.events()).toHaveLength(h.wires.length + 1); expect(await outcome(o.entry.close())).toHaveProperty('error');
  });
  it(`actual Root ${kind} final public Promise fences genuine cancellation after stored state publication`, async () => {
    const abort = new AbortController(); let h!: Awaited<ReturnType<typeof fixture>>;
    h = await fixture({ async collect({ accept }) { for (const wire of h.wires) accept(wire); } }); const o = await admitted(h, kind), freeze = Object.freeze; let observed = false;
    vi.spyOn(Object, 'freeze').mockImplementation((value: unknown) => {
      const result = freeze(value); const state = value as { phase?: string; input?: { result?: { kind?: string } } };
      if (!observed && (state?.phase === 'pending' || state?.phase === 'incoming') && state.input?.result?.kind === 'stored') { observed = true; queueMicrotask(() => abort.abort()); } return result;
    });
    expect(await outcome(o.receive({ signal: abort.signal }))).toMatchObject({ error: { known: { added: h.wires.length, nativeStarted: true } } }); expect(observed).toBe(true); expect(o.value.state.input?.result).toBeNull(); expect(o.value.state.input?.known.added).toBe(h.wires.length); expect(await h.store.events()).toHaveLength(h.wires.length + 1);
  });
}
it('actual Root input host rejects accessor and extra endpoint authority before native database opening', async () => {
  const h = await fixture(), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open');
  await expect(createApp(h.win, { deviceSetupInputTransport: { get collect() { return getter(); } } })).rejects.toBeInstanceOf(TypeError);
  await expect(createApp(h.win, { deviceSetupInputTransport: { collect: async () => {}, get endpoint() { return getter(); } } as never })).rejects.toBeInstanceOf(TypeError);
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('actual Root pending input cannot change its pinned marked profile or reservation', async () => {
  const collect = vi.fn<Collect>(async () => {}), h = await fixture({ collect }), o = await admitted(h, 'pending');
  for (const changed of [{ profile: '00'.repeat(16), reservation: h.row.deviceSetup! }, { profile: h.row.id, reservation: '00'.repeat(16) }]) expect(await outcome(o.value.receive(changed))).toHaveProperty('error');
  expect(collect).not.toHaveBeenCalled(); expect(await h.store.events()).toHaveLength(1);
});
