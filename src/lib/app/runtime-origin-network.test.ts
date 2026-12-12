import { afterEach, expect, it, vi } from 'vitest';
import type { Held } from '../core/ports';
import { dbName, wireJson } from '../core';
import type { FiniteFactQuery } from '../core/sync/finite-receive-types';
import { runtimeOutboxFixture, deferred, turn, until } from '../../../test/fixtures/runtime-outbox';
import { CLOSE_WAIT_MS } from './runtime';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from './finite-receive';
const NAME = 'fathom-sync-network';
const cleanup: (() => Promise<unknown>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const release of unblock.splice(0)) release(); for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); vi.restoreAllMocks(); });
const summary = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
async function fixture() {
  await import('./finite-receive'); await import('../core/sync/finite-receive'); await import('./outbox-driver');
  const h = await runtimeOutboxFixture(cleanup), a = h.tab(), b = h.tab(), mum = await a.open(), dad = await b.open('dad');
  const attached = deferred<void>();
  let callbacks!: FiniteFactReceiveCallbacks;
  const receive = vi.fn((_query: FiniteFactQuery, actual: FiniteFactReceiveCallbacks) => {
    callbacks = actual;
    const result = deferred<FiniteFactReceiveSummary>(), settled = deferred<void>();
    return { result: result.promise, settled: settled.promise, cancel() { result.resolve(summary()); settled.resolve(); } };
  });
  h.setLoad(async attachment => { h.attachments.push(attachment); attached.resolve(); return { ...h.transport(), receive }; });
  const offA = mum.subscribeSyncStatus(() => {}), offB = dad.subscribeSyncStatus(() => {}); cleanup.push(async () => { offA(); offB(); });
  await until(() => mum.syncStatus().kind === 'ready' && dad.syncStatus().kind === 'ready');
  return { ...h, a, b, mum, dad, receive, attached: attached.promise, callbacks: () => callbacks };
}
it('keeps opening, status and ordinary ready inert with respect to the origin network claim', async () => {
  const h = await fixture(), take = vi.spyOn(h.locks, 'tryHold');
  await h.mum.ready(); await h.dad.settled(); h.mum.refreshSyncStatus(); h.dad.syncStatus(); await turn();
  expect(take.mock.calls.filter(([name]) => name === NAME)).toEqual([]); expect(h.attachments).toEqual([]);
});
it('keeps a second Runtime receive waiting for the origin lock while another profile publishes, then runs it when freed', async () => {
  const h = await fixture(); h.mum.requestOutbox(); await h.attached;
  const waiting = h.dad.receiveFacts(); await until(() => (h.dad.syncStatus() as { transport?: { network: string } }).transport?.network === 'busy');
  expect(h.dad.syncStatus()).toMatchObject({ kind: 'ready', transport: { network: 'busy' } }); expect(h.attachments).toHaveLength(1); expect(h.receive).not.toHaveBeenCalled();
  await h.dad.ready(); const saved = await h.save(h.dad); expect(h.dad.fathom().snapshot()!.ledger.facts.has(saved.id)).toBe(true);
  await h.mum.stopOutbox(); await until(() => h.receive.mock.calls.length === 1); expect(h.attachments).toHaveLength(2);
  waiting.cancel(); await waiting.settled; expect(h.errors).toEqual([]);
});
it('waits for a foreign outbound owner without polling and starts once it releases the origin lock', async () => {
  const h = await fixture(), take = h.locks.tryHold.bind(h.locks); let claims = 0;
  vi.spyOn(h.locks, 'tryHold').mockImplementation(name => { if (name === NAME) claims++; return take(name); });
  h.mum.requestOutbox(); await h.attached;
  h.dad.requestOutbox(); await until(() => h.errors.length > 0 || (h.dad.syncStatus().kind === 'ready' && (h.dad.syncStatus() as { transport: { network: string } }).transport.network === 'busy'));
  for (let i = 0; i < 5; i++) await turn(); expect(claims).toBe(2); expect(h.attachments).toHaveLength(1); expect(h.errors).toEqual([]);
  // The queued hold is kept once granted: no second probe of the lock.
  await h.mum.stopOutbox(); await until(() => h.attachments.length === 2); expect(claims).toBe(2);
  expect(h.dad.syncStatus()).toMatchObject({ transport: { publish: 'on' } }); await h.dad.stopOutbox();
});
it('keeps another Runtime outbox stopped while a receive owns the origin lease and leaves that receive alone', async () => {
  const h = await fixture(), receive = h.mum.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  h.dad.requestOutbox(); await until(() => h.dad.syncStatus().kind === 'ready' && (h.dad.syncStatus() as { transport: { network: string } }).transport.network === 'busy');
  // A Settings stop withdraws the waiting request; nothing starts when the lock later frees.
  await h.dad.stopOutbox(); expect(h.mum.syncStatus()).toMatchObject({ transport: { ingress: 'running' } }); expect(h.attachments).toHaveLength(1);
  await h.mum.stopOutbox(); expect(h.mum.syncStatus()).toMatchObject({ transport: { ingress: 'running' } }); receive.cancel(); await receive.settled;
  await turn(); expect(h.attachments).toHaveLength(1);
  h.dad.requestOutbox(); await until(() => h.attachments.length === 2);
});
it.each(['hidden', 'offline'] as const)('releases only a drained outbound generation on %s so another foreground Root can request', async gate => {
  const h = await fixture(); h.mum.requestOutbox(); await h.attached;
  h.a.env.set(gate === 'hidden' ? { visible: false } : { online: false });
  await until(async () => { const probe = await h.locks.tryHold(NAME); if (!probe) return false; await probe.release(); return true; });
  h.dad.requestOutbox(); await until(() => h.attachments.length === 2); expect(h.errors).toEqual([]);
});
it('retains the origin lease through actual transport close and keeps foreign ordinary Core progress available', async () => {
  const h = await fixture(), body = deferred<void>(), entered = deferred<void>(); unblock.push(() => body.resolve());
  h.setRetire(async () => { entered.resolve(); await body.promise; }); h.mum.requestOutbox(); await h.attached;
  const stopping = h.mum.stopOutbox(); await entered.promise; const other = h.dad.receiveFacts(); await turn();
  expect(await h.locks.tryHold(NAME)).toBeNull(); await h.dad.ready(); expect(h.dad.fathom().writable).toBe(true); expect(h.attachments).toHaveLength(1); expect(h.receive).not.toHaveBeenCalled();
  body.resolve(); await stopping; await until(() => h.receive.mock.calls.length === 1); other.cancel(); await other.settled;
});
it('adopts a late actual origin acquisition after cancellation and waits native release before public settlement', async () => {
  const h = await fixture(), take = h.locks.tryHold.bind(h.locks), held = await take(NAME); if (!held) throw Error('test owns native-equivalent origin lease');
  const acquisition = deferred<Held | null>(), release = deferred<void>(), entered = deferred<void>(); let first = true;
  unblock.push(() => { acquisition.resolve(held); release.resolve(); });
  vi.spyOn(h.locks, 'tryHold').mockImplementation(name => name === NAME && first ? (first = false, acquisition.promise) : take(name));
  const op = h.mum.receiveFacts(); await until(() => !first); op.cancel(); expect(await op.result).toMatchObject({ reason: 'cancelled' });
  const closing = h.a.runtime.closeProfile(); await turn(); await h.clock.advance(CLOSE_WAIT_MS); await closing;
  const waiting = h.dad.receiveFacts(); await turn(); expect(h.attachments).toEqual([]);
  // The closed lease's network lifetime owns the late acquisition until its native release.
  let done = false; void h.observations[0]!.then(() => { done = true; });
  acquisition.resolve({ async release() { entered.resolve(); await release.promise; await held.release(); } }); await entered.promise; await turn();
  expect(done).toBe(false); expect(h.attachments).toEqual([]); expect(await take(NAME)).toBeNull(); expect(h.receive).not.toHaveBeenCalled();
  release.resolve(); await op.settled; await h.observations[0]; expect(done).toBe(true); await until(() => h.receive.mock.calls.length === 1); waiting.cancel(); await waiting.settled;
});
it.each(['outbox', 'receive'] as const)('holds a first falsy unknown %s transport close and never intentionally releases its origin lease', async kind => {
  const h = await fixture(); h.setRetire(async () => { throw false; });
  const receive = kind === 'receive' ? h.mum.receiveFacts() : null; if (!receive) h.mum.requestOutbox(); await h.attached;
  let closed: Promise<void>; if (receive) { receive.cancel(); closed = receive.settled; } else closed = h.mum.stopOutbox();
  expect(await closed.then(() => 'wrong', error => error)).toBe(false); expect(await h.locks.tryHold(NAME)).toBeNull();
  // The other Runtime waits for a lock that is never released; it never starts and can be cancelled.
  const calls = h.receive.mock.calls.length, other = h.dad.receiveFacts(); await turn(); expect(h.receive).toHaveBeenCalledTimes(calls); other.cancel(); expect(await other.result).toMatchObject({ reason: 'cancelled' }); await other.settled;
  expect(h.attachments).toHaveLength(1); expect(h.mum.fathom().writable).toBe(true);
});
it('rechecks a native acquisition method getter that closes its own session before invoking the returned method', async () => {
  const h = await fixture(), take = h.locks.tryHold.bind(h.locks), method = vi.fn(take); let closing!: Promise<void>;
  Object.defineProperty(h.a.ports, 'locks', { get() { closing = h.mum.close(); return { withLock: h.locks.withLock.bind(h.locks), tryHold: method }; } });
  const op = h.mum.receiveFacts(); await until(() => h.mum.closed); await closing; await op.settled;
  expect(method).not.toHaveBeenCalled(); expect(h.attachments).toEqual([]); expect(h.errors).toEqual([]);
});
it('awaits actual native release and preserves its first falsy failure without reusing that Runtime', async () => {
  const h = await fixture(), take = h.locks.tryHold.bind(h.locks), release = vi.fn(async (held: Held) => { await held.release(); throw false; });
  vi.spyOn(h.locks, 'tryHold').mockImplementation(async name => { const held = await take(name); return name === NAME && held ? { release: () => release(held) } : held; });
  h.mum.requestOutbox(); await h.attached;
  expect(await h.mum.stopOutbox().then(() => 'wrong', error => error)).toBe(false);
  expect(await h.observations[0]!.then(() => 'wrong', error => error)).toBe(false); expect(release).toHaveBeenCalledOnce();
  h.mum.requestOutbox(); expect(await h.mum.receiveFacts().result).toMatchObject({ reason: 'busy' }); expect(h.attachments).toHaveLength(1);
  expect(h.mum.fathom().writable).toBe(true);
});
it('retains the origin lease beyond cancelled writer-queued actual Core ingress independently of public settlement', async () => {
  const h = await fixture(), op = h.mum.receiveFacts(); await until(() => h.receive.mock.calls.length === 1);
  const entered = deferred<void>(), release = deferred<void>(); unblock.push(() => release.resolve());
  const holding = h.locks.withLock('fathom-write-' + dbName(h.mum.profile.device), async () => { entered.resolve(); await release.promise; }); await entered.promise;
  const writer = vi.spyOn(h.locks, 'withLock');
  const fact = h.s.eventsWith('dadPhone', 'dad', 'family', { type: 'entry', item: 'c8'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'origin ingress stays owned' } }).at(-1)!;
  const batch = h.callbacks().batch(1, [wireJson(fact)]); await until(() => writer.mock.calls.length > 0); op.cancel();
  expect(await op.result).toMatchObject({ reason: 'cancelled' }); await turn(); expect(await h.locks.tryHold(NAME)).toBeNull();
  h.dad.requestOutbox(); await until(() => (h.dad.syncStatus() as { transport?: { network: string } }).transport?.network === 'busy'); expect(h.attachments).toHaveLength(1);
  release.resolve(); await holding; await batch; await op.settled; await until(() => h.attachments.length === 2); await h.dad.stopOutbox();
  expect((await h.stores.mum.events()).some(row => row.id === fact.id)).toBe(false);
});
