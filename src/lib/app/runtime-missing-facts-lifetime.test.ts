import { afterEach, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, deferred, turn, until } from '../../../test/fixtures/runtime-outbox';
import { createRuntimeOutboxCoordinator, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import { CLOSE_WAIT_MS } from './runtime';
import type { FactComparisonTransport, FactComparisonSummary } from './fact-comparison';
import type { FiniteFactReceiveTransport, FiniteFactReceiveSummary } from './finite-receive';
import type { RuntimeNetworkTransport } from './runtime-outbox';
import type { FactCandidateSelectionOperation, FactReconciliationOperation } from '../core/sync/finite-receive-types';
import { fromHex } from '../core';
import { encodeFrame, U64_MAX } from '../core/sync/negentropy/codec';

/** A second operation waits in its lane while the first drains, and a queued cancel never starts it. */
async function queuedThenCancelled(operation: { result: Promise<unknown>; settled: Promise<void>; cancel(): void }): Promise<void> {
  let answered = false; void operation.result.then(() => { answered = true; }); await turn(); expect(answered).toBe(false);
  operation.cancel(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await operation.settled;
}
const cleanup: (() => Promise<unknown>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => {
  for (const release of unblock.splice(0)) release();
  for (const close of cleanup.splice(0).reverse()) await close().catch(() => {});
  vi.restoreAllMocks();
});
const permission = () => ({ discloseHeldFactIdsAndTimes: true, receiveMissingFactCiphertext: true } as const);
const eose = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
async function fixture() {
  // Poll actual operation work only after cold modules have loaded, as in the
  // comparison fixture; module I/O is outside this fixture's polling contract.
  await import('../core/sync/finite-receive'); await import('../core/sync/device-auth-sign'); await import('./finite-receive');
  const h = await runtimeOutboxFixture(cleanup), tab = h.tab(), session = await tab.open(), core = session.fathom();
  const result = deferred<FiniteFactReceiveSummary>(), physical = deferred<void>();
  unblock.push(() => { result.resolve(eose()); physical.resolve(); });
  const receive = vi.fn<FiniteFactReceiveTransport['receive']>(() => ({ result: result.promise, settled: physical.promise, cancel() { result.resolve(eose()); physical.resolve(); } }));
  const negentropy = vi.fn<FactComparisonTransport['negentropy']>((_scope, _initial, callbacks, signal) => {
    const result = Promise.resolve().then(async (): Promise<FactComparisonSummary> => {
      const frame = encodeFrame([{ bound: { time: U64_MAX, prefix: new Uint8Array() }, mode: 2, ids: [fromHex('ef'.repeat(32), 32)] }], 32768);
      expect(await callbacks.exchange(frame, signal)).toEqual({ kind: 'finished' });
      return { stop: { kind: 'finished', agreement: 'peer-reported' }, sentFrames: 1, receivedFrames: 1, binaryBytes: frame.length };
    });
    const settled = result.then(() => {}); void settled.catch(() => {});
    return { result, settled, cancel() {} };
  });
  h.setLoad(async attachment => { h.attachments.push(attachment); return { ...h.transport(), negentropy, receive }; });
  return { ...h, tab, session, core, negentropy, receive, result, physical,
    start: () => session.fetchMissingFacts(permission()),
    finish() { result.resolve(eose()); physical.resolve(); },
    signal: () => receive.mock.calls[0]![2],
  };
}

it.each(['hidden', 'offline'] as const)('refuses missing-facts work while %s and grants no automatic resume', async gate => {
  const h = await fixture(); h.tab.env.set(gate === 'hidden' ? { visible: false } : { online: false });
  const operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused' }); await operation.settled;
  h.tab.env.set({ visible: true, online: true }); await turn();
  expect(h.attachments).toEqual([]); expect(h.negentropy).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
});
it.each(['hidden', 'offline'] as const)('retires selected missing-facts receive on %s without automatic resume', async gate => {
  const h = await fixture(), operation = h.start(); await until(() => h.receive.mock.calls.length === 1);
  h.tab.env.set(gate === 'hidden' ? { visible: false } : { online: false });
  expect(h.signal().aborted).toBe(true); expect(await operation.result).toMatchObject({ kind: 'refused' }); await operation.settled;
  h.tab.env.set({ visible: true, online: true }); await turn();
  expect(h.negentropy).toHaveBeenCalledOnce(); expect(h.receive).toHaveBeenCalledOnce(); expect(h.session.fathom()).toBe(h.core);
});
it('retires selected receive when the accepted record changes and requires a new double permission', async () => {
  const h = await fixture(), operation = h.start(); await until(() => h.receive.mock.calls.length === 1);
  await h.mode(h.core, 2); expect(await operation.result).toMatchObject({ kind: 'refused' }); await operation.settled;
  expect(h.signal().aborted).toBe(true); await turn(); expect(h.receive).toHaveBeenCalledOnce();
  const fresh = h.start(); await fresh.result; await fresh.settled; expect(h.negentropy).toHaveBeenCalledTimes(2); expect(h.receive).toHaveBeenCalledTimes(2);
});
it('pins the accepted record before a delayed actual Core factory and refuses its replacement', async () => {
  const h = await fixture(), entered = deferred<void>(), body = deferred<void>(), open = h.core.openFiniteFactReceive.bind(h.core);
  unblock.push(() => body.resolve());
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => { entered.resolve(); await body.promise; return open(options); });
  const operation = h.start(); let result: unknown; void operation.result.then(value => { result = value; });
  await entered.promise; await h.mode(h.core, 2); body.resolve();
  await until(() => result !== undefined || h.negentropy.mock.calls.length !== 0);
  expect(h.negentropy).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
  expect(await operation.result).toMatchObject({ kind: 'refused' }); await operation.settled;
});
it.each(['before', 'after'] as const)('owns a delayed Core opening %s actual creation through cancellation', async position => {
  const h = await fixture(), entered = deferred<void>(), body = deferred<void>(), open = h.core.openFiniteFactReceive.bind(h.core);
  unblock.push(() => body.resolve()); let signal: AbortSignal | undefined;
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => {
    signal = options.signal;
    if (position === 'before') { entered.resolve(); await body.promise; return open(options); }
    const value = await open(options); entered.resolve(); await body.promise; return value;
  });
  const operation = h.start(); await entered.promise; operation.cancel(); let settled = false;
  void operation.settled.then(() => { settled = true; }); await turn();
  expect(signal?.aborted).toBe(true); expect(settled).toBe(false); expect(h.attachments).toEqual([]);
  await queuedThenCancelled(h.start());
  body.resolve(); await operation.settled; expect(h.receive).not.toHaveBeenCalled(); expect(h.core.writable).toBe(true);
});
it.each(['reconcile', 'select'] as const)('adopts and drains a late actual %s factory after cancellation', async phase => {
  const h = await fixture(), entered = deferred<void>(), body = deferred<void>(), open = h.core.openFiniteFactReceive.bind(h.core);
  unblock.push(() => body.resolve()); let late: FactReconciliationOperation | FactCandidateSelectionOperation | null = null;
  vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => {
    const opened = await open(options); if (opened.kind !== 'ready') return opened; const actual = opened.operation;
    return { kind: 'ready' as const, operation: { ...actual,
      async reconcile(options) {
        const value = await actual.reconcile(options);
        if (phase === 'reconcile' && value.kind === 'ready') { late = value.operation; entered.resolve(); await body.promise; }
        return value;
      },
      async select(ids) {
        const value = await actual.select(ids);
        if (phase === 'select' && value.kind === 'ready') { late = value.operation; entered.resolve(); await body.promise; }
        return value;
      },
    } };
  });
  const operation = h.start(); await entered.promise; operation.cancel(); let settled = false;
  void operation.settled.then(() => { settled = true; }); await turn(); expect(settled).toBe(false);
  await queuedThenCancelled(h.start()); expect(h.receive).not.toHaveBeenCalled();
  body.resolve(); await operation.settled;
  const actual = late as FactReconciliationOperation | FactCandidateSelectionOperation | null;
  expect(actual).not.toBeNull(); expect(actual!.signal.aborted).toBe(true); await actual!.settled;
  expect(h.receive).not.toHaveBeenCalled(); expect(h.core.writable).toBe(true);
});
it('keeps a delayed Core factory owned across bounded profile close and fresh profile intent', async () => {
  const h = await fixture(), entered = deferred<void>(), body = deferred<void>(), open = h.core.openFiniteFactReceive.bind(h.core);
  unblock.push(() => body.resolve()); vi.spyOn(h.core, 'openFiniteFactReceive').mockImplementation(async options => { entered.resolve(); await body.promise; return open(options); });
  const operation = h.start(); await entered.promise; operation.cancel(); const closing = h.tab.runtime.closeProfile();
  await turn(); await h.clock.advance(CLOSE_WAIT_MS); await closing; const dad = await h.tab.open('dad'); dad.requestOutbox();
  let settled = false; void operation.settled.then(() => { settled = true; }); await turn();
  expect(settled).toBe(false); expect(h.attachments).toHaveLength(0);
  const attached = deferred<void>();
  h.setLoad(async attachment => { h.attachments.push(attachment); attached.resolve(); return { ...h.transport(), negentropy: h.negentropy, receive: h.receive }; });
  body.resolve(); await operation.settled; await attached.promise; expect(h.attachments).toHaveLength(1);
  expect(h.negentropy).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled(); expect(dad.closed).toBe(false);
});
it('adopts a late transport and retains profile admission until its actual close finishes', async () => {
  const h = await fixture(), factory = deferred<RuntimeNetworkTransport>(), entered = deferred<void>(), body = deferred<void>(); let loads = 0;
  const firstLoad = deferred<void>(), nextLoad = deferred<void>(), fallback = h.transport(); unblock.push(() => { factory.resolve(fallback); body.resolve(); });
  h.setLoad(async () => { loads++; if (loads === 1) firstLoad.resolve(); else nextLoad.resolve(); return loads === 1 ? factory.promise : fallback; });
  const operation = h.start(); await firstLoad.promise; expect(loads).toBe(1); operation.cancel();
  const closing = h.tab.runtime.closeProfile(); await turn(); await h.clock.advance(CLOSE_WAIT_MS); await closing;
  const dad = await h.tab.open('dad'); dad.requestOutbox(); let settled = false; void operation.settled.then(() => { settled = true; });
  factory.resolve({ ...fallback, negentropy: h.negentropy, receive: h.receive, async close() { entered.resolve(); await body.promise; } });
  await entered.promise; await turn(); expect(settled).toBe(false); expect(loads).toBe(1); expect(h.negentropy).not.toHaveBeenCalled();
  body.resolve(); await operation.settled; await nextLoad.promise; expect(loads).toBe(2); expect(h.receive).not.toHaveBeenCalled();
});
it('retains both raw receive promises after cancellation and before releasing the origin', async () => {
  const h = await fixture(), result = deferred<FiniteFactReceiveSummary>(), physical = deferred<void>(), release = vi.fn(async () => {});
  unblock.push(() => { result.resolve(eose()); physical.resolve(); });
  const hold = h.locks.tryHold.bind(h.locks); vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => name === 'fathom-sync-network' ? { release } : hold(name));
  h.receive.mockImplementation(() => ({ result: result.promise, settled: physical.promise, cancel() {} }));
  const operation = h.start(); await until(() => h.receive.mock.calls.length === 1); operation.cancel(); let settled = false;
  void operation.settled.then(() => { settled = true; }); physical.resolve(); await turn();
  expect(settled).toBe(false); expect(release).not.toHaveBeenCalled(); await queuedThenCancelled(h.start());
  result.resolve(eose()); await operation.settled; expect(release).toHaveBeenCalledOnce();
});
it.each([false, undefined, 0, ''])('holds exact %j transport cleanup failure after selected receive', async failure => {
  const h = await fixture(), release = vi.fn(async () => {}), hold = h.locks.tryHold.bind(h.locks);
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => name === 'fathom-sync-network' ? { release } : hold(name));
  h.setRetire(async () => { throw failure; }); const operation = h.start(); await until(() => h.receive.mock.calls.length === 1); h.finish();
  expect(await operation.settled.then(() => ({ kind: 'resolved' }), cause => ({ kind: 'rejected', cause }))).toEqual({ kind: 'rejected', cause: failure });
  expect(release).not.toHaveBeenCalled(); expect(await h.start().result).toMatchObject({ reason: 'busy' });
  cleanup.push(async () => { await h.tab.runtime.closeProfile().catch(() => {}); });
});
it('holds exact false origin release failure after selected receive instead of admitting another operation', async () => {
  const h = await fixture(), release = vi.fn(async () => { throw false; }), hold = h.locks.tryHold.bind(h.locks);
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => name === 'fathom-sync-network' ? { release } : hold(name));
  const operation = h.start(); await until(() => h.receive.mock.calls.length === 1); h.finish();
  // The operation drains; the shared origin lock's release then fails and holds the lease for good.
  expect(await operation.settled.then(() => 'resolved', cause => cause)).toBe('resolved'); expect(release).toHaveBeenCalledOnce();
  expect(await h.observations.at(-1)!.then(() => 'resolved', cause => cause)).toBe(false);
  expect(await h.start().result).toMatchObject({ reason: 'busy' });
  cleanup.push(async () => { await h.tab.runtime.closeProfile().catch(() => {}); });
});
it.each(['current', 'env', 'clock', 'timers', 'load', 'acquireNetwork'] as const)('fences a %s getter that closes missing-facts admission', async key => {
  const h = await fixture(), slot = createRuntimeOutboxCoordinator(), dispatch = vi.fn(async () => key === 'acquireNetwork' ? { release() {} } : h.transport());
  const load = vi.fn(async () => ({ ...h.transport(), negentropy: h.negentropy, receive: h.receive })); let closing: Promise<void> | null = null;
  const ports: RuntimeOutboxLeasePorts = { current: () => h.core, clock: h.clock, timers: h.clock, env: h.tab.env, load };
  const lease = slot.lease(ports); cleanup.push(() => lease.close()); slot.select(lease);
  Object.defineProperty(ports, key, { get() { closing = lease.close(); return key === 'current' ? dispatch : key === 'env' ? h.tab.env : key === 'clock' || key === 'timers' ? h.clock : dispatch; } });
  const operation = lease.fetchMissing(permission()); expect(await operation.result).toMatchObject({ kind: 'refused' }); await operation.settled; await closing;
  expect(dispatch).not.toHaveBeenCalled(); expect(load).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
});
it('returns unavailable from retained receive AUTH after cancellation without reading request getters or signing', async () => {
  const h = await fixture(), operation = h.start(); await until(() => h.receive.mock.calls.length === 1);
  const callbacks = h.receive.mock.calls[0]![1], sign = vi.spyOn(h.core, 'authenticateRelay'); operation.cancel(); await operation.settled;
  expect(await callbacks.authenticate('late receive AUTH', new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'closed' });
  const read = vi.fn(() => { expect.fail('retired metadata request getter read'); });
  const request = Object.defineProperties({}, { endpoint: { get: read }, challenge: { get: read } }) as { endpoint: string; challenge: string };
  expect(await h.attachments[0]!.authenticate(request, new AbortController().signal)).toEqual({ kind: 'unavailable', reason: 'cancelled' });
  expect(read).not.toHaveBeenCalled(); expect(sign).not.toHaveBeenCalled();
});
it('uses the actual Core device credential for selected AUTH without rereading profile keys', async () => {
  const h = await fixture(), operation = h.start(); await until(() => h.receive.mock.calls.length === 1);
  const reads = vi.spyOn(h.keys.mum, 'get').mockImplementation(async () => { expect.fail('selected AUTH reread profile keys'); });
  const sign = vi.spyOn(h.core, 'authenticateRelay');
  const auth = await h.receive.mock.calls[0]![1].authenticate('actual Core selected receive', new AbortController().signal);
  expect(auth.kind).toBe('signed'); expect(reads).not.toHaveBeenCalled(); expect(sign).toHaveBeenCalledOnce();
  operation.cancel(); await operation.settled; expect(h.sends).toEqual([]);
});
