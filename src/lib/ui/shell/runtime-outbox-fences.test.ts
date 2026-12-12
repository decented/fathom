import * as physical from './physical-retirement';
import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeSourceFixture } from '../../../../test/fixtures/device-setup-native-source';
import { deferred, turn } from '../../../../test/fixtures/runtime-outbox';
import { createApp } from './root';
const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
class Channel extends EventTarget { onmessage: ((event: MessageEvent) => void) | null = null; postMessage() {} close() {} }
async function fixture() {
  const h = await nativeSourceFixture(cleanup), watches: PromiseLike<unknown>[] = [], createPhysical = physical.createPhysicalRetirement;
  vi.spyOn(physical, 'createPhysicalRetirement').mockImplementation(() => {
    const actual = createPhysical();
    return Object.freeze({ ...actual, watch(promise: PromiseLike<unknown>, hold = false) { watches.push(promise); actual.watch(promise, hold); } });
  });
  vi.stubGlobal('indexedDB', h.factory); vi.stubGlobal('IDBKeyRange', IDBKeyRange); vi.stubGlobal('BroadcastChannel', Channel); vi.spyOn(Date, 'now').mockReturnValue(h.clock.nowSeconds() * 1000);
  const nativeLocks = { request(name: string, options: unknown, callback?: unknown) {
    const run = (typeof options === 'function' ? options : callback) as (lock: Lock | null) => Promise<unknown>, lock = { name, mode: 'exclusive' } as Lock;
    if (typeof options === 'function') return h.locks.withLock(name, () => run(lock));
    return (async () => { const held = await h.locks.tryHold(name); if (!held) return run(null); try { return await run(lock); } finally { await held.release(); } })();
  } } as unknown as LockManager;
  const nav = { locks: nativeLocks, onLine: false, userAgent: 'outbox-root-test', storage: { persist: async () => false } };
  const win = Object.assign(new EventTarget(), { indexedDB: h.factory, localStorage: h.ports.strings, AbortSignal, BroadcastChannel: Channel, setTimeout, clearTimeout,
    navigator: nav, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }), location: { hostname: 'fathom.test', origin: 'https://fathom.test' } }) as unknown as Window & typeof globalThis;
  const app = await createApp(win); cleanup.push(() => app.dispose().catch(() => {})); const row = await app.db.profile(h.context.profile); if (!row) throw Error('actual source profile');
  const opened = await app.runtime.openProfile(row); if (!opened.ok) throw Error('actual Root ordinary opening'); await opened.session.ready();
  const session = opened.session, core = session.fathom(), records = [...h.s.fx.recordEvents];
  records.push(h.s.fx.signAs('mum', { kind: 4464, created_at: h.clock.nowSeconds(), tags: [], content: JSON.stringify({ ...JSON.parse(records.at(-1)!.content), version: records.length + 1, storage: { mode: 2, relays: ['wss://relay.example'], media: [] } }) }));
  await core.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records });
  const entered = deferred<void>(), body = deferred<void>(), port = core.outbox(), read = port.read.bind(port); unblock.push(() => body.resolve());
  vi.spyOn(port, 'read').mockImplementationOnce(async () => { entered.resolve(); await body.promise; return read(); });
  // This is the actual Core metadata invocation before Root's fixed lazy native
  // adapter. No Worker or network backend is replaced or claimed by these tests.
  const watchesBefore = watches.length;
  session.requestOutbox(); nav.onLine = true; win.dispatchEvent(new Event('online')); await entered.promise;
  return { ...h, app, session, core, entered, body, watches, watchesBefore, nav, win };
}
it('actual Root Source waits ordinary outbox retirement while retaining the same live Core', async () => {
  const h = await fixture(), getter = vi.fn(() => () => {}); Object.defineProperty(h.session, 'requestOutbox', { get: getter });
  expect(h.watches).toHaveLength(h.watchesBefore + 1); const actual = h.watches[h.watchesBefore]!;
  let retired = false; void actual.then(() => { retired = true; }, () => {});
  const entry = h.app.deviceSetup.source(); cleanup.push(() => entry.close().catch(() => {})); let ready = false; void entry.ready.then(() => { ready = true; });
  await turn(); expect(ready).toBe(false); expect(h.session.closed).toBe(false); expect(h.core.writable).toBe(true);
  expect(() => h.session.requestOutbox()).toThrowError(); expect(getter).not.toHaveBeenCalled();
  // Keep this Node witness offline before the held native read returns. A
  // removed Root stop must fail on retirement, without starting browser I/O.
  h.nav.onLine = false; h.win.dispatchEvent(new Event('offline'));
  h.body.resolve(); const source = await entry.ready; expect(retired).toBe(true); await actual; expect(source.state.phase).toBe('idle'); expect(h.core.snapshot()).not.toBeNull(); await entry.close();
  expect(h.app.runtime.current()!.fathom()).toBe(h.core); expect(h.session.closed).toBe(false);
});
it('actual Root retains true outbox retirement after bounded public close before target readiness', async () => {
  const h = await fixture(); expect(h.watches).toHaveLength(h.watchesBefore + 1);
  const actual = h.watches[h.watchesBefore]!; let retired = false; void actual.then(() => { retired = true; }, () => {});
  const closing = h.app.runtime.closeProfile(); await closing; expect(h.session.closed).toBe(true); expect(retired).toBe(false);
  const entry = h.app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {})); let ready = false; void entry.ready.then(() => { ready = true; });
  await turn(); expect(ready).toBe(false); expect(retired).toBe(false); h.body.resolve(); expect((await entry.ready).state.phase).toBe('idle'); expect(retired).toBe(true); await actual; await entry.close();
});
it('actual Root rejects an old ordinary outbox command before its getter after target retirement', async () => {
  const h = await fixture(), request = h.session.requestOutbox, getter = vi.fn(() => () => {}); Object.defineProperty(h.session, 'requestOutbox', { get: getter });
  const entry = h.app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {})); h.body.resolve(); await entry.ready;
  expect(() => request()).toThrowError(); expect(() => h.session.requestOutbox()).toThrowError(); expect(getter).not.toHaveBeenCalled(); await entry.close();
  expect(() => request()).toThrowError(); expect(() => h.session.requestOutbox()).toThrowError(); expect(getter).not.toHaveBeenCalled();
});
it.each(['source', 'target'] as const)('actual Root fences captured and looked-up stop commands before getters during %s', async mode => {
  const h = await fixture(), stop = h.session.stopOutbox, getter = vi.fn(() => async () => {});
  Object.defineProperty(h.session, 'stopOutbox', { get: getter });
  const entry = mode === 'source' ? h.app.deviceSetup.source() : h.app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {}));
  await expect(Promise.resolve().then(() => stop())).rejects.toThrow();
  await expect(Promise.resolve().then(() => h.session.stopOutbox())).rejects.toThrow(); expect(getter).not.toHaveBeenCalled();
  h.nav.onLine = false; h.win.dispatchEvent(new Event('offline')); h.body.resolve(); await entry.ready; await entry.close();
  if (mode === 'target') {
    await expect(Promise.resolve().then(() => stop())).rejects.toThrow(); expect(getter).not.toHaveBeenCalled();
  } else {
    await stop(); expect(getter).toHaveBeenCalledTimes(1);
  }
});
it.each(['source', 'target'] as const)('actual Root fences captured and looked-up bounded receive before getters during %s', async mode => {
  const h = await fixture(), receive = h.session.receiveFacts, getter = vi.fn(() => () => { throw Error('retired receive getter dispatched'); });
  Object.defineProperty(h.session, 'receiveFacts', { get: getter });
  const entry = mode === 'source' ? h.app.deviceSetup.source() : h.app.deviceSetup.initialContinuation(); cleanup.push(() => entry.close().catch(() => {}));
  expect(() => receive()).toThrow(); expect(() => h.session.receiveFacts()).toThrow(); expect(getter).not.toHaveBeenCalled();
  h.nav.onLine = false; h.win.dispatchEvent(new Event('offline')); h.body.resolve(); await entry.ready; await entry.close();
  if (mode === 'target') { expect(() => receive()).toThrow(); expect(getter).not.toHaveBeenCalled(); }
});
