import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, deferred, turn, until, RELAY } from '../../../test/fixtures/runtime-outbox';
import { createOutboxDriver } from './outbox-driver';
import { retireRuntimeOutbox } from './runtime';

type Module = typeof import('./outbox-driver');
const gate = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('./outbox-driver-loader', () => ({ loadOutboxDriver: (...args: unknown[]) => gate.load(...args) }));
const cleanup: (() => Promise<unknown>)[] = [];
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
beforeEach(() => { gate.load.mockReset(); gate.load.mockResolvedValue({ createOutboxDriver }); });
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), event = await h.save(session);
  return { h, tab, session, event };
}

it('loads no sending algorithm while actual Runtime opens, saves and observes local status', async () => {
  const f = await fixture(), off = f.session.subscribeSyncStatus(() => {}); f.session.refreshSyncStatus(); await f.session.settled(); await turn();
  expect(gate.load).not.toHaveBeenCalled(); expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]); off();
  f.session.requestOutbox(); await until(() => f.h.sends.length === 1);
  expect(gate.load).toHaveBeenCalledTimes(1);
});

it('retains the actual lazy driver import and origin lease after outgoing cancellation without late transport or construction', async () => {
  const f = await fixture(), imported = deferred<Module>(), entered = deferred<void>(), factory = vi.fn(createOutboxDriver), getter = vi.fn();
  gate.load.mockImplementationOnce(() => { entered.resolve(); return imported.promise; });
  f.session.requestOutbox(); await entered.promise; let finished = false;
  const stopping = f.session.stopOutbox().then(() => { finished = true; });
  try {
    await turn(); expect(finished).toBe(false); expect(await f.h.locks.tryHold('fathom-sync-network')).toBeNull();
    expect(f.h.attachments).toEqual([]); expect(factory).not.toHaveBeenCalled(); f.session.requestOutbox(); await turn(); expect(gate.load).toHaveBeenCalledTimes(1);
  } finally { imported.resolve({ get createOutboxDriver() { getter(); return factory; } }); await stopping; }
  expect(getter).not.toHaveBeenCalled(); expect(factory).not.toHaveBeenCalled();
  // The request made while the stop retired takes effect once it has finished: a fresh generation sends.
  await until(async () => (await f.h.stores.mum.outbox()).find(row => row.ref === f.event.id)?.relays[RELAY]?.state === 'ok');
  expect(gate.load).toHaveBeenCalledTimes(2); expect(f.h.sends).toHaveLength(1);
});

it('fences a lazy driver factory getter that retires actual Source before any transport factory', async () => {
  const f = await fixture(), entered = deferred<void>(), factory = vi.fn(createOutboxDriver); let stopped!: Promise<void>;
  gate.load.mockImplementationOnce(async () => ({ get createOutboxDriver() { stopped = retireRuntimeOutbox(f.tab.runtime); entered.resolve(); return factory; } }));
  f.session.requestOutbox(); await entered.promise; await stopped;
  expect(factory).not.toHaveBeenCalled(); expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]); expect(f.session.closed).toBe(false);
});

it.each([false, 0, undefined, null, ''])('preserves exact raw driver import failure %s and holds its native-origin admission', async cause => {
  const f = await fixture(); gate.load.mockRejectedValueOnce(cause); f.session.requestOutbox(); await until(() => f.h.errors.length > 0);
  expect(await outcome(retireRuntimeOutbox(f.tab.runtime))).toEqual({ error: cause }); expect(f.h.errors[0]).toBe(cause);
  expect(await f.h.locks.tryHold('fathom-sync-network')).toBeNull(); f.session.requestOutbox(); await turn();
  expect(gate.load).toHaveBeenCalledTimes(1); expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
});

it.each([false, 0, undefined, null, ''])('preserves exact lazy driver factory getter failure %s before transport construction', async cause => {
  const f = await fixture(); gate.load.mockResolvedValueOnce({ get createOutboxDriver() { throw cause; } });
  f.session.requestOutbox(); await until(() => f.h.errors.length > 0);
  expect(await outcome(retireRuntimeOutbox(f.tab.runtime))).toEqual({ error: cause }); expect(f.h.errors[0]).toBe(cause);
  expect(await f.h.locks.tryHold('fathom-sync-network')).toBeNull(); expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
});
