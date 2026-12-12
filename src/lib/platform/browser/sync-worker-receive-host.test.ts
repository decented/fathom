import { describe, expect, it, vi } from 'vitest';
import { SyncWorkerRetirementError } from './sync-worker-retirement';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { FiniteFactQuery } from '../../core/sync/finite-receive-types';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary } from '../../app/finite-receive';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from './sync-worker-host';
import { parseHostSyncMessage, parseWorkerSyncMessage, validFiniteFactFilter, type HostSyncMessage, type WorkerScope } from './sync-worker-protocol';

const ENDPOINT = 'wss://relay.example', OTHER = 'wss://other.example';
const target = (id: string) => ({ id, url: id, aliases: [id] });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const summary = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: 1, receivedBytes: 4, deliveredEvents: 1, relayComplete: 'unverified' });
const query = (): FiniteFactQuery => ({ endpoint: ENDPOINT, filter: { kinds: [4460], authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } });
function harness() {
  const sent: HostSyncMessage[] = [], messages = new Set<(value: unknown) => void>();
  const endpoint: SyncWorkerEndpoint = { post: (value) => { sent.push(structuredClone(value)); }, onMessage: (fn) => { messages.add(fn); return () => { messages.delete(fn); }; }, onFailure: () => () => {}, terminate: vi.fn() };
  const scope = (): WorkerScope => sent.filter((m) => m.type === 'init').at(-1)!.scope;
  const emit = (value: unknown) => { for (const fn of [...messages]) fn(value); };
  const start = vi.fn(async (_signal: AbortSignal) => endpoint), clock = fakeClock();
  let active = true, revision = 'record-1', nonce = 0;
  const config = vi.fn(() => ({ revision, relays: [target(ENDPOINT), target(OTHER)], media: [], invalid: [] }));
  const instance = vi.fn(() => (++nonce).toString(16).padStart(32, '0'));
  const transport = createSyncWorkerTransport({ start, instance, build: 'build', timers: clock, active: () => active, configuration: config, authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) });
  const callbacks: FiniteFactReceiveCallbacks = { batch: vi.fn<FiniteFactReceiveCallbacks['batch']>(async () => 'ack'), authenticate: vi.fn<FiniteFactReceiveCallbacks['authenticate']>(async () => ({ kind: 'unavailable', reason: 'closed' })) };
  const receive = (q = query(), signal = new AbortController().signal) => transport.receive(q, callbacks, signal);
  const ready = async () => { await flush(); emit({ type: 'ready', scope: scope() }); await flush(); };
  const current = () => sent.filter((m) => m.type === 'query-start').at(-1)!;
  const response = (type: string, extra: Record<string, unknown> = {}) => emit({ type, scope: scope(), request: current().request, ...extra });
  const finish = async () => { response('query-result', { result: summary() }); response('query-settled'); await flush(); };
  return { sent, endpoint, emit, start, instance, clock, config, transport, callbacks, receive, ready, current, response, finish, scope, setRevision(v: string) { revision = v; }, setActive(v: boolean) { active = v; } };
}

describe('finite receive worker host', () => {
  it('owns an already-read ID list before a later filter getter mutates it', async () => {
    const h = harness(), ids = ['ef'.repeat(32)], q = { endpoint: ENDPOINT, filter: { ...query().filter, ids, get limit() { ids[0] = 'ff'.repeat(32); return 128; } } };
    const op = h.receive(q); await h.ready(); expect((h.current().filter as FiniteFactQuery['filter']).ids).toEqual(['ef'.repeat(32)]);
    await h.finish(); await op.settled; await h.transport.close();
  });
  it('never dispatches a refined query after an old-protocol ready response', async () => {
    const h = harness(), op = h.receive({ ...query(), filter: { ...query().filter, ids: ['ef'.repeat(32)] } }); await flush();
    h.emit({ type: 'ready', scope: { ...h.scope(), protocol: 3 } }); await flush();
    expect(h.sent.some(message => message.type === 'query-start')).toBe(false);
    await h.clock.advance(10000); await op.result; await op.settled;
    expect(h.sent.some(message => message.type === 'query-start')).toBe(false); expect(h.endpoint.terminate).toHaveBeenCalledOnce(); await h.transport.close();
  });
  it('reserves before requested-ID getters and checks callback-caused retirement before startup', async () => {
    const h = harness(); let nested: ReturnType<typeof h.receive> | undefined;
    const ids = ['ef'.repeat(32)]; Object.defineProperty(ids, 0, { get() { nested = h.receive(); h.transport.pause(); return 'ef'.repeat(32); } });
    const op = h.receive({ ...query(), filter: { ...query().filter, ids } });
    expect((await op.result).stop.kind).toBe('unavailable'); await op.settled;
    expect((await nested!.result).stop).toEqual({ kind: 'unavailable', reason: 'busy' }); await nested!.settled;
    expect(h.start).not.toHaveBeenCalled(); await h.transport.close();
  });
  it('preserves owned exact IDs and every conjunctive constraint before worker startup', async () => {
    const h = harness(), ids = ['ef'.repeat(32)], q = { ...query(), filter: { ...query().filter, ids, since: 1, until: 2 } };
    ids[Symbol.iterator] = () => { throw Error('caller iterator'); };
    const op = h.receive(q); ids[0] = 'ff'.repeat(32); await h.ready();
    expect(h.current().filter).toEqual({ ...query().filter, ids: ['ef'.repeat(32)], since: 1, until: 2 }); expect(h.scope().protocol).toBe(5);
    await h.finish(); await op.settled; await h.transport.close();
  });
  it('refuses invalid IDs before startup instead of stripping the refinement', async () => {
    for (const ids of [[], Array(257).fill('ab'.repeat(32)), ['ab'.repeat(32), 'ab'.repeat(32)]]) {
      const h = harness(), op = h.receive({ ...query(), filter: { ...query().filter, ids } });
      expect((await op.result).stop.kind).toBe('unavailable'); await op.settled; expect(h.start).not.toHaveBeenCalled(); await h.transport.close();
    }
  });
  it('starts only explicitly, copies the fixed query and waits for ready', async () => {
    const h = harness(), q = query(); expect(h.start).not.toHaveBeenCalled(); const op = h.receive(q);
    (q.filter.authors as string[])[0] = 'ef'.repeat(32); await flush(); expect(h.sent.map((m) => m.type)).toEqual(['init']);
    await h.ready(); expect((h.current().filter as FiniteFactQuery['filter']).authors).toEqual(['ab'.repeat(32)]); expect(h.current()).not.toHaveProperty('operation');
    await h.finish(); expect(await op.result).toEqual(summary()); await op.settled; await h.transport.close();
  });

  it('retains query admission from logical result until exact physical settlement and reuses a healthy worker', async () => {
    const h = harness(), op = h.receive(); await h.ready(); h.response('query-result', { result: summary() }); expect(await op.result).toEqual(summary());
    expect((await h.receive().result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    h.response('query-settled'); await op.settled;
    const next = h.receive(); await flush(); expect(h.start).toHaveBeenCalledOnce(); await h.finish(); await next.settled; expect(h.endpoint.terminate).not.toHaveBeenCalled(); await h.transport.close();
  });

  it('only grants the next batch after actual callback settlement', async () => {
    const h = harness(), held = deferred<'ack'>(); vi.mocked(h.callbacks.batch).mockImplementation(() => held.promise);
    const op = h.receive(); await h.ready(); h.response('query-batch', { sequence: 1, wires: ['wire'] }); await flush();
    expect(h.callbacks.batch).toHaveBeenCalledOnce(); expect(h.sent.filter((m) => m.type === 'query-batch-result')).toHaveLength(0);
    held.resolve('ack'); await flush(); expect(h.sent.at(-1)).toMatchObject({ type: 'query-batch-result', sequence: 1, result: 'ack' });
    h.response('query-batch', { sequence: 2, wires: ['next'] }); await flush(); expect(h.callbacks.batch).toHaveBeenCalledTimes(2);
    await h.finish(); await op.settled; await h.transport.close();
  });

  it('cancels duplicate/skipped batches without starting another callback', async () => {
    for (const sequence of [1, 3]) {
      const h = harness(), held = deferred<'ack'>(); vi.mocked(h.callbacks.batch).mockImplementation(() => held.promise);
      const op = h.receive(); await h.ready(); h.response('query-batch', { sequence: 1, wires: ['wire'] }); await flush(); h.response('query-batch', { sequence, wires: ['never'] });
      expect((await op.result).stop.kind).toBe('unavailable'); expect(h.callbacks.batch).toHaveBeenCalledOnce();
      h.response('query-settled'); held.resolve('ack'); await op.settled; expect(h.sent.filter((m) => m.type === 'query-batch-result')).toHaveLength(0); await h.transport.close();
    }
  });

  it('an abandoned query keeps admission while an actual host ingress is blocked and leaves the Worker running', async () => {
    const h = harness(), held = deferred<'ack'>(); vi.mocked(h.callbacks.batch).mockImplementation(() => held.promise);
    const op = h.receive(); await h.ready(); h.response('query-batch', { sequence: 1, wires: ['wire'] }); await flush(); op.cancel(); await h.clock.advance(2000);
    expect(h.endpoint.terminate).not.toHaveBeenCalled(); expect((await h.receive().result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    let done = false; void op.settled.then(() => { done = true; }); await flush(); expect(done).toBe(false);
    held.resolve('ack'); await op.settled; const next = h.receive(); await h.ready(); await h.finish(); await next.settled; await h.transport.close();
  });

  it('drops cross-lane, foreign scope and foreign endpoint messages before callback dispatch', async () => {
    const h = harness(), op = h.receive(); await h.ready();
    h.emit({ type: 'query-batch', scope: { ...h.scope(), instance: 'ef'.repeat(16) }, request: h.current().request, sequence: 1, wires: ['foreign'] });
    h.response('authenticate', { endpoint: ENDPOINT, authId: 'wrong-lane', challenge: 'secret' });
    h.response('query-authenticate', { endpoint: OTHER, authId: 'wrong-endpoint', challenge: 'secret' });
    h.response('result', { outcome: { kind: 'accepted' } }); h.response('upload-settled', { sha256: 'ab'.repeat(32), declaredSize: 4 }); await flush();
    expect(h.callbacks.batch).not.toHaveBeenCalled(); expect(h.callbacks.authenticate).not.toHaveBeenCalled();
    await h.finish(); await op.settled; await h.transport.close();
  });

  it('aborts superseded query AUTH and never sends late replies after cancellation', async () => {
    const h = harness(), held = deferred<Awaited<ReturnType<FiniteFactReceiveCallbacks['authenticate']>>>(); vi.mocked(h.callbacks.authenticate).mockImplementation(() => held.promise);
    const op = h.receive(); await h.ready(); h.response('query-authenticate', { endpoint: ENDPOINT, authId: 'auth-1', challenge: 'one' }); await flush();
    h.response('query-authenticate', { endpoint: ENDPOINT, authId: 'auth-2', challenge: 'two' }); await flush(); expect(vi.mocked(h.callbacks.authenticate).mock.calls[0]![1].aborted).toBe(true);
    op.cancel(); held.resolve({ kind: 'signed', eventId: 'ef'.repeat(32), eventWire: 'private-auth' }); await flush(); expect(h.sent.filter((m) => m.type === 'query-auth-result')).toHaveLength(0);
    h.response('query-settled'); await op.settled; await h.transport.close();
  });

  it('installs the newest AUTH owner before abort listeners can reenter with another challenge', async () => {
    const h = harness(), held = deferred<Awaited<ReturnType<FiniteFactReceiveCallbacks['authenticate']>>>();
    vi.mocked(h.callbacks.authenticate).mockImplementation((challenge, signal) => {
      if (challenge === 'A') signal.addEventListener('abort', () => h.response('query-authenticate', { endpoint: ENDPOINT, authId: 'auth-C', challenge: 'C' }), { once: true });
      return held.promise;
    });
    const op = h.receive(); await h.ready(); h.response('query-authenticate', { endpoint: ENDPOINT, authId: 'auth-A', challenge: 'A' }); await flush();
    h.response('query-authenticate', { endpoint: ENDPOINT, authId: 'auth-B', challenge: 'B' }); await flush();
    expect(vi.mocked(h.callbacks.authenticate).mock.calls.map(([challenge]) => challenge)).toEqual(['A', 'C']);
    expect(vi.mocked(h.callbacks.authenticate).mock.calls[1]![1].aborted).toBe(false);
    op.cancel(); expect(vi.mocked(h.callbacks.authenticate).mock.calls[1]![1].aborted).toBe(true);
    held.resolve({ kind: 'unavailable', reason: 'cancelled' }); h.response('query-settled'); await op.settled; await h.transport.close();
  });

  it('keeps an abort-resistant actual AUTH callback quarantined after worker settlement', async () => {
    const h = harness(), held = deferred<Awaited<ReturnType<FiniteFactReceiveCallbacks['authenticate']>>>(); vi.mocked(h.callbacks.authenticate).mockImplementation(() => held.promise);
    const op = h.receive(); await h.ready(); h.response('query-authenticate', { endpoint: ENDPOINT, authId: 'auth-1', challenge: 'one' }); await flush(); op.cancel(); h.response('query-settled');
    expect((await h.receive().result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    held.resolve({ kind: 'unavailable', reason: 'cancelled' }); await op.settled; expect(h.sent.filter((m) => m.type === 'query-auth-result')).toHaveLength(0); await h.transport.close();
  });

  it('reserves before configuration callbacks can reenter admission', async () => {
    const h = harness(); let nested!: ReturnType<typeof h.receive>;
    h.config.mockImplementationOnce(() => { nested = h.receive(); return { revision: 'record-1', relays: [target(ENDPOINT)], media: [], invalid: [] }; });
    const op = h.receive(); expect((await nested.result).stop).toEqual({ kind: 'unavailable', reason: 'busy' }); await h.ready(); await h.finish(); await op.settled; await h.transport.close();
  });

  it('runs publications on the queried relay and another relay beside the one query', async () => {
    const h = harness(), op = h.receive(); await h.ready();
    const send = (endpoint: string) => h.transport.send({ endpoint: target(endpoint), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: 'wire' } }, new AbortController().signal);
    const same = send(ENDPOINT), other = send(OTHER); await flush();
    expect(await send(ENDPOINT)).toMatchObject({ kind: 'error', code: 'protocol' }); // same event, same endpoint stays exclusive
    for (const sent of h.sent.filter((m) => m.type === 'publish')) h.emit({ type: 'result', scope: h.scope(), request: sent.request, outcome: { kind: 'accepted' } });
    expect(await same).toEqual({ kind: 'accepted' }); expect(await other).toEqual({ kind: 'accepted' });
    expect(h.sent.filter((m) => m.type === 'publish').map((m) => m.endpoint)).toEqual([ENDPOINT, OTHER]);
    await h.finish(); await op.settled; await h.transport.close();
  });

  it('never starts a worker when instance callback cancels the sole admitted query', async () => {
    const h = harness(), controller = new AbortController();
    h.instance.mockImplementationOnce(() => { controller.abort(); return 'ab'.repeat(16); });
    const op = h.receive(query(), controller.signal); expect((await op.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await op.settled;
    expect(h.start).not.toHaveBeenCalled(); expect(h.endpoint.terminate).not.toHaveBeenCalled(); await h.transport.close();
  });

  // Spec 05 §6 (the owner's ruling of 3 November): the startup's cleanup is still awaited, and a failed termination poisons the pool, but the read then ends with it.
  it('holds physical startup cleanup after cancellation, poisons on uncertain termination and then settles the read', async () => {
    const h = harness(), start = deferred<SyncWorkerEndpoint>(); h.start.mockImplementation(() => start.promise);
    const op = h.receive(); let settled = false; void op.settled.then(() => { settled = true; }); await flush(); op.cancel(); expect((await h.receive().result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    await flush(); expect(settled).toBe(false);
    vi.mocked(h.endpoint.terminate).mockImplementation(() => { throw Error('private failure'); }); start.resolve(h.endpoint); await flush();
    expect(settled).toBe(true);
    expect((await h.receive().result).stop).toEqual({ kind: 'unavailable', reason: 'closed' }); await h.transport.close();
  });

  it('a pause during a held startup still waits for that startup before the read settles', async () => {
    const h = harness(), start = deferred<SyncWorkerEndpoint>(); h.start.mockImplementation(() => start.promise);
    const op = h.receive(); let settled = false; void op.settled.then(() => { settled = true; }); await flush();
    h.transport.pause(); await flush();
    expect((await op.result).stop.kind).toBe('unavailable'); expect(settled).toBe(false);
    start.resolve(h.endpoint); await flush(); expect(settled).toBe(true); await h.transport.close();
  });
  it('a startup whose Worker failed to terminate ends the read, claiming nothing, and poisons the pool', async () => {
    const h = harness(); h.start.mockRejectedValue(new SyncWorkerRetirementError());
    const op = h.receive(); let settled = false; void op.settled.then(() => { settled = true; }); await flush();
    expect((await op.result).stop.kind).toBe('unavailable'); expect(settled).toBe(true);
    expect((await h.receive().result).stop).toEqual({ kind: 'unavailable', reason: 'closed' }); await h.transport.close();
  });

  it('retains a logical bounded result while the final batch physically settles', async () => {
    const h = harness(), held = deferred<'ack'>(); vi.mocked(h.callbacks.batch).mockImplementation(() => held.promise);
    const op = h.receive(); await h.ready(); h.response('query-batch', { sequence: 1, wires: ['wire'] }); await flush(); h.response('query-result', { result: { ...summary(), stop: { kind: 'bounded', reason: 'event-limit' } } });
    expect((await op.result).stop).toEqual({ kind: 'bounded', reason: 'event-limit' }); h.response('query-settled'); held.resolve('ack'); await op.settled; await h.transport.close();
  });

  it('rechecks active configuration and uses one non-sliding grace that abandons only the query', async () => {
    const h = harness(), op = h.receive(); await h.ready(); h.setRevision('changed'); h.response('query-batch', { sequence: 1, wires: ['never'] });
    await op.settled; expect(h.callbacks.batch).not.toHaveBeenCalled(); expect(h.endpoint.terminate).toHaveBeenCalledOnce();
    const next = h.receive(); await h.ready(); next.cancel(); await h.clock.advance(1500); next.cancel(); await h.clock.advance(500); await next.settled; expect(h.endpoint.terminate).toHaveBeenCalledTimes(1); await h.transport.close();
  });
});

describe('protocol5 receive closed boundary', () => {
  const scope: WorkerScope = { protocol: 5, instance: 'ab'.repeat(16), revision: 'record', build: 'build' };
  const base = { scope, request: 'query-1' };
  it('requires protocol5 and exact nonempty unique full IDs alongside mandatory kind/authors/tiers', () => {
    const start = { type: 'query-start', ...base, ...query(), filter: { ...query().filter, ids: ['ef'.repeat(32)] } };
    expect(parseHostSyncMessage(start)).not.toBeNull();
    expect(parseHostSyncMessage({ ...start, scope: { ...scope, protocol: 3 } })).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'ready', scope: { ...scope, protocol: 3 } })).toBeNull();
    for (const ids of [undefined, null, [], Array(1), Array(257).fill('ef'.repeat(32)), ['ef'.repeat(32), 'ef'.repeat(32)], ['e'.repeat(63)], ['E'.repeat(64)]]) expect(validFiniteFactFilter({ ...query().filter, ids })).toBe(false);
    expect(validFiniteFactFilter({ ids: ['ef'.repeat(32)], limit: 128 })).toBe(false);
    expect(validFiniteFactFilter({ ...query().filter, ids: Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(64, '0')) })).toBe(true);
  });
  it('accepts only exact query, batch, result and settlement fields', () => {
    const start = { type: 'query-start', ...base, ...query() };
    expect(parseHostSyncMessage(start)).not.toBeNull();
    for (const value of [{ ...start, token: {} }, { ...start, scope: { ...scope, protocol: 2 } }, { ...start, filter: { ...query().filter, kinds: [1059] } }]) expect(parseHostSyncMessage(value)).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'query-result', ...base, result: summary() })).not.toBeNull();
    expect(parseWorkerSyncMessage({ type: 'query-settled', ...base })).not.toBeNull();
    expect(parseWorkerSyncMessage({ type: 'query-settled', ...base, result: summary() })).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'query-result', ...base, result: { ...summary(), relayComplete: 'complete' } })).toBeNull();
  });
  it('bounds authors/tiers/time and forbids sparse, duplicate and arbitrary filters', () => {
    const f = query().filter;
    for (const value of [{ ...f, authors: [] }, { ...f, authors: Array(1) }, { ...f, authors: [f.authors[0], f.authors[0]] }, { ...f, authors: Array.from({ length: 2049 }, (_, i) => i.toString(16).padStart(64, '0')) },
      { ...f, '#v': [] }, { ...f, '#v': Array.from({ length: 513 }, (_, i) => i.toString(16).padStart(32, '0')) }, { ...f, since: 2, until: 1 }, { ...f, since: -1 }, { ...f, limit: 257 }, { ...f, extra: true }]) expect(validFiniteFactFilter(value)).toBe(false);
    expect(validFiniteFactFilter({ ...f, since: 0, until: 0, limit: 256 })).toBe(true);
  });
  it('caps query challenge UTF8 independently of legacy publication AUTH', () => {
    expect(parseWorkerSyncMessage({ type: 'query-authenticate', ...base, endpoint: ENDPOINT, authId: 'auth-1', challenge: '字'.repeat(342) })).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'query-authenticate', ...base, endpoint: ENDPOINT, authId: 'auth-1', challenge: 'x'.repeat(1024) })).not.toBeNull();
    expect(parseWorkerSyncMessage({ type: 'authenticate', ...base, endpoint: ENDPOINT, authId: 'auth-1', challenge: '字'.repeat(342) })).not.toBeNull();
  });
  it('enforces independent event and batch UTF8 caps and positive credit sequences', () => {
    const batch = { type: 'query-batch', ...base, sequence: 1, wires: ['wire'] };
    expect(parseWorkerSyncMessage(batch)).not.toBeNull();
    for (const value of [{ ...batch, sequence: 0 }, { ...batch, sequence: 1.5 }, { ...batch, wires: [] }, { ...batch, wires: Array(33).fill('x') }, { ...batch, wires: ['字'.repeat(800000)] }, { ...batch, wires: Array(3).fill('x'.repeat(2 * 1024 * 1024)) }, { ...batch, token: {} }]) expect(parseWorkerSyncMessage(value)).toBeNull();
    expect(parseWorkerSyncMessage({ ...batch, wires: ['x'.repeat(2 * 1024 * 1024)] })).not.toBeNull();
  });

  it('reads identity-addressed wraps with identity-query-start, and ends the read as a protocol error if the Worker asks to authenticate it (spec 05 §6)', async () => {
    const h = harness();
    const filter = { kinds: [1059] as const, '#p': ['c'.repeat(64)] as const, limit: 32, since: 0 };
    const op = h.transport.receiveIdentity({ endpoint: ENDPOINT, filter }, { batch: h.callbacks.batch }, new AbortController().signal);
    await h.ready();
    const started = h.sent.filter((m) => m.type === 'identity-query-start').at(-1)!;
    expect(started).toMatchObject({ endpoint: ENDPOINT, filter });
    expect(h.sent.some((m) => m.type === 'query-start')).toBe(false);
    h.emit({ type: 'query-authenticate', scope: h.scope(), request: (started as { request: string }).request, authId: 'auth-1', endpoint: ENDPOINT, challenge: 'x' }); await flush();
    expect((await op.result).stop).toEqual({ kind: 'error', code: 'protocol' });
    expect(h.callbacks.authenticate).not.toHaveBeenCalled();
    expect(h.sent.some((m) => m.type === 'query-auth-result')).toBe(false);
    h.emit({ type: 'query-settled', scope: h.scope(), request: (started as { request: string }).request }); await flush();
    await op.settled; await h.transport.close();
  });
});
