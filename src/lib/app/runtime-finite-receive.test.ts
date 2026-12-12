import { afterEach, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, deferred, turn, until, RELAY } from '../../../test/fixtures/runtime-outbox';
import { dbName, META, wireJson } from '../core';
import type { FiniteFactQuery } from '../core/sync/finite-receive-types';
import { createRuntimeFiniteReceive, type RuntimeFiniteReceivePorts, type RuntimeReceiveTransport } from './runtime-finite-receive';
import { createRuntimeOutboxCoordinator, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import { CLOSE_WAIT_MS, retireRuntimeOutbox } from './runtime';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from './finite-receive';
const cleanup: (() => Promise<unknown>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); vi.restoreAllMocks(); });
const summary = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 1, receivedBytes: 1, deliveredEvents: 1, relayComplete: 'unverified' });
async function fixture(mode: 1 | 2 = 2) {
  await import('./finite-receive'); await import('../core/sync/finite-receive'); await import('../core/sync/device-auth-sign'); await import('./outbox-driver');
  const h = await runtimeOutboxFixture(cleanup, mode), t = h.tab(), session = await t.open(), core = session.fathom();
  let result = deferred<FiniteFactReceiveSummary>(), physical = deferred<void>(), calls = 0;
  let callbacks!: FiniteFactReceiveCallbacks, signal!: AbortSignal;
  const receive = vi.fn((query: FiniteFactQuery, cb: FiniteFactReceiveCallbacks, abort: AbortSignal) => {
    if (calls++) { result = deferred(); physical = deferred(); }
    callbacks = cb; signal = abort;
    return { result: result.promise, settled: physical.promise, cancel() { result.resolve(summary()); physical.resolve(); } };
  });
  const close = vi.fn(async () => {});
  h.setLoad(async attachment => { h.attachments.push(attachment); return { ...h.transport(), receive, close }; });
  unblock.push(() => { result.resolve(summary()); physical.resolve(); });
  return { ...h, t, session, core, receive, close, result, physical, callbacks: () => callbacks, signal: () => signal,
    finish() { result.resolve(summary()); physical.resolve(); } };
}
it('constructs and closes an unused receiver without reading composition getters', async () => {
  const getter = vi.fn(() => { throw Error('constructor composition'); });
  const ports = Object.defineProperties({}, Object.fromEntries(['current', 'active', 'clock', 'timers', 'environment', 'load', 'retiring', 'onError'].map(key => [key, { get: getter }]))) as RuntimeFiniteReceivePorts;
  const actor = createRuntimeFiniteReceive(ports); await actor.close(); actor.start(); actor.changed(); await actor.operation.settled; expect(getter).not.toHaveBeenCalled();
});
it('receives exact signed family bytes through actual Core, keeps a replaced Snapshot live and repeats idempotently', async () => {
  const h = await fixture(), source = h.tab(), dad = await source.open('dad');
  const saved = await dad.fathom().save({ vaultOwner: dad.profile.person, tierName: 'family', content: { type: 'entry', item: 'd1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'genuine source fact' } } });
  if (!saved.ok) throw Error(JSON.stringify(saved));
  const before = h.core.snapshot(), counter = await h.stores.mum.meta(META.counter), queues = await h.stores.mum.outbox();
  const op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  expect(h.receive.mock.calls[0]![0]).toMatchObject({ endpoint: RELAY, filter: { kinds: [4460], limit: 128 } });
  expect(await h.callbacks().batch(1, [wireJson(saved.event)])).toBe('ack');
  expect(h.core.snapshot()).not.toBe(before); expect(h.core.snapshot()!.ledger.facts.has(saved.event.id)).toBe(true);
  expect(await h.callbacks().batch(2, [wireJson(saved.event)])).toBe('ack'); h.finish();
  expect(await op.result).toMatchObject({ kind: 'finished', summary: { relayComplete: 'unverified' }, progress: { attempted: 2 } }); await op.settled;
  await h.observations[0]; expect(h.close).toHaveBeenCalledOnce(); expect(h.session.fathom()).toBe(h.core);
  expect((await h.stores.mum.events()).find(row => row.id === saved.event.id)?.wire).toBe(wireJson(saved.event));
  expect(await h.stores.mum.meta(META.counter)).toBe(counter); expect(await h.stores.mum.outbox()).toEqual(queues); expect(h.sends).toEqual([]);
  const repeat = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 2); expect(await h.callbacks().batch(1, [wireJson(saved.event)])).toBe('ack'); h.finish(); await repeat.settled;
  expect((await h.stores.mum.events()).filter(row => row.id === saved.event.id)).toHaveLength(1);
});
it('uses actual Core mode refusal before loading a transport', async () => {
  const h = await fixture(1), op = h.session.receiveFacts(); expect(await op.result).toMatchObject({ kind: 'refused', reason: 'not-mode2' }); await op.settled; await h.observations[0]; expect(h.attachments).toEqual([]);
});
it.each(['hidden', 'offline'] as const)('refuses %s without a factory read or implicit resume', async gate => {
  const h = await fixture(), loader = vi.fn(() => { throw Error('hidden factory'); }); Object.defineProperty(h.t.ports, 'loadOutboxTransport', { get: loader });
  h.t.env.set(gate === 'hidden' ? { visible: false } : { online: false }); const op = h.session.receiveFacts(); expect(await op.result).toMatchObject({ kind: 'refused' }); await op.settled;
  h.t.env.set({ visible: true, online: true }); await turn(); expect(loader).not.toHaveBeenCalled();
});
it('receives on the ingress lane while the publish lane keeps its own transport', async () => {
  const h = await fixture(); h.session.requestOutbox(); await until(() => h.attachments.length === 1);
  const op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1); expect(h.attachments).toHaveLength(2); expect(h.close).not.toHaveBeenCalled();
  h.finish(); expect(await op.result).toMatchObject({ kind: 'finished' }); await op.settled; expect(h.close).toHaveBeenCalledOnce(); await h.session.stopOutbox(); expect(h.close).toHaveBeenCalledTimes(2);
});
it('reserves before observer getter reentry and blocks provider calls after reentrant close', async () => {
  const slot = createRuntimeOutboxCoordinator(), current = vi.fn(() => { throw Error('revoked Core read'); }); let nested!: ReturnType<ReturnType<typeof slot.lease>['receive']>, closing!: Promise<void>;
  const ports = Object.defineProperty({ current }, 'observe', { get() { nested = lease.receive(); closing = lease.close(); return () => {}; } }) as unknown as RuntimeOutboxLeasePorts;
  const lease = slot.lease(ports); slot.select(lease); const op = lease.receive(); expect(await nested.result).toMatchObject({ reason: 'cancelled' }); await closing; await op.settled; expect(current).not.toHaveBeenCalled();
});
it('keeps outbound stop scoped to the publish lane and queues a second receive until the first settles', async () => {
  const h = await fixture(), op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  h.session.requestOutbox(); await until(() => h.attachments.length === 2); await h.session.stopOutbox(); expect(h.signal().aborted).toBe(false);
  const next = h.session.receiveFacts(); await turn(); expect(h.receive).toHaveBeenCalledTimes(1);
  h.finish(); await op.settled; await until(() => h.receive.mock.calls.length === 2); h.finish(); await next.settled;
  await turn(); expect(h.attachments).toHaveLength(3); h.session.requestOutbox(); await until(() => h.attachments.length === 4);
});
it('adopts a late factory after cancellation and keeps the next profile behind its true close', async () => {
  const h = await fixture(), factory = deferred<RuntimeReceiveTransport>(), close = deferred<void>(), entered = deferred<void>(); let loads = 0;
  h.setLoad(async () => { loads++; return loads === 1 ? factory.promise : h.transport(); }); unblock.push(() => { factory.resolve(h.transport()); close.resolve(); });
  const op = h.session.receiveFacts(); await until(() => loads === 1); op.cancel(); expect(await op.result).toMatchObject({ reason: 'cancelled' });
  const closing = h.t.runtime.closeProfile(); await turn(); await h.clock.advance(CLOSE_WAIT_MS); await closing; const dad = await h.t.open('dad'); dad.requestOutbox();
  let done = false; void op.settled.then(() => { done = true; }); await turn(); expect(loads).toBe(1); expect(done).toBe(false);
  factory.resolve({ ...h.transport(), receive: h.receive, async close() { entered.resolve(); await close.promise; } }); await entered.promise; expect(h.receive).not.toHaveBeenCalled(); expect(done).toBe(false); expect(loads).toBe(1);
  close.resolve(); await op.settled; await until(() => loads === 2);
});
it.each(['ingress', 'auth'] as const)('retains actual writer-queued %s after cancellation and physical transport settlement', async kind => {
  const h = await fixture(), op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  const entered = deferred<void>(), release = deferred<void>(); unblock.push(() => release.resolve());
  const holding = h.locks.withLock('fathom-write-' + dbName(h.session.profile.device), async () => { entered.resolve(); await release.promise; }); await entered.promise;
  const writer = vi.spyOn(h.locks, 'withLock');
  const fact = h.s.eventsWith('dadPhone', 'dad', 'family', { type: 'entry', item: 'e2'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'queued' } }).at(-1)!;
  const actual = kind === 'ingress' ? h.callbacks().batch(1, [wireJson(fact)]) : h.callbacks().authenticate('local challenge', new AbortController().signal);
  await until(() => writer.mock.calls.length > 0); op.cancel(); expect(await op.result).toMatchObject({ reason: 'cancelled' }); let done = false; void op.settled.then(() => { done = true; });
  await turn(); expect(done).toBe(false); expect(h.signal().aborted).toBe(true);
  const next = h.session.receiveFacts(); await turn(); expect(h.receive).toHaveBeenCalledTimes(1);
  release.resolve(); await holding; await actual; await op.settled; expect(done).toBe(true);
  await until(() => h.receive.mock.calls.length === 2); h.finish(); await next.settled; await h.observations[0]; expect((await h.stores.mum.events()).some(row => row.id === fact.id)).toBe(false); expect(h.session.fathom()).toBe(h.core);
});
it('holds the exact falsy unknown transport cleanup cause and cannot grant later work', async () => {
  const h = await fixture(); h.close.mockImplementation(async () => { throw false; }); const op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1); h.finish();
  expect(await op.settled.then(() => 'wrong', error => error)).toBe(false); expect(await h.observations[0]!.then(() => 'wrong', error => error)).toBe(false);
  h.session.requestOutbox(); expect(await h.session.receiveFacts().result).toMatchObject({ reason: 'busy' }); expect(h.attachments).toHaveLength(1); expect(h.session.fathom()).toBe(h.core); expect(await retireRuntimeOutbox(h.t.runtime).then(() => 'wrong', error => error)).toBe(false);
});
it('rechecks a factory getter that closes the session before calling the returned factory', async () => {
  const h = await fixture(), factory = vi.fn(async () => ({ ...h.transport(), receive: h.receive })); let closing!: Promise<void>;
  Object.defineProperty(h.t.ports, 'loadOutboxTransport', { get() { closing = h.session.close(); return factory; } });
  const op = h.session.receiveFacts(); await until(() => h.session.closed); await closing; await op.settled; await h.observations[0]; expect(factory).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
});
it('revokes an actual ready record replacement without adopting it or automatically retrying', async () => {
  const h = await fixture(), op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  const before = h.core.snapshot()!.ledger.record.eventId;
  await h.mode(h.core, 2); expect(h.core.snapshot()!.ledger.record.eventId).not.toBe(before);
  await op.settled; await h.observations[0]; expect(h.signal().aborted).toBe(true);
  expect(await op.result).toMatchObject({ kind: 'refused' }); expect(h.receive).toHaveBeenCalledOnce(); expect(h.session.fathom()).toBe(h.core);
  await turn(); expect(h.attachments).toHaveLength(1); const next = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 2); h.finish(); await next.settled;
});
it.each(['hidden', 'offline'] as const)('retires an active receive on %s and requires a fresh explicit request', async gate => {
  const h = await fixture(), op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  h.t.env.set(gate === 'hidden' ? { visible: false } : { online: false }); expect(h.signal().aborted).toBe(true); await op.settled; await h.observations[0];
  expect(h.signal().aborted).toBe(true); expect(h.close).toHaveBeenCalledOnce();
  h.t.env.set({ visible: true, online: true }); await turn(); expect(h.receive).toHaveBeenCalledOnce(); expect(h.sends).toEqual([]);
});
it('keeps passive receiving and retiring status independent of Core queue reads and true physical close', async () => {
  const h = await fixture(), off = h.session.subscribeSyncStatus(() => {}); await until(() => h.session.syncStatus().kind === 'ready');
  const read = vi.spyOn(h.core.outbox(), 'read'), close = deferred<void>(), entered = deferred<void>(); unblock.push(() => close.resolve());
  h.close.mockImplementation(async () => { entered.resolve(); await close.promise; });
  const op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  expect(h.session.syncStatus()).toMatchObject({ kind: 'ready', transport: { ingress: 'running' } });
  expect(read).not.toHaveBeenCalled(); h.finish(); await entered.promise;
  expect(h.session.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'stopping' } });
  let done = false; void op.settled.then(() => { done = true; }); await turn(); expect(done).toBe(false); expect(read).not.toHaveBeenCalled();
  const next = h.session.receiveFacts(); await turn(); expect(h.receive).toHaveBeenCalledTimes(1); close.resolve(); await op.settled;
  await until(() => h.receive.mock.calls.length === 2); h.finish(); await next.settled;
  expect(h.session.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'off' } }); expect(read).not.toHaveBeenCalled(); off();
});
it('rechecks the actual Core receive method getter before invoking a revoked method', async () => {
  const h = await fixture(), begin = vi.fn(h.core.openFiniteFactReceive.bind(h.core)); let closing!: Promise<void>;
  Object.defineProperty(h.core, 'openFiniteFactReceive', { configurable: true, get() { closing = h.session.close(); return begin; } });
  const op = h.session.receiveFacts(); await until(() => h.session.closed); await closing; await op.settled; await h.observations[0];
  expect(begin).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled(); expect(h.attachments).toEqual([]);
});
it('adopts a transport before its receive getter reenters close and never calls the revoked method', async () => {
  const h = await fixture(), receive = vi.fn(h.receive); let closing!: Promise<void>;
  h.setLoad(async attachment => {
    h.attachments.push(attachment);
    return Object.defineProperty({ ...h.transport(), close: h.close }, 'receive', { get() { closing = h.session.close(); return receive; } });
  });
  const op = h.session.receiveFacts(); await until(() => h.session.closed); await closing; await op.settled; await h.observations[0];
  expect(receive).not.toHaveBeenCalled(); expect(h.close).toHaveBeenCalledOnce();
});
it('uses actual read-only Core refusal without loading a transport or waiting for later promotion', async () => {
  const h = await fixture(), reader = h.tab(), session = await reader.open(); expect(session.state().readOnly).toBe(true);
  const op = session.receiveFacts(); expect(await op.result).toMatchObject({ kind: 'refused', reason: 'not-writer' }); await op.settled;
  await h.t.runtime.closeProfile(); await until(() => !session.state().readOnly); expect(session.fathom()).not.toBe(h.core);
  await turn(); expect(h.attachments).toEqual([]); expect(h.receive).not.toHaveBeenCalled();
});
it('projects only the actual Core query relay and record revision while keeping configured media and outbox reads inert', async () => {
  const h = await fixture(); await h.mode(h.core, 2, true); const read = vi.spyOn(h.core.outbox(), 'read');
  const op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  expect(h.attachments[0]!.configuration()).toEqual({ mode: 2, revision: h.core.snapshot()!.ledger.record.eventId,
    relays: [{ id: RELAY, url: RELAY, aliases: [RELAY] }], media: [], invalid: [] });
  expect(read).not.toHaveBeenCalled(); h.finish(); await op.settled; expect(h.sends).toEqual([]);
});
it('revokes actual Core replacement and retains its physical slot before any new Core can receive', async () => {
  const h = await fixture(), dad = await h.tab().open('dad'), slot = createRuntimeOutboxCoordinator(), close = deferred<void>(), entered = deferred<void>();
  let core = h.core; unblock.push(() => close.resolve());
  const lease = slot.lease({ current: () => core, clock: h.clock, timers: h.clock, env: h.t.env,
    async load() { return { ...h.transport(), receive: h.receive, async close() { entered.resolve(); await close.promise; } }; } });
  cleanup.push(() => lease.close()); slot.select(lease);
  const op = lease.receive(); await until(() => h.receive.mock.calls.length === 1); core = dad.fathom(); lease.changed(); await entered.promise;
  expect(h.signal().aborted).toBe(true); expect(await op.result).toMatchObject({ kind: 'refused' });
  const next = lease.receive(); await turn(); expect(h.receive).toHaveBeenCalledOnce();
  let done = false; void op.settled.then(() => { done = true; }); await turn(); expect(done).toBe(false);
  close.resolve(); await op.settled; await until(() => h.receive.mock.calls.length === 2); h.finish(); await next.settled;
});
it('retains the observed committed prefix when cancelling after an acknowledged genuine Core ingress', async () => {
  const h = await fixture(), op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  const fact = h.s.eventsWith('dadPhone', 'dad', 'family', { type: 'entry', item: 'd9'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'already committed before cancellation' } }).at(-1)!;
  expect(await h.callbacks().batch(1, [wireJson(fact)])).toBe('ack');
  expect((await h.stores.mum.events()).find(row => row.id === fact.id)?.wire).toBe(wireJson(fact));
  op.cancel(); expect(await op.result).toMatchObject({ kind: 'refused', reason: 'cancelled', progress: { attempted: 1, admitted: 1, dropped: 0 } });
  await op.settled; expect(h.core.snapshot()!.ledger.facts.has(fact.id)).toBe(true);
});
// Spec 05 §6 (M4 task 12c): a receive holds the Core's one finite receive only while it ingests a batch, never while its REQ waits on the relay.
it('frees the Core finite receive while the REQ waits and takes it back per batch, waiting while another holder has it', async () => {
  const h = await fixture();
  const fact = (text: string, item: string) => h.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text } });
  const live = fact('arrived live', 'e1'.repeat(16)), paged = fact('paged', 'e2'.repeat(16));
  const op = h.session.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  // While the REQ waits, another opener (the live lane) gets the slot and ingests.
  const other = await h.core.openFiniteFactReceive({}); expect(other.kind).toBe('ready'); if (other.kind !== 'ready') throw Error('fixture');
  expect(await other.operation.ingest(wireJson(live))).toMatchObject({ kind: 'processed', admitted: 1 });
  // A batch that comes while the slot is held waits for it, then ingests.
  let replied: string | null = null; const batch = h.callbacks().batch(1, [wireJson(paged), wireJson(live)]).then(reply => { replied = reply; return reply; });
  await turn(); await turn(); expect(replied).toBeNull(); other.operation.cancel();
  await h.clock.advance(250); expect(await batch).toBe('ack');
  expect(h.core.snapshot()!.ledger.facts.has(paged.id)).toBe(true);
  // Between batches it is free again.
  const between = await h.core.openFiniteFactReceive({}); expect(between.kind).toBe('ready'); if (between.kind === 'ready') between.operation.cancel();
  h.finish(); expect(await op.result).toMatchObject({ kind: 'finished', progress: { attempted: 2, admitted: 1, dropped: 1 } }); await op.settled;
});
