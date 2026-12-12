import { expect, it, vi } from 'vitest';
import { fakeClock } from '../../../test/fake-signer/clock';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from '../platform/browser/sync-worker-host';
import type { HostSyncMessage } from '../platform/browser/sync-worker-protocol';
import { createFiniteReceiveFacility, type FiniteReceiveOwner } from './finite-receive';

const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

// Spec 05 §6 (the owner's ruling of 3 November): a failed native termination drops the pool, and the Worker's settlement can no longer be heard. The read settles once the
// page's own work has drained, and the app-realm gate goes with it. Isolated as the gate is shared by the realm: a failure here would leave it held for the others.
it('frees app-realm admission for a replacement transport once a read caught by a failed native termination has drained', async () => {
  const messages = new Set<(value: unknown) => void>(), sent: HostSyncMessage[] = [], clock = fakeClock();
  const endpoint: SyncWorkerEndpoint = { post: (value) => { sent.push(value); }, onMessage: (fn) => { messages.add(fn); return () => { messages.delete(fn); }; }, onFailure: () => () => {}, terminate() { throw Error('native retirement uncertain'); } };
  const relay = 'wss://relay.example';
  const transport = createSyncWorkerTransport({ start: async () => endpoint, instance: () => 'ab'.repeat(16), build: 'build', timers: clock,
    active: () => true, configuration: () => ({ revision: 'record', relays: [{ id: relay, url: relay, aliases: [relay] }] }), authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) });
  const owner: FiniteReceiveOwner = { openFiniteFactReceive: vi.fn(async () => { const coreAbort = new AbortController(); return { kind: 'ready' as const, operation: { query: { endpoint: relay, filter: { kinds: [4460] as const, authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } }, signal: coreAbort.signal, inventory: async () => ({ kind: 'refused' as const, reason: 'nothing-to-query' as const }),
    ingest: vi.fn(), cancel: () => coreAbort.abort() } }; }) };
  const controller = createFiniteReceiveFacility().controller({ owner: () => owner, transport, active: () => true, authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) });
  const op = controller.start(); await flush();
  const scope = sent.find((m) => m.type === 'init')!.scope; for (const receive of [...messages]) receive({ type: 'ready', scope }); await flush();
  op.cancel(); expect(await op.result).toMatchObject({ reason: 'cancelled' }); transport.pause(); await flush();
  await op.settled;
  const summary = { stop: { kind: 'unavailable' as const, reason: 'cancelled' as const }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' as const };
  const replacement = { receive: vi.fn(() => ({ result: Promise.resolve(summary), settled: Promise.resolve(), cancel() {} })) };
  const next = createFiniteReceiveFacility().controller({ owner: () => owner, transport: replacement, active: () => true, authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) }).start();
  await next.settled; expect(replacement.receive).toHaveBeenCalledOnce(); expect(owner.openFiniteFactReceive).toHaveBeenCalledTimes(2);
  await transport.close();
});

it('a read whose Core ingest is out when the termination fails keeps the gate until that ingest has ended, and claims nothing', async () => {
  const messages = new Set<(value: unknown) => void>(), sent: HostSyncMessage[] = [], clock = fakeClock(), coreAbort = new AbortController();
  const endpoint: SyncWorkerEndpoint = { post: (value) => { sent.push(value); }, onMessage: (fn) => { messages.add(fn); return () => { messages.delete(fn); }; }, onFailure: () => () => {}, terminate() { throw Error('native retirement uncertain'); } };
  const relay = 'wss://relay.example';
  const transport = createSyncWorkerTransport({ start: async () => endpoint, instance: () => 'ab'.repeat(16), build: 'build', timers: clock,
    active: () => true, configuration: () => ({ revision: 'record', relays: [{ id: relay, url: relay, aliases: [relay] }] }), authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) });
  let release!: (value: { kind: 'processed'; scope: 'live'; progress: { attempted: number; attemptedBytes: number; admitted: number; dropped: number } }) => void;
  const ingest = vi.fn(() => new Promise<never>((resolve) => { release = resolve as never; }));
  const owner: FiniteReceiveOwner = { openFiniteFactReceive: vi.fn(async () => ({ kind: 'ready' as const, operation: { query: { endpoint: relay, filter: { kinds: [4460] as const, authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } }, signal: coreAbort.signal, inventory: async () => ({ kind: 'refused' as const, reason: 'nothing-to-query' as const }),
    ingest, cancel: () => coreAbort.abort() } })) };
  const facility = createFiniteReceiveFacility().controller({ owner: () => owner, transport, active: () => true, authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) });
  const op = facility.start(); await flush();
  const scope = sent.find((m) => m.type === 'init')!.scope; for (const receive of [...messages]) receive({ type: 'ready', scope }); await flush();
  const started = sent.find((m) => m.type === 'query-start')!;
  for (const receive of [...messages]) receive({ type: 'query-batch', scope, request: (started as { request: string }).request, sequence: 1, wires: ['{"fixture":"wire"}'] }); await flush();
  expect(ingest).toHaveBeenCalledOnce();
  transport.pause(); await flush();
  let settled = false; void op.settled.then(() => { settled = true; }); await flush(); expect(settled).toBe(false);
  const refused = createFiniteReceiveFacility().controller({ owner: () => owner, transport: { receive: vi.fn() }, active: () => true, authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) }).start();
  expect(await refused.result).toMatchObject({ reason: 'busy' }); // The Core's one finite receive is still out: no second ingest beside it.
  const credits = sent.filter((m) => m.type === 'query-batch-result').length;
  release({ kind: 'processed', scope: 'live', progress: { attempted: 1, attemptedBytes: 1, admitted: 1, dropped: 0 } }); await flush();
  expect(settled).toBe(true); expect(sent.filter((m) => m.type === 'query-batch-result')).toHaveLength(credits); // And no credit goes back to the dropped Worker.
  const answered = await op.result;
  expect(answered.kind === 'finished' ? answered.summary.stop : answered).toMatchObject(answered.kind === 'finished' ? { kind: 'unavailable', reason: 'cancelled' } : { kind: 'refused' });
  await transport.close();
});
