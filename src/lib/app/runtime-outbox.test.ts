import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, deferred, turn, until, RELAY } from '../../../test/fixtures/runtime-outbox';
import { inProcessLocks, type Held } from '../core';
import type { FiniteFactQuery } from '../core/sync/finite-receive-types';
import { createRuntimeOutboxCoordinator, type LiveLane, type LiveLanePorts, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import { resumeRuntimeOutbox, retireRuntimeOutbox } from './runtime';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from './finite-receive';
import type { OutboxTransportAttachment } from './outbox-driver';

/** Stands in for the publish lane's part of the weekly repair in the one test that sets it; everything else is the real lane. */
const publishLane = vi.hoisted(() => ({ repairLocks: null as ((answered: Set<string>) => Promise<boolean>) | null }));
vi.mock('./session-outbox-lifecycle', async (original) => {
  const actual = await original<typeof import('./session-outbox-lifecycle')>();
  return { ...actual, createSessionOutboxLifecycle(ports: Parameters<typeof actual.createSessionOutboxLifecycle>[0]) {
    const owner = actual.createSessionOutboxLifecycle(ports);
    return { ...owner, repairLocks: (answered: Set<string>) => publishLane.repairLocks ? publishLane.repairLocks(answered) : owner.repairLocks(answered) };
  } };
});

const cleanup: (() => Promise<unknown>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); vi.restoreAllMocks(); });
const summary = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });

/** A real Core with its Runtime's own lanes stopped, driven by a separate coordinator with controlled transports. */
async function lanes(mode: 1 | 2 = 2) {
  await import('./finite-receive'); await import('../core/sync/finite-receive');
  const h = await runtimeOutboxFixture(cleanup, mode, { automatic: true }), t = h.tab(), session = await t.open(); await retireRuntimeOutbox(t.runtime);
  const core = session.fathom(), loads: { attachment: OutboxTransportAttachment; closed: boolean }[] = [];
  const receives: { query: FiniteFactQuery; callbacks: FiniteFactReceiveCallbacks; signal: AbortSignal; finish(): void }[] = [];
  const load = vi.fn(async (attachment: OutboxTransportAttachment) => {
    const entry = { attachment, closed: false }; loads.push(entry);
    return { ...h.transport(), async close() { entry.closed = true; },
      receive(query: FiniteFactQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) {
        const result = deferred<FiniteFactReceiveSummary>(), settled = deferred<void>();
        const finish = () => { result.resolve(summary()); settled.resolve(); };
        receives.push({ query, callbacks, signal, finish }); unblock.push(finish);
        return { result: result.promise, settled: settled.promise, cancel: finish };
      } };
  });
  const coordinator = createRuntimeOutboxCoordinator();
  const make = (ports: Partial<RuntimeOutboxLeasePorts> = {}) => {
    const lease = coordinator.lease({ current: () => core, clock: h.clock, timers: h.clock, env: t.env, load, automatic: true, ...ports });
    cleanup.push(() => lease.close()); return lease;
  };
  return { h, t, session, core, coordinator, make, load, loads, receives };
}
const sent = (h: Awaited<ReturnType<typeof runtimeOutboxFixture>>, id: string) => h.sends.some(send => send.input.payload.kind === 'event' && send.input.payload.eventId === id);

it('starts the publish lane on its own when a writable mode-2 lease is selected', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease);
  await until(() => x.loads.length === 1); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
  const event = await x.h.save(x.session); await until(() => sent(x.h, event.id));
});
it('retries a held publish on Sync now while the publish lane is already running', async () => {
  const x = await lanes(), lease = x.make();
  x.h.setSend(async () => ({ kind: 'unavailable', reason: 'authorization-unavailable' }));
  x.coordinator.select(lease);
  await until(() => x.loads.length === 1);
  const event = await x.h.save(x.session);
  const attempts = () => x.h.sends.filter(({ input }) => input.payload.kind === 'event' && input.payload.eventId === event.id).length;
  await until(() => attempts() === 1);
  await turn();

  x.h.setSend(async () => ({ kind: 'accepted' }));
  lease.changed();
  await turn();
  expect(attempts()).toBe(1);
  lease.request();
  await until(() => attempts() === 2);
  expect(x.loads).toHaveLength(1);
});
it('a removal raises the keys-waiting line at once and the worse answer stays (04 §6)', async () => {
  const x = await lanes(), lease = x.make(), seen: (string | null)[] = [];
  lease.subscribe(status => { seen.push(status.keysWaiting); });
  lease.raiseKeysWaiting('catching-up'); expect(lease.state().keysWaiting).toBe('catching-up'); expect(seen.at(-1)).toBe('catching-up');
  lease.raiseKeysWaiting('cannot-send'); lease.raiseKeysWaiting('catching-up'); expect(lease.state().keysWaiting).toBe('cannot-send');
});
it('a removal raises its own line over a store that was too large already, so that what the removed device can read is said at once (04 §6)', async () => {
  const x = await lanes(), lease = x.make();
  lease.raiseKeysWaiting('too-large'); lease.raiseKeysWaiting('cannot-send'); expect(lease.state().keysWaiting).toBe('cannot-send');
});
it('does not start in mode 1 and starts when the accepted record changes to mode 2', async () => {
  const x = await lanes(1), lease = x.make(); x.coordinator.select(lease);
  await turn(); expect(x.load).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'off' });
  await x.h.mode(x.core, 2); lease.changed(); await until(() => x.loads.length === 1); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('2 -> 1: in mode 1 runs only the publish lane, for the farewell this device still owes, and stops once it is done (spec 05 §1)', async () => {
  const x = await lanes(2);
  let owed = true;
  const done = vi.fn((value: boolean) => { if (value) owed = false; });
  const live = vi.fn((): LiveLane => ({ start() {}, changed() {}, close: async () => {} }));
  const lease = x.make({ live, farewell: { wanted: () => owed, done } }); x.coordinator.select(lease);
  await until(() => x.loads.length === 1); expect(lease.state()).toMatchObject({ publish: 'on' });
  await x.h.mode(x.core, 1); lease.changed();
  // The live lane never runs in mode 1; the publish lane does, for the farewell.
  await until(() => lease.state().live === 'off'); expect(lease.state()).toMatchObject({ publish: 'on' });
  owed = false; lease.changed();
  await until(() => x.loads.every(entry => entry.closed) && lease.state().network === 'off'); expect(lease.state()).toMatchObject({ publish: 'off' });
  // Without a farewell owed, mode 1 starts nothing.
  const quiet = await lanes(1), idle = quiet.make({ farewell: { wanted: () => false, done } }); quiet.coordinator.select(idle);
  await turn(); expect(quiet.load).not.toHaveBeenCalled();
});
it('does not start for a read-only tab', async () => {
  const x = await lanes(), other = await x.h.tab().open('mum'), readOnly = other.fathom(); expect(readOnly.writable).toBe(false);
  const lease = x.make({ current: () => readOnly }); x.coordinator.select(lease); await turn();
  expect(x.load).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'off' });
});
it('runs a receive on the ingress lane while the publish lane keeps running', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const op = lease.receive(); await until(() => x.receives.length === 1);
  expect(x.receives[0]!.query).toMatchObject({ endpoint: RELAY }); expect(lease.state()).toMatchObject({ ingress: 'running' });
  expect(x.loads[0]!.closed).toBe(false);
  // The publish lane still sends while the receive is open.
  const event = await x.h.save(x.session); await until(() => sent(x.h, event.id));
  x.receives[0]!.finish(); expect(await op.result).toMatchObject({ kind: 'finished' }); await op.settled;
  expect(x.loads[1]!.closed).toBe(true); expect(x.loads[0]!.closed).toBe(false); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('queues a second ingress operation until the first settles, and a queued cancel never starts', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const first = lease.receive(), second = lease.receive(), third = lease.receive(); await until(() => x.receives.length === 1);
  await turn(); expect(x.receives).toHaveLength(1); expect(lease.state()).toMatchObject({ ingress: 'running' });
  third.cancel(); expect(await third.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await third.settled;
  x.receives[0]!.finish(); expect(await first.result).toMatchObject({ kind: 'finished' });
  await until(() => x.receives.length === 2); x.receives[1]!.finish(); expect(await second.result).toMatchObject({ kind: 'finished' }); await second.settled;
  await turn(); expect(x.receives).toHaveLength(2);
});
it.each([['hidden', { visible: false }, { visible: true }], ['offline', { online: false }, { online: true }]] as const)('pauses every network lane while %s and resumes on its own', async (_name, pause, resume) => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const op = lease.receive(); await until(() => x.receives.length === 1);
  x.t.env.set(pause); await until(() => x.loads.every(entry => entry.closed));
  expect(await op.result).toMatchObject({ kind: 'refused' }); await op.settled; await turn(); expect(lease.state()).toMatchObject({ network: 'waiting' });
  x.t.env.set(resume); await until(() => x.loads.length === 3); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('closing the lease stops every lane and joins their physical close', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const op = lease.receive(), queued = lease.receive(); await until(() => x.receives.length === 1);
  await lease.close(); expect(x.loads.every(entry => entry.closed)).toBe(true);
  expect(await op.result).toMatchObject({ kind: 'refused' }); expect(await queued.result).toMatchObject({ kind: 'refused', reason: 'cancelled' });
  expect(lease.state()).toMatchObject({ network: 'off' }); expect(x.receives).toHaveLength(1);
});
it('private setup retirement stops every lane until resumed, then publishing restarts on its own', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const op = lease.receive(); await until(() => x.receives.length === 1);
  await x.coordinator.stop(); expect(x.loads.every(entry => entry.closed)).toBe(true); expect(await op.result).toMatchObject({ kind: 'refused' });
  lease.changed(); x.t.env.emit('focus'); await turn(); expect(x.loads).toHaveLength(2); expect(lease.state()).toMatchObject({ network: 'off' });
  expect(await lease.receive().result).toMatchObject({ kind: 'refused', reason: 'closed' });
  x.coordinator.resume(); await until(() => x.loads.length === 3); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('a Settings stop halts publishing until the next request, without stopping a running receive', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const op = lease.receive(); await until(() => x.receives.length === 1);
  await lease.stop(); expect(x.loads[0]!.closed).toBe(true); expect(x.receives[0]!.signal.aborted).toBe(false);
  lease.changed(); await turn(); expect(x.loads).toHaveLength(2);
  x.receives[0]!.finish(); await op.settled; await turn(); expect(lease.state()).toMatchObject({ network: 'off' });
  lease.request(); await until(() => x.loads.length === 3); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('waits while another owner holds the origin lock and starts when it is freed', async () => {
  const x = await lanes(), locks = inProcessLocks(), other = (await locks.tryHold('fathom-sync-network'))!;
  const lease = x.make({ acquireNetwork: () => locks.tryHold('fathom-sync-network'), holdNetwork: signal => locks.hold!('fathom-sync-network', signal) });
  x.coordinator.select(lease); await until(() => lease.state().network === 'busy'); await turn(); expect(x.load).not.toHaveBeenCalled();
  await other.release(); await until(() => x.loads.length === 1); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
  expect(await locks.tryHold('fathom-sync-network')).toBeNull();
  await lease.close(); const free = await locks.tryHold('fathom-sync-network'); expect(free).not.toBeNull(); await free!.release();
});
it('stops waiting for a busy lock while hidden and waits again when visible', async () => {
  const x = await lanes(), locks = inProcessLocks(), other = (await locks.tryHold('fathom-sync-network'))!;
  const waits: AbortSignal[] = [];
  const lease = x.make({ acquireNetwork: () => locks.tryHold('fathom-sync-network'), holdNetwork: signal => { waits.push(signal); return locks.hold!('fathom-sync-network', signal); } });
  x.coordinator.select(lease); await until(() => waits.length === 1);
  x.t.env.set({ visible: false }); await until(() => waits[0]!.aborted); expect(lease.state()).toMatchObject({ network: 'waiting' });
  await other.release(); await turn(); expect(x.load).not.toHaveBeenCalled();
  x.t.env.set({ visible: true }); await until(() => x.loads.length === 1);
});
it('without a queued lock hold retries a busy lease on the next trigger', async () => {
  const x = await lanes(); let busy = true;
  const acquire = vi.fn(async (): Promise<Held | null> => busy ? null : { release() {} });
  const lease = x.make({ acquireNetwork: acquire }); x.coordinator.select(lease); await until(() => lease.state().network === 'busy');
  busy = false; await turn(); expect(x.load).not.toHaveBeenCalled();
  x.t.env.emit('focus'); await until(() => x.loads.length === 1);
});
it('a new lease waits for the old lease\'s lanes to retire physically before starting', async () => {
  const x = await lanes(), body = deferred<void>(), entered = deferred<void>(); unblock.push(() => body.resolve());
  const first = x.make({ load: async attachment => { x.loads.push({ attachment, closed: false }); return { ...x.h.transport(), async close() { entered.resolve(); await body.promise; } }; } });
  x.coordinator.select(first); await until(() => x.loads.length === 1);
  const second = x.make(); x.coordinator.select(second); await entered.promise; await turn();
  expect(first.state()).toMatchObject({ network: 'stopping' }); expect(second.state()).toMatchObject({ network: 'waiting' }); expect(x.loads).toHaveLength(1);
  body.resolve(); await until(() => x.loads.length === 2); expect(second.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('holds the exact falsy cleanup cause and grants no later work', async () => {
  const x = await lanes(), failures: unknown[] = [];
  const lease = x.make({ onError: error => failures.push(error), load: async attachment => { x.loads.push({ attachment, closed: false }); return { ...x.h.transport(), async close() { throw false; } }; } });
  x.coordinator.select(lease); await until(() => x.loads.length === 1);
  expect(await lease.stop().then(() => 'wrong', error => error)).toBe(false); expect(lease.state()).toMatchObject({ network: 'held' }); expect(failures).toContain(false);
  lease.request(); await turn(); expect(x.loads).toHaveLength(1); expect(x.core.writable).toBe(true);
  expect(await lease.close().then(() => 'wrong', error => error)).toBe(false);
});

// The actual Runtime composition: automatic start, record flip, writer only and private setup.
it('the Runtime starts publishing on open in mode 2 and not in mode 1', async () => {
  const two = await runtimeOutboxFixture(cleanup, 2, { automatic: true }), session = await two.tab().open(); await until(() => two.attachments.length === 1);
  const event = await two.save(session); await until(() => sent(two, event.id));
  const one = await runtimeOutboxFixture(cleanup, 1, { automatic: true }); await one.tab().open(); await turn(); expect(one.attachments).toEqual([]);
});
it('the Runtime starts publishing when the accepted record flips to mode 2', async () => {
  const h = await runtimeOutboxFixture(cleanup, 1, { automatic: true }), session = await h.tab().open(); await turn(); expect(h.attachments).toEqual([]);
  await h.mode(session.fathom(), 2); await until(() => h.attachments.length === 1);
  const event = await h.save(session); await until(() => sent(h, event.id));
});
it('a read-only tab of the Runtime never opens the network', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true }), writer = await h.tab().open(); await until(() => h.attachments.length === 1);
  const reader = await h.tab().open('mum'); expect(reader.fathom().writable).toBe(false); await writer.stopOutbox(); await turn();
  expect(h.attachments).toHaveLength(1);
});
it('the Runtime restarts publishing on its own after private setup resumes it', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true }), t = h.tab(), session = await t.open(); await until(() => h.attachments.length === 1);
  await retireRuntimeOutbox(t.runtime); session.requestOutbox(); await turn(); expect(h.attachments).toHaveLength(1);
  resumeRuntimeOutbox(t.runtime); await until(() => h.attachments.length === 2); expect(session.fathom().writable).toBe(true);
});
it('a lease that is not automatic publishes only after an explicit request', async () => {
  const x = await lanes(), lease = x.make({ automatic: false }); x.coordinator.select(lease); await turn();
  expect(x.load).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'off' });
  lease.request(); await until(() => x.loads.length === 1); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});

// Review fixes and the lanes' final shape (M4 task 4a).
it('two leases waiting for the lock queue once each and the first keeps it once granted', async () => {
  const x = await lanes(), locks = inProcessLocks(), other = (await locks.tryHold('fathom-sync-network'))!;
  const holds = vi.fn((signal: AbortSignal) => locks.hold!('fathom-sync-network', signal)), tries = vi.fn(() => locks.tryHold('fathom-sync-network'));
  const lease = x.make({ acquireNetwork: tries, holdNetwork: holds }); x.coordinator.select(lease);
  await until(() => holds.mock.calls.length === 1); await other.release(); await until(() => x.loads.length === 1);
  expect(holds).toHaveBeenCalledTimes(1); expect(tries).toHaveBeenCalledTimes(1); expect(lease.state()).toMatchObject({ network: 'running' });
});
it('uncertain cleanup settles every queued and waiting operation with a refusal', async () => {
  const x = await lanes(), failures: unknown[] = [];
  const lease = x.make({ onError: error => failures.push(error), automatic: false, load: async attachment => {
    const entry = { attachment, closed: false }; x.loads.push(entry);
    return { ...x.h.transport(), async close() { entry.closed = true; throw false; },
      receive(_query: FiniteFactQuery, _callbacks: FiniteFactReceiveCallbacks, _signal: AbortSignal) {
        const result = deferred<FiniteFactReceiveSummary>(), settled = deferred<void>(); const finish = () => { result.resolve(summary()); settled.resolve(); };
        x.receives.push({ query: _query, callbacks: _callbacks, signal: _signal, finish }); unblock.push(finish); return { result: result.promise, settled: settled.promise, cancel: finish };
      } };
  } });
  x.coordinator.select(lease);
  const first = lease.receive(), queued = lease.receive(), media = lease.repairMedia({ discloseHeldFactIdsAndTimes: true } as never);
  await until(() => x.receives.length === 1);
  x.receives[0]!.finish(); await first.result;
  expect(await queued.result).toMatchObject({ kind: 'refused' }); expect(await media.result).toMatchObject({ kind: 'refused' });
  await Promise.allSettled([first.settled, queued.settled, media.settled]);
  expect(lease.state()).toMatchObject({ network: 'held' }); expect(failures).toContain(false); expect(x.receives).toHaveLength(1);
});
it('the lock stays held while ingress holds it after the publish lane stops', async () => {
  const x = await lanes(), locks = inProcessLocks();
  const lease = x.make({ acquireNetwork: () => locks.tryHold('fathom-sync-network') }); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const op = lease.receive(); await until(() => x.receives.length === 1);
  await lease.stop(); expect(x.loads[0]!.closed).toBe(true); expect(await locks.tryHold('fathom-sync-network')).toBeNull();
  expect(lease.state()).toMatchObject({ network: 'running', publish: 'stopped', ingress: 'running' });
  x.receives[0]!.finish(); await op.settled; await until(async () => { const free = await locks.tryHold('fathom-sync-network'); if (free) await free.release(); return !!free; });
});
it('a Sync now during a retiring stop takes effect once the stop has finished', async () => {
  const x = await lanes(), body = deferred<void>(); unblock.push(() => body.resolve());
  const lease = x.make({ load: async attachment => { const entry = { attachment, closed: false }; x.loads.push(entry); return { ...x.h.transport(), async close() { await body.promise; entry.closed = true; } }; } });
  x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const stopped = lease.stop(); await turn(); lease.request(); expect(lease.state()).toMatchObject({ network: 'stopping' });
  body.resolve(); await stopped; await until(() => x.loads.length === 2); expect(lease.state()).toMatchObject({ network: 'running', publish: 'on' });
});
it('a stop on an unselected lease neither reads its providers nor touches the selected lease\'s owners', async () => {
  const x = await lanes(), current = vi.fn(() => x.core), idle = x.make({ current, automatic: false }), lease = x.make(); x.coordinator.select(lease);
  await until(() => x.loads.length === 1); const op = lease.receive(); await until(() => x.receives.length === 1);
  await idle.stop(); expect(current).not.toHaveBeenCalled(); expect(x.loads.some(entry => entry.closed)).toBe(false); expect(x.receives[0]!.signal.aborted).toBe(false);
  x.receives[0]!.finish(); await op.settled;
});
it('an idle non-automatic lease stops without reading providers', async () => {
  const x = await lanes(), current = vi.fn(() => x.core), lease = x.make({ current, automatic: false }); x.coordinator.select(lease); await turn();
  current.mockClear(); await lease.stop(); expect(current).not.toHaveBeenCalled(); expect(lease.state()).toMatchObject({ network: 'off', publish: 'stopped' });
});
it('an observer that closes or stops the lease during admission refuses the operation without starting it', async () => {
  for (const action of ['close', 'stop'] as const) {
    const x = await lanes(); let lease!: ReturnType<typeof x.make>;
    lease = x.make({ automatic: false, observe: () => { void lease[action](); } }); x.coordinator.select(lease);
    const op = lease.receive();
    if (action === 'close') { expect(await op.result).toMatchObject({ kind: 'refused' }); await op.settled; expect(x.receives).toHaveLength(0); }
    // A stop holds only publishing: the admitted receive still runs.
    else { await until(() => x.receives.length === 1); x.receives[0]!.finish(); expect(await op.result).toMatchObject({ kind: 'finished' }); await op.settled; }
  }
});

describe('live lane', () => {
  function body() {
    const made: { ports: LiveLanePorts; started: number; changed: number; closed: boolean }[] = [];
    const live = vi.fn((ports: LiveLanePorts): LiveLane => { const entry = { ports, started: 0, changed: 0, closed: false }; made.push(entry);
      return { start() { entry.started++; }, changed() { entry.changed++; }, async close() { entry.closed = true; } }; });
    return { made, live };
  }
  it('runs a standing owner beside publishing, keeps it through a Settings stop and closes it with the lease', async () => {
    const x = await lanes(), b = body(), lease = x.make({ live: b.live }); x.coordinator.select(lease);
    await until(() => b.made.length === 1); expect(b.made[0]!.started).toBe(1); expect(lease.state()).toMatchObject({ live: 'on', publish: 'on' });
    await lease.stop(); expect(b.made[0]!.closed).toBe(false); expect(lease.state()).toMatchObject({ live: 'on', publish: 'stopped', network: 'running' });
    const held = await b.made[0]!.ports.acquireNetwork(); held.release();
    await lease.close(); expect(b.made[0]!.closed).toBe(true); expect(lease.state()).toMatchObject({ live: 'off' });
  });
  it('closes while hidden or offline and starts afresh on resume; a record change reaches the running body', async () => {
    const x = await lanes(), b = body(), lease = x.make({ live: b.live }); x.coordinator.select(lease); await until(() => b.made.length === 1);
    const before = b.made[0]!.changed; lease.changed(); expect(b.made[0]!.changed).toBeGreaterThan(before);
    x.t.env.set({ visible: false }); await until(() => b.made[0]!.closed); x.t.env.set({ visible: true }); await until(() => b.made.length === 2);
    x.t.env.set({ online: false }); await until(() => b.made[1]!.closed); x.t.env.set({ online: true }); await until(() => b.made.length === 3);
    expect(b.made[2]!.started).toBe(1);
  });
  it('stops in private setup and in mode 1, and its synced() note reaches the status', async () => {
    const x = await lanes(), b = body(), lease = x.make({ live: b.live }); x.coordinator.select(lease); await until(() => b.made.length === 1);
    b.made[0]!.ports.synced(); expect(lease.state().lastSyncAtSec).toBe(x.h.clock.nowSeconds());
    await x.coordinator.stop(); expect(b.made[0]!.closed).toBe(true); x.coordinator.resume(); await until(() => b.made.length === 2);
    await x.h.mode(x.core, 1); lease.changed(); await until(() => b.made[1]!.closed); await turn(); expect(b.made).toHaveLength(2);
  });
});
it('a poisoned sync pool shows as held with a blocker and the next Sync now starts a fresh pool', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  x.loads[0]!.attachment.poisoned!(); await until(() => x.loads[0]!.closed);
  expect(lease.state()).toMatchObject({ network: 'held', poolFailed: true, publish: 'on' });
  await turn(); expect(x.loads).toHaveLength(1);
  lease.request(); await until(() => x.loads.length === 2);
  expect(lease.state()).toMatchObject({ network: 'running', poolFailed: false });
  const event = await x.h.save(x.session); await until(() => sent(x.h, event.id));
});
it('the live body reports per-relay state and catch-up to the panel, Sync now nudges it, and repair waits for a catch-up', async () => {
  const x = await lanes(); let body!: LiveLanePorts; const nudge = vi.fn(), changed = vi.fn();
  const lease = x.make({ device: 'ee'.repeat(32), live(ports) { body = ports; return { start() {}, changed, nudge, close: async () => {} }; } });
  x.coordinator.select(lease); await until(() => !!body); expect(body.device).toBe('ee'.repeat(32));
  lease.repairIfDue(); await turn(); expect(lease.state()).toMatchObject({ ingress: 'idle', lastCatchUpAtSec: null });
  body.relays(new Map([[RELAY, 'connected']])); body.caughtUp(false, 1); expect(lease.state()).toMatchObject({ relays: [{ endpoint: RELAY, state: 'connected' }], lastCatchUpAtSec: null });
  body.caughtUp(true, 1); expect(lease.state().lastCatchUpAtSec).toBe(x.h.clock.nowSeconds());
  lease.request(); expect(nudge).toHaveBeenCalledOnce();
  // Spec 05 §6 (task 12a): per relay, when catch-up last finished reading it and whether it is paged; a pass that did not finish keeps the last time, and a
  // relay that left the configuration is dropped.
  const OTHER = 'wss://other.example';
  body.checked!(RELAY, { checkedAtSec: 100, paged: true }, [RELAY, OTHER]); body.checked!(OTHER, { checkedAtSec: 90, paged: false }, [RELAY, OTHER]);
  expect(lease.state().checks).toEqual([{ endpoint: RELAY, checkedAtSec: 100, paged: true }, { endpoint: OTHER, checkedAtSec: 90, paged: false }]);
  body.checked!(RELAY, { checkedAtSec: null, paged: true }, [RELAY]);
  expect(lease.state().checks).toEqual([{ endpoint: RELAY, checkedAtSec: 100, paged: true }]);
  // One that passes on no notices of removals is named as long as it doesn't (04 §5).
  body.checked!(RELAY, { checkedAtSec: null, paged: true, noNotices: true }, [RELAY]); expect(lease.state().checks).toEqual([{ endpoint: RELAY, checkedAtSec: 100, paged: true, noNotices: true }]);
  body.checked!(RELAY, { checkedAtSec: null, paged: true }, [RELAY]); expect(lease.state().checks).toEqual([{ endpoint: RELAY, checkedAtSec: 100, paged: true }]);
});
it('a poisoned pool keeps the network lock until it recovers into a fresh pool, which keeps holding it; closing the lease releases it', async () => {
  const x = await lanes(), release = vi.fn(), acquire = vi.fn(async (): Promise<Held> => ({ release }));
  const lease = x.make({ acquireNetwork: acquire }); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  x.loads[0]!.attachment.poisoned!(); await until(() => x.loads[0]!.closed); await turn();
  // The failed Worker may still have sockets: no other tab may take the lock meanwhile.
  expect(lease.state()).toMatchObject({ network: 'held', poolFailed: true }); expect(release).not.toHaveBeenCalled();
  lease.request(); await until(() => x.loads.length === 2); await turn();
  expect(lease.state()).toMatchObject({ network: 'running', poolFailed: false }); expect(acquire).toHaveBeenCalledOnce(); expect(release).not.toHaveBeenCalled();
  await lease.close(); expect(release).toHaveBeenCalledOnce();
});
it('an explicit receive started while another holder (a live batch) has the Core\'s receive waits for it instead of being refused busy', async () => {
  const x = await lanes(), lease = x.make(); x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const holder = await x.core.openFiniteFactReceive({}); expect(holder.kind).toBe('ready');
  const op = lease.receive(); let answered = false; void op.result.then(() => { answered = true; });
  for (let i = 0; i < 4; i++) { await x.h.clock.advance(250); await turn(); }
  expect(answered).toBe(false); expect(x.receives).toHaveLength(0); expect(lease.state()).toMatchObject({ ingress: 'running' });
  if (holder.kind === 'ready') holder.operation.cancel();
  for (let i = 0; i < 20 && !x.receives.length; i++) { await x.h.clock.advance(250); await turn(); }
  await until(() => x.receives.length === 1); x.receives[0]!.finish();
  expect(await op.result).toMatchObject({ kind: 'finished' }); await op.settled;
});
it('the weekly repair asks the publish lane to offer root locks again, every seven days once done and each round until then (spec 05 §6)', async () => {
  const asked: Set<string>[] = []; let answer: (all: boolean) => void = () => {};
  publishLane.repairLocks = answered => { asked.push(answered); return new Promise<boolean>(resolve => { answer = resolve; }); };
  cleanup.push(async () => { publishLane.repairLocks = null; });
  const x = await lanes(); let body!: LiveLanePorts;
  const lease = x.make({ device: 'ee'.repeat(32), live(ports) { body = ports; return { start() {}, changed() {}, close: async () => {} }; } });
  x.coordinator.select(lease); await until(() => !!body && x.loads.length === 1);
  // The same round starts the fact repair, which this transport cannot carry: it would fail and stop every lane. It waits for the Core's receive instead.
  const holder = await x.core.openFiniteFactReceive({}); expect(holder.kind).toBe('ready');
  cleanup.push(async () => { if (holder.kind === 'ready') holder.operation.cancel(); });
  lease.repairIfDue(); expect(asked).toHaveLength(0);
  body.caughtUp(true, 1); lease.repairIfDue(); lease.repairIfDue(); expect(asked).toHaveLength(1);
  // The lane stopped first: due again, going on from what was answered.
  answer(false); await until(() => { lease.repairIfDue(); return asked.length === 2; }); expect(asked[1]).toBe(asked[0]);
  answer(true); for (let i = 0; i < 20; i++) { await turn(); lease.repairIfDue(); } expect(asked).toHaveLength(2);
  const now = x.h.clock.nowSeconds(); vi.spyOn(x.h.clock, 'nowSeconds').mockReturnValue(now + 7 * 24 * 3600 - 1); lease.repairIfDue(); expect(asked).toHaveLength(2);
  vi.mocked(x.h.clock.nowSeconds).mockReturnValue(now + 7 * 24 * 3600); lease.repairIfDue(); expect(asked).toHaveLength(3); answer(true); await turn();
  vi.mocked(x.h.clock.nowSeconds).mockRestore();
});

it('a weekly repair that never ran (cancelled by hide) stays due, so the next round repairs again', async () => {
  await import('./runtime-fact-repair'); const x = await lanes(); let body!: LiveLanePorts;
  const lease = x.make({ device: 'ee'.repeat(32), live(ports) { body = ports; return { start() {}, changed() {}, close: async () => {} }; } });
  x.coordinator.select(lease); await until(() => !!body);
  // Hold the Core's receive so the repair is still waiting for it when the page hides.
  const holder = await x.core.openFiniteFactReceive({}); expect(holder.kind).toBe('ready');
  const open = vi.spyOn(x.core, 'openFiniteFactReceive');
  body.caughtUp(true, 1); const first = body; lease.repairIfDue(); expect(lease.state().ingress).not.toBe('idle');
  // The repair reached the Core's receive and waits for it (not refused busy).
  await until(() => open.mock.calls.length > 0); await x.h.clock.advance(250); await turn(); expect(lease.state().ingress).toBe('running');
  x.t.env.set({ visible: false }); await until(() => lease.state().ingress === 'idle');
  if (holder.kind === 'ready') holder.operation.cancel();
  x.t.env.set({ visible: true }); await until(() => body !== first); body.caughtUp(true, 1);
  // The next scheduler round, once the cancelled repair has physically retired, queues it again.
  await until(() => { lease.repairIfDue(); return lease.state().ingress !== 'idle'; });
});

it('a weekly repair that never reached a relay (every connection taken) is due again next round; an answer or a failure there waits the seven days', async () => {
  await import('./runtime-fact-repair'); const x = await lanes(), FIFTH = 'wss://fifth.example'; let body!: LiveLanePorts, taken = true;
  await x.h.relays(x.core, [RELAY, FIFTH]);
  const compared: string[] = [];
  const load = async () => ({ ...x.h.transport(), negentropy(scope: { endpoint: string }) {
    compared.push(scope.endpoint);
    const stop = scope.endpoint === RELAY ? { kind: 'error' as const, code: 'connection' as const } : taken ? { kind: 'unavailable' as const, reason: 'busy' as const } : { kind: 'refused' as const, reason: 'other' as const };
    return { result: Promise.resolve({ stop, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 }), settled: Promise.resolve(), cancel() {} };
  } });
  const lease = x.make({ load, device: 'ee'.repeat(32), live(ports) { body = ports; return { start() {}, changed() {}, close: async () => {} }; } });
  x.coordinator.select(lease); await until(() => !!body); body.caughtUp(true, 2);
  const round = async () => { lease.repairIfDue(); for (let i = 0; i < 20; i++) await turn(); await until(() => lease.state().ingress === 'idle'); };
  await round(); expect(compared).toEqual([FIFTH, RELAY]);
  taken = false; await round(); expect(compared).toEqual([FIFTH, RELAY, FIFTH, RELAY]);
  await round(); expect(compared).toHaveLength(4);
  const now = x.h.clock.nowSeconds(); vi.spyOn(x.h.clock, 'nowSeconds').mockReturnValue(now + 7 * 24 * 3600); await round(); expect(compared).toHaveLength(6);
  vi.mocked(x.h.clock.nowSeconds).mockRestore();
});

it('sending stopped and asked for again keeps the wait a relay asked for, unless the app was away meanwhile (spec 05 §5)', async () => {
  const x = await lanes(), lease = x.make(); x.h.setSend(async () => ({ kind: 'refused', note: 'rate-limited: slow down' }));
  x.coordinator.select(lease); await until(() => x.loads.length === 1);
  const event = await x.h.save(x.session), attempts = () => x.h.sends.filter(({ input }) => input.payload.kind === 'event' && input.payload.eventId === event.id).length;
  await until(() => attempts() === 1); for (let i = 0; i < 5; i++) await turn();
  await lease.stop(); lease.request(); await until(() => x.loads.length === 2); for (let i = 0; i < 20; i++) await turn();
  expect(attempts()).toBe(1);
  // Nothing sends while the app goes away and comes back, and the return counts all the same.
  await lease.stop(); x.t.env.set({ visible: false }); x.t.env.set({ visible: true });
  lease.request(); await until(() => attempts() === 2);
});

it('the publish lane hands the transport\'s Blossom delete to the removal half, so a queued blob removal reaches the media server (spec 05 §7)', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true });
  const hash = 'ab'.repeat(32), deleteBlob = vi.fn(async () => ({ kind: 'accepted' as const }));
  h.setLoad(async attachment => { (attachment.role === 'live' ? h.liveAttachments : h.attachments).push(attachment); return { ...h.transport(), deleteBlob }; });
  await h.stores.mum.commit({ meta: { [`removal:blob:${hash}`]: JSON.stringify({ v: 1, servers: ['https://media.example'], at: 1_800_000_000, relays: {} }) } });
  const session = await h.tab().open();
  await h.mode(session.fathom(), 2, true); await until(() => session.mediaConsentState() === 'record');
  await until(() => deleteBlob.mock.calls.length > 0);
  expect(deleteBlob).toHaveBeenCalledWith(expect.objectContaining({ sha256: hash, endpoint: expect.objectContaining({ id: 'https://media.example' }) }), expect.any(AbortSignal));
});

describe('what counts as read before this device\'s keys go (spec 04 §5)', () => {
  const HOUR = 3600;
  async function read(o: { notices?: () => { read: boolean; behind: readonly string[] }; mono?: () => number } = {}) {
    const x = await lanes(); let body!: LiveLanePorts, wall: number | null = null;
    const clock = { nowSeconds: () => wall ?? x.h.clock.nowSeconds() };
    // How often the publisher looks at its queue.
    const { read: look, ...port } = x.core.outbox(), looks = vi.fn(look); vi.spyOn(x.core, 'outbox').mockReturnValue({ ...port, read: looks } as never);
    const lease = x.make({ device: 'ee'.repeat(32), clock, ...(o.mono ? { monotonic: o.mono } : {}), live(ports) { body = ports; return { start() {}, changed() {}, close: async () => {}, ...(o.notices ? { notices: o.notices } : {}) }; } });
    x.coordinator.select(lease); await until(() => !!body);
    return { x, lease, body, looks, at: (sec: number) => { wall = x.h.clock.nowSeconds() + sec; }, now: () => clock.nowSeconds() };
  }
  it('is the facts and everybody\'s notices, both asked for at that moment', async () => {
    let notices = { read: false, behind: [] as string[] }; const r = await read({ notices: () => notices }); expect(r.lease.familyRead().read).toBe(false);
    r.body.factsRead!(r.now()); expect(r.lease.familyRead().read).toBe(false); notices = { read: true, behind: [] }; expect(r.lease.familyRead().read).toBe(true);
    notices = { read: false, behind: [] }; expect(r.lease.familyRead().read).toBe(false); notices = { read: true, behind: [] }; r.body.factsRead!(null); expect(r.lease.familyRead().read).toBe(false);
  });
  it('is over after a quarter of an hour by the wall clock or by the running one, whichever comes first', async () => {
    let ms = 5_000; const r = await read({ mono: () => ms }); r.body.factsRead!(r.now()); expect(r.lease.familyRead().read).toBe(true);
    r.at(15 * 60 - 1); expect(r.lease.familyRead().read).toBe(true); r.at(15 * 60); expect(r.lease.familyRead().read).toBe(false);
    // The wall clock was set back an hour: the running one ends it all the same.
    r.at(-HOUR); ms += 15 * 60_000 - 1; expect(r.lease.familyRead().read).toBe(true); ms += 1; expect(r.lease.familyRead().read).toBe(false);
    r.body.factsRead!(r.now()); expect(r.lease.familyRead().read).toBe(true);
    // Nothing can be asked for at all: that doesn't grow old.
    r.body.factsRead!(Number.MAX_SAFE_INTEGER); ms += 60 * 60_000; expect(r.lease.familyRead().read).toBe(true);
  });
  it('lets a publisher that was told no go on once it is read, though the facts were read all along', async () => {
    let notices = { read: true, behind: [] as string[] }; const r = await read({ notices: () => notices }), told = async () => { for (let n = 0; n < 10; n++) await turn(); r.looks.mockClear(); r.body.factsRead!(r.now()); for (let n = 0; n < 10; n++) await turn(); return r.looks.mock.calls.length > 0; };
    await told(); expect(await told()).toBe(false);
    notices = { read: false, behind: [] }; expect(r.lease.familyRead().read).toBe(false); notices = { read: true, behind: [] }; expect(await told()).toBe(true); expect(await told()).toBe(false);
  });
});
