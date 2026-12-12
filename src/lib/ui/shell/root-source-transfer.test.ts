import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { createApp, type AppComposition } from './root';
import { writerLockName } from '../../app/key-names';
import { dbName } from '../../core/store/store';
import type { DeviceSetupSourceTransferPorts } from '../../app/device-setup-source-transfer';
import type { SetupRootEntry } from './setup-lifecycle';
import type { createDeviceSetupSource } from '../setup/device-setup-source.svelte';
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function fixture(transport?: NonNullable<AppComposition['deviceSetupSourceTransport']>, release?: (name: string) => Promise<void>) {
  const h = await nativeSourceFixture(cleanup);
  vi.stubGlobal('indexedDB', h.factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel); vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { try { await release?.(name); } finally { await held.release(); } } })();
  } } as unknown as LockManager;
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: h.ports.strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: { locks: nativeLocks, onLine: false, userAgent: 'source-test', storage: { persist: async () => false } }, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win, { deviceSetupSourceTransport: transport }); cleanup.push(() => app.dispose().catch(() => {}));
  const row = await app.db.profile(h.context.profile); if (!row) throw Error('actual source profile');
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('actual ordinary source opening'); await opened.session.ready();
  return { ...h, app, win, row, session: opened.session };
}
async function prepared(h: Awaited<ReturnType<typeof fixture>>) {
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); const source = await entry.ready;
  const references = await source.inspect(); if (references.kind !== 'preparations' || references.items.length !== 1) throw Error('actual source preparations');
  if (source.select(references.items[0]!).kind !== 'selected') throw Error('actual preparation selection');
  const result = await source.stage(); if (result.kind !== 'staged' || result.pending) throw Error('actual retained source staging');
  await entry.close(); return { entry, source };
}
it('actual Root source transfer is separately admitted and repeats native Core proof after the old ordinary Core physically retires', async () => {
  const observations: unknown[] = []; let h!: Awaited<ReturnType<typeof fixture>>;
  h = await fixture({ async send(this: void, input) {
    const available: boolean[] = [];
    for (const name of [writerLockName(h.context.device), 'fathom-write-' + dbName(h.context.device), 'fathom-keystore-' + h.context.profile, 'fathom-keystore-io-' + h.context.profile]) { const lease = await h.locks.tryHold(name); available.push(lease !== null); await lease?.release(); }
    observations.push({ receiver: this, fields: Reflect.ownKeys(input), frozen: Object.isFrozen(input) && Object.isFrozen(input.wires), wires: input.wires, available });
  } });
  const original = h.session.fathom(), { entry } = await prepared(h); expect(h.session.closed).toBe(false); expect(h.app.runtime.current()?.fathom()).toBe(original);
  const delivery = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => delivery.close().catch(() => {})); const child = await delivery.ready;
  expect(h.session.closed).toBe(true); expect(h.app.runtime.current()).toBeNull(); expect(child.state.phase).toBe('idle');
  expect(await outcome(child.send())).toMatchObject({ value: { kind: 'finished', delivery: 'unverified', fact: h.bound.fact } });
  expect(observations).toEqual([{ receiver: undefined, fields: ['wires', 'index', 'relays', 'signal', 'authenticate', 'delivered'], frozen: true, wires: h.expected.wires, available: [true, true, true, true] }]);
  await delivery.close(); expect(h.app.deviceSetup.mode()).toBe('ordinary'); expect(h.app.runtime.current()).toBeNull();
  const reopened = await h.app.runtime.openProfile(h.row); expect(reopened.ok).toBe(true); if (!reopened.ok) throw Error('ordinary reopen'); await reopened.session.ready();
  expect(reopened.session.fathom()).not.toBe(original); expect((await h.app.db.profiles()).map(row => row.id)).toEqual([h.context.profile]);
});
it('actual Root source transfer default has no producer and retains the ordinary Core after refusing unavailable delivery', async () => {
  const h = await fixture(), { entry } = await prepared(h); expect(h.app.deviceSetup.sourceDeliveryAvailable()).toBe(false);
  expect(() => h.app.deviceSetup.sourceTransfer(entry)).toThrowError(); expect(h.session.closed).toBe(false);
});
it('actual Root source transfer rejects a copied source entry before any accessor or native work', async () => {
  const send = vi.fn(async () => {}), h = await fixture({ send }), { entry } = await prepared(h), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open');
  const copy = { get ready() { return getter(); }, get signal() { return getter(); }, get close() { return getter(); } } as unknown as SetupRootEntry<ReturnType<typeof createDeviceSetupSource>>;
  expect(() => h.app.deviceSetup.sourceTransfer(copy)).toThrowError(); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  const actual = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => actual.close().catch(() => {})); await actual.ready; await actual.close();
});
it('actual Root source transfer refuses a source entry whose real preparation has not finished', async () => {
  const h = await fixture({ send: async () => {} }), entry = h.app.deviceSetup.source(); const source = await entry.ready; await source.inspect(); await entry.close();
  expect(() => h.app.deviceSetup.sourceTransfer(entry)).toThrowError(); expect(h.session.closed).toBe(false);
});
it('actual Root source transfer refuses while its original ceremony entry is still admitted', async () => {
  const h = await fixture({ send: async () => {} }), entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); await entry.ready;
  expect(() => h.app.deviceSetup.sourceTransfer(entry)).toThrowError(); expect(h.session.closed).toBe(false); await entry.close();
});
it('actual Root source transfer consumes one exact source reference and rejects the retired cohort on reuse', async () => {
  const h = await fixture({ send: async () => {} }), { entry } = await prepared(h), delivery = h.app.deviceSetup.sourceTransfer(entry); await delivery.ready; await delivery.close();
  expect(() => h.app.deviceSetup.sourceTransfer(entry)).toThrowError();
});
it('actual Root source transfer captures the fixed host callable before later host retarget', async () => {
  const original = vi.fn<DeviceSetupSourceTransferPorts['send']>(async () => {}), replacement = vi.fn(async () => {}), transport = { send: original }, h = await fixture(transport), { entry } = await prepared(h); transport.send = replacement;
  const delivery = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => delivery.close().catch(() => {})); const child = await delivery.ready;
  expect(await outcome(child.send())).toMatchObject({ value: { kind: 'finished' } }); expect(original).toHaveBeenCalledOnce(); expect(replacement).not.toHaveBeenCalled(); await delivery.close();
});
it('actual Root source delivery command rejects caller wire and backend selectors before native opening or getters', async () => {
  const send = vi.fn(async () => {}), h = await fixture({ send }), { entry } = await prepared(h), delivery = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => delivery.close().catch(() => {})); const child = await delivery.ready;
  const getter = vi.fn(), opened = vi.spyOn(h.factory, 'open'); expect(await outcome(child.send({ get wires() { return getter(); } } as never))).toHaveProperty('error'); expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled(); await delivery.close();
});
it('actual Root source transfer retains asynchronous old profile release before its child becomes ready', async () => {
  const entered = deferred(), release = deferred(); unblock.push(release.resolve); let armed = false;
  const h = await fixture({ send: async () => {} }, async name => { if (armed && name === writerLockName(h.context.device)) { entered.resolve(); await release.promise; } }), { entry } = await prepared(h); armed = true;
  const delivery = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => delivery.close().catch(() => {})); let ready = false; void delivery.ready.then(() => { ready = true; }, () => {});
  await Promise.race([entered.promise, delivery.ready.then(() => { throw Error('actual old profile release was not retained'); })]);
  try { await tick(); expect(ready).toBe(false); expect(h.app.deviceSetup.mode()).toBe('source-preparing'); }
  finally { release.resolve(); }
  await delivery.ready; await delivery.close();
});
it('actual Root source transfer Back retains the real producer terminal before ordinary renewal and hides success data', async () => {
  const entered = deferred(), release = deferred(); unblock.push(release.resolve);
  const h = await fixture({ async send() { entered.resolve(); await release.promise; } }), { entry } = await prepared(h), delivery = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => delivery.close().catch(() => {})); const child = await delivery.ready;
  const result = outcome(child.send()); await Promise.race([entered.promise, result.then(() => { throw Error('actual source producer did not enter'); })]);
  const closing = delivery.close(); let done = false; void closing.then(() => { done = true; }, () => { done = true; });
  try { expect(delivery.close()).toBe(closing); expect(child.state.result).toBeNull(); await tick(); expect(done).toBe(false); expect(h.app.deviceSetup.mode()).not.toBe('ordinary'); expect(() => h.app.ordinary(() => {})).toThrowError(); }
  finally { release.resolve(); }
  expect(await result).toMatchObject({ error: { known: { dispatched: true, settled: true, fulfilled: true } } }); await closing; expect(child.state.result).toBeNull(); expect(h.app.deviceSetup.mode()).toBe('ordinary');
});
it('actual Root source host rejects accessor and extra endpoint authority without opening native databases', async () => {
  const h = await fixture(), getter = vi.fn(), opened = vi.spyOn(h.factory, 'open');
  await expect(createApp(h.win, { deviceSetupSourceTransport: { get send() { return getter(); } } })).rejects.toBeInstanceOf(TypeError);
  await expect(createApp(h.win, { deviceSetupSourceTransport: { send: async () => {}, get endpoint() { return getter(); } } as never })).rejects.toBeInstanceOf(TypeError);
  expect(getter).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
it('actual Root source transfer refuses a reference after another actual target owner has retired its ordinary cohort', async () => {
  const h = await fixture({ send: async () => {} }), { entry } = await prepared(h), other = h.app.deviceSetup.camera(); await other.ready; await other.close();
  expect(() => h.app.deviceSetup.sourceTransfer(entry)).toThrowError();
});

it('the source ceremony holds off this device\'s device.session save from before it starts until it closes (02 §1)', async () => {
  const h = await fixture({ send: async () => {} });
  const session = h.app.runtime.current()!, hold = session.holdSessionFact.bind(session);
  let released = 0;
  const spy = vi.spyOn(session, 'holdSessionFact').mockImplementation(async () => { const release = await hold(); return () => { released++; release(); }; });
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  await entry.ready;
  expect(spy).toHaveBeenCalledTimes(1);
  expect(released).toBe(0);
  await entry.close();
  expect(released).toBe(1);
});

it('the source ceremony lets go of the hold when it fails to start: a chunk that does not load (02 §1)', async () => {
  const h = await fixture({ send: async () => {} });
  const session = h.app.runtime.current()!, hold = session.holdSessionFact.bind(session);
  let released = 0;
  vi.spyOn(session, 'holdSessionFact').mockImplementation(async () => { const release = await hold(); return () => { released++; release(); }; });
  vi.doMock('../setup/device-setup-source.svelte', () => { throw new Error('the chunk did not load'); });
  cleanup.push(() => vi.doUnmock('../setup/device-setup-source.svelte'));
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  expect(await outcome(entry.ready)).toHaveProperty('error');
  expect(released).toBe(1);
  await entry.close().catch(() => {});
  expect(released).toBe(1);
});

it('the source ceremony lets go of the hold when the hold itself cannot enter: the screen fails and the next one opens (02 §3)', async () => {
  const h = await fixture({ send: async () => {} });
  const core = h.app.runtime.current()!.fathom();
  vi.spyOn(core, 'writeQueuePassed').mockRejectedValueOnce(new Error('the lock manager refused'));
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  expect(await outcome(entry.ready)).toMatchObject({ error: { message: 'the lock manager refused' } });
  await entry.close().catch(() => {});
  expect(h.app.deviceSetup.mode()).toBe('ordinary');
  const again = h.app.deviceSetup.source(); cleanup.push(() => again.close().catch(() => {}));
  await again.ready; await again.close();
});

it('the source ceremony lets go of the hold when its close rejects, the path a latched screen takes before Reload (02 §3)', async () => {
  const h = await fixture({ send: async () => {} });
  const session = h.app.runtime.current()!, hold = session.holdSessionFact.bind(session);
  let released = 0;
  vi.spyOn(session, 'holdSessionFact').mockImplementation(async () => { const release = await hold(); return () => { released++; release(); }; });
  const actual = await vi.importActual<typeof import('../setup/device-setup-source.svelte')>('../setup/device-setup-source.svelte');
  vi.doMock('../setup/device-setup-source.svelte', () => ({ ...actual, createDeviceSetupSource: (...args: Parameters<typeof actual.createDeviceSetupSource>) => {
    const controller = actual.createDeviceSetupSource(...args);
    return Object.freeze(Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(controller), close: { value: async () => { await controller.close(); throw new Error('latched'); }, enumerable: true } }));
  } }));
  cleanup.push(() => vi.doUnmock('../setup/device-setup-source.svelte'));
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  await entry.ready;
  expect(released).toBe(0);
  expect(await outcome(entry.close())).toHaveProperty('error');
  expect(released).toBe(1);
});

it('the source ceremony holds until it closes and no longer, so a delivery hand-off starts with nothing held (02 §3)', async () => {
  const h = await fixture({ send: async () => {} });
  const session = h.app.runtime.current()!, hold = session.holdSessionFact.bind(session);
  let released = 0;
  vi.spyOn(session, 'holdSessionFact').mockImplementation(async () => { const release = await hold(); return () => { released++; release(); }; });
  const { entry } = await prepared(h);
  expect(released).toBe(1);
  const delivery = h.app.deviceSetup.sourceTransfer(entry); cleanup.push(() => delivery.close().catch(() => {}));
  await delivery.ready; await delivery.close();
  expect(released).toBe(1);
});

it('the source ceremony lets go of the hold when its entry closes during ready (02 §1)', async () => {
  const h = await fixture({ send: async () => {} });
  const session = h.app.runtime.current()!, hold = session.holdSessionFact.bind(session);
  const entered = deferred(), letOn = deferred(); unblock.push(letOn.resolve);
  let released = 0;
  vi.spyOn(session, 'holdSessionFact').mockImplementation(async () => { const release = await hold(); entered.resolve(); await letOn.promise; return () => { released++; release(); }; });
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  const ready = outcome(entry.ready);
  await entered.promise;
  const closing = entry.close().catch(() => {});
  expect(released).toBe(0);
  letOn.resolve();
  await closing;
  expect(await ready).toHaveProperty('error');
  expect(released).toBe(1);
});

// Ordinary pending work and the screen (02 §3): stand-in bodies through the real facade, because the facade is what a person's removal, storage change or member edit goes through.
const until = async (cond: () => boolean, what: string) => { for (let i = 0; i < 400 && !cond(); i++) await new Promise(next => setTimeout(next, 10)); if (!cond()) throw Error('never became true: ' + what); };

it('a pending body already running when the screen opens keeps the screen on Loading until it ends: entering waits for ordinary work, which can be out with the signer (02 §3)', async () => {
  const h = await fixture({ send: async () => {} }), gate = deferred(); unblock.push(gate.resolve); let started = 0;
  h.session.addPending('stand-in', async () => { started++; await gate.promise; return { status: 'done' }; }, { needsSigner: false });
  h.session.retry();
  await until(() => started === 1, 'the body is running');
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {}));
  let ready = false; void entry.ready.then(() => { ready = true; }, () => {});
  await new Promise(next => setTimeout(next, 100));
  expect(ready, 'the screen is still loading').toBe(false); expect(h.app.deviceSetup.mode()).toBe('source-preparing');
  gate.resolve(); await entry.ready; expect(started).toBe(1); await entry.close();
});

it('a pending body that would start while the screen is open does not run, and shows as waiting; it runs once the ceremony closes (02 §3)', async () => {
  const h = await fixture({ send: async () => {} }); let armed = false, ran = 0;
  h.session.addPending('stand-in', async () => { ran++; return { status: 'done' }; }, { needsSigner: false, recurring: { when: () => armed } } as Parameters<typeof h.session.addPending>[2]);
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); await entry.ready;
  armed = true; h.win.dispatchEvent(new Event('focus'));
  await until(() => h.session.state().scheduler.waiting.some(w => w.what === 'stand-in'), 'the body is turned away');
  expect(ran).toBe(0); expect(h.session.state().scheduler.waiting.find(w => w.what === 'stand-in')?.reason).toBe('working'); // the turned-away body asked no signer: the screen owns the profile (ordinary-bindings.ts), and the word says only that Fathom has it in hand
  await entry.close(); h.win.dispatchEvent(new Event('focus'));
  await until(() => ran === 1, 'the body runs after the ceremony');
});
