import { expect, it, vi } from 'vitest';
import { createSyncWorkerService } from './sync-worker-service';
import { parseHostSyncMessage, parseWorkerSyncMessage } from './sync-worker-protocol';
import { scenario } from '../../../../test/fixtures/scenario';
import { wireJson } from '../../core/events/wire';
import type { RelayPublicationOutcome } from '../../core/sync/relay-protocol';
import type { FiniteFactReceiveSummary } from '../../app/finite-receive';
import type { BoundNegentropySummary } from './finite-negentropy-binding';

const scope = { protocol: 5 as const, instance: 'ab'.repeat(16), revision: 'record-1', build: 'fixture-build' };
const endpoint = 'wss://relay.fixture.example';
const retire = { type: 'retire-pool', scope, request: 'pool-1' };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

it('captures a separate closed pool retirement channel', () => {
  expect(parseHostSyncMessage(retire)).toEqual(retire);
  for (const type of ['pool-retired', 'pool-retirement-failed']) {
    const message = { type, scope, request: retire.request };
    expect(parseWorkerSyncMessage(message)).toEqual(message);
    expect(parseWorkerSyncMessage({ ...message, cause: null })).toBeNull();
  }
  expect(parseHostSyncMessage({ ...retire, source: 'ready' })).toBeNull();
});

it('joins actual binding retirement after logical close returns', async () => {
  const retired = deferred<void>(), closing = deferred<void>(), post = vi.fn();
  const binding = {
    send: vi.fn(async () => ({ kind: 'accepted' as const })), pause() {},
    close: vi.fn(() => closing.promise), retired: retired.promise, subscribeConnection: () => () => {},
  };
  const service = createSyncWorkerService({ build: scope.build, post, binding: () => binding });
  service.receive({ type: 'init', scope, relays: [endpoint], media: [] });
  service.receive(retire); await flush();
  expect(binding.close).toHaveBeenCalledOnce();
  expect(post.mock.calls.map(([m]) => m.type)).toEqual(['ready']);
  closing.resolve(); await flush();
  expect(post.mock.calls.map(([m]) => m.type)).toEqual(['ready']);
  retired.resolve(); await flush();
  expect(post.mock.calls.map(([m]) => m)).toEqual([
    { type: 'ready', scope }, { type: 'pool-retired', scope, request: 'pool-1' },
  ]);
  await service.close();
});

function harness() {
  const retired = deferred<void>(), closing = deferred<void>(), post = vi.fn();
  const binding = {
    send: vi.fn(async () => ({ kind: 'accepted' as const })), pause() {},
    close: vi.fn(() => closing.promise), retired: retired.promise, subscribeConnection: vi.fn(() => () => {}),
  };
  const factory = vi.fn(() => binding), ports = { build: scope.build, post, binding: factory };
  const service = createSyncWorkerService(ports);
  const init = () => service.receive({ type: 'init', scope, relays: [endpoint], media: [] });
  const messages = (type: string) => post.mock.calls.map(([m]) => m).filter(m => m.type === type);
  return { retired, closing, post, binding, factory, ports, service, init, messages };
}

it.each([false, null, Error('synthetic native failure')])('retains pool failure %s without serializing arbitrary causes', async cause => {
  const h = harness(); h.init(); h.service.receive(retire); h.retired.reject(cause); await flush();
  expect(h.messages('pool-retirement-failed')).toEqual([{ type: 'pool-retirement-failed', scope, request: 'pool-1' }]);
  expect(h.messages('pool-retired')).toHaveLength(0);
  h.closing.resolve(); h.service.receive(retire); h.service.receive({ ...retire, request: 'pool-2' }); await flush();
  expect(h.messages('pool-retirement-failed')).toHaveLength(1); expect(h.binding.close).toHaveBeenCalledOnce();
});

it('refuses logical-close-only providers as private pool retirement proof', async () => {
  const h = harness(); Object.defineProperty(h.binding, 'retired', { value: undefined }); h.init();
  h.service.receive(retire); h.closing.resolve(); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0); expect(h.messages('pool-retirement-failed')).toHaveLength(1);
});

it('joins asynchronous listener cleanup after the real pool terminal', async () => {
  const h = harness(), cleanup = deferred<void>();
  h.binding.subscribeConnection.mockReturnValue(() => cleanup.promise); h.init(); h.service.receive(retire);
  h.retired.resolve(); h.closing.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(0);
  cleanup.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(1);
});

it.each([false, null])('keeps asynchronous cleanup failure %s sticky after other bodies retire', async cause => {
  const h = harness(), cleanup = deferred<void>();
  h.binding.subscribeConnection.mockReturnValue(() => cleanup.promise); h.init(); h.service.receive(retire);
  h.retired.resolve(); h.closing.resolve(); cleanup.reject(cause); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0); expect(h.messages('pool-retirement-failed')).toHaveLength(1);
});

it('adopts and closes an actual binding returned after reentrant graceful retirement', async () => {
  const h = harness(); h.factory.mockImplementation(() => { h.service.receive(retire); return h.binding; });
  h.init(); await flush(); expect(h.messages('ready')).toHaveLength(0); expect(h.binding.close).toHaveBeenCalledOnce();
  h.retired.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(0);
  h.closing.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(1);
});

it('rechecks retirement after the binding constructor getter before dispatch', async () => {
  const h = harness(); Object.defineProperty(h.ports, 'binding', { get() { h.service.receive(retire); return h.factory; } });
  h.init(); await flush(); expect(h.factory).not.toHaveBeenCalled();
  expect(h.messages('pool-retirement-failed')).toHaveLength(0); expect(h.messages('pool-retired')).toHaveLength(1);
});

it('does not subscribe after a connection method getter retires its owner', async () => {
  const h = harness(), subscribe = h.binding.subscribeConnection;
  Object.defineProperty(h.binding, 'subscribeConnection', { get() { h.service.receive(retire); return subscribe; } });
  h.init(); await flush(); expect(subscribe).not.toHaveBeenCalled();
  h.retired.resolve(); h.closing.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(1);
});

it('rejects obsolete scope and version before shutdown and sends at most one terminal', async () => {
  const h = harness(); h.init();
  for (const bad of [{ ...retire, scope: { ...scope, instance: 'cd'.repeat(16) } }, { ...retire, scope: { ...scope, protocol: 4 } }, { ...retire, request: 'bad/id' }, { ...retire, extra: true }]) h.service.receive(bad);
  expect(h.binding.close).not.toHaveBeenCalled(); h.service.receive(retire); h.service.receive({ ...retire, request: 'duplicate' });
  h.closing.resolve(); h.retired.resolve(); await flush(); h.service.receive(retire);
  expect(h.messages('pool-retired')).toEqual([{ type: 'pool-retired', scope, request: 'pool-1' }]);
});

it('keeps hard close prompt and suppresses an already draining graceful response', async () => {
  const h = harness(); h.init(); h.service.receive(retire); await h.service.close();
  h.closing.resolve(); h.retired.resolve(); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0); expect(h.messages('pool-retirement-failed')).toHaveLength(0);
});

type WorkKind = 'ordinary' | 'owned' | 'upload' | 'query' | 'neg';
function workHarness(kind: WorkKind) {
  const eventResult = deferred<RelayPublicationOutcome>(), queryResult = deferred<FiniteFactReceiveSummary>(), negResult = deferred<BoundNegentropySummary>();
  const settled = deferred<void>(), retired = deferred<void>(), post = vi.fn(), cancel = vi.fn();
  const eventHandle = { result: eventResult.promise, settled: settled.promise, cancel };
  const binding = {
    send: vi.fn(() => eventResult.promise), beginSend: vi.fn(() => eventHandle),
    query: vi.fn(() => ({ result: queryResult.promise, settled: settled.promise, cancel })),
    negentropy: vi.fn(() => ({ result: negResult.promise, settled: settled.promise, cancel })),
    pause() {}, close: vi.fn(async () => {}), retired: retired.promise, subscribeConnection: () => () => {},
  };
  const upload = vi.fn(() => eventHandle), ports = { build: scope.build, post, binding: () => binding, upload };
  const service = createSyncWorkerService(ports), s = scenario(); s.standardFamily(); const event = s.events[0]!;
  const filter = { kinds: [4460], authors: ['aa'.repeat(32)], '#v': ['bb'.repeat(16)] };
  const input = kind === 'ordinary' || kind === 'owned' ? { type: kind === 'ordinary' ? 'publish' : 'publish-owned', eventId: event.id, wire: wireJson(event) }
    : kind === 'upload' ? { type: 'upload', endpoint: 'https://media.fixture.example', sha256: 'cc'.repeat(32), declaredSize: 128, body: new ArrayBuffer(128) }
      : kind === 'query' ? { type: 'query-start', filter: { ...filter, limit: 10 } } : { type: 'neg-start', filter, initial: '61' };
  const start = () => service.receive({ scope, request: 'work-1', endpoint, ...input });
  service.receive({ type: 'init', scope, relays: [endpoint], media: ['https://media.fixture.example'] });
  const dispatch = kind === 'ordinary' ? binding.send : kind === 'owned' ? binding.beginSend : kind === 'upload' ? upload : kind === 'query' ? binding.query : binding.negentropy;
  const messages = (type: string) => post.mock.calls.map(([m]) => m).filter(m => m.type === type);
  const logical = () => {
    eventResult.resolve({ kind: 'accepted' });
    queryResult.resolve({ stop: { kind: 'unavailable', reason: 'closed' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
    negResult.resolve({ stop: { kind: 'unavailable', reason: 'closed' }, sentFrames: 0, receivedFrames: 0, binaryBytes: 0 });
  };
  return { eventResult, queryResult, negResult, eventHandle, settled, retired, post, cancel, binding, upload, ports, service, start, dispatch, messages, logical };
}

it.each<WorkKind>(['ordinary', 'owned', 'upload', 'query', 'neg'])('joins actual %s bodies separately from logical close and pool sockets', async kind => {
  const h = workHarness(kind); h.start(); expect(h.dispatch).toHaveBeenCalledOnce(); h.service.receive(retire);
  h.retired.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(0);
  h.logical(); await flush(); if (kind !== 'ordinary') expect(h.messages('pool-retired')).toHaveLength(0);
  h.settled.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(1);
  h.start(); expect(h.dispatch).toHaveBeenCalledOnce();
});

it.each<WorkKind>(['owned', 'upload', 'query', 'neg'])('adopts a late %s handle after its constructor reenters graceful retirement', async kind => {
  const h = workHarness(kind), reenter = () => h.service.receive(retire);
  if (kind === 'owned') h.binding.beginSend.mockImplementation(() => { reenter(); return h.eventHandle; });
  else if (kind === 'upload') h.upload.mockImplementation(() => { reenter(); return h.eventHandle; });
  else if (kind === 'query') h.binding.query.mockImplementation(() => { reenter(); return { result: h.queryResult.promise, settled: h.settled.promise, cancel: h.cancel }; });
  else h.binding.negentropy.mockImplementation(() => { reenter(); return { result: h.negResult.promise, settled: h.settled.promise, cancel: h.cancel }; });
  h.start(); h.retired.resolve(); h.logical(); await flush(); expect(h.messages('pool-retired')).toHaveLength(0);
  h.settled.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(1); expect(h.messages('ready')).toHaveLength(1);
});

it.each<WorkKind>(['owned', 'upload', 'query', 'neg'])('retains a failed actual %s terminal even after the pool retires', async kind => {
  const h = workHarness(kind); h.start(); h.service.receive(retire); h.retired.resolve(); h.settled.reject(false); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0); expect(h.messages('pool-retirement-failed')).toHaveLength(1);
  h.logical(); await flush(); expect(h.messages('pool-retired')).toHaveLength(0);
});

it.each<WorkKind>(['ordinary', 'owned', 'upload', 'query', 'neg'])('keeps unknown %s construction failure sticky', async kind => {
  const h = workHarness(kind); h.dispatch.mockImplementation(() => { throw false; });
  h.start(); h.service.receive(retire); h.retired.resolve(); h.logical(); h.settled.resolve(); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0); expect(h.messages('pool-retirement-failed')).toHaveLength(1);
});

it.each(['upload', 'query'] as const)('captures a thrown %s availability getter as retirement uncertainty', async kind => {
  const h = workHarness(kind);
  Object.defineProperty(kind === 'upload' ? h.ports : h.binding, kind, { get() { throw false; } });
  expect(h.start).not.toThrow(); h.service.receive(retire); h.retired.resolve(); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0); expect(h.messages('pool-retirement-failed')).toHaveLength(1);
});

it.each<WorkKind>(['upload', 'query', 'neg'])('joins asynchronous operation cancellation for %s', async kind => {
  const h = workHarness(kind), cleanup = deferred<void>(); h.cancel.mockImplementation(() => cleanup.promise);
  h.start(); h.service.receive(retire); h.retired.resolve(); h.logical(); h.settled.resolve(); await flush();
  expect(h.messages('pool-retired')).toHaveLength(0);
  cleanup.resolve(); await flush(); expect(h.messages('pool-retired')).toHaveLength(1);
});
