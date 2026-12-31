import { describe, expect, it, vi } from 'vitest';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import { createSyncWorkerPool, createSyncWorkerTransport, type SyncWorkerEndpoint } from './sync-worker-host';
import type { FiniteFactReceiveCallbacks } from '../../app/finite-receive';
import { parseHostSyncMessage, parseWorkerSyncMessage, type HostSyncMessage, type WorkerScope } from './sync-worker-protocol';

const ENDPOINT = 'wss://relay.example', OTHER = 'wss://other.example';
const target = (id: string) => ({ id, url: id, aliases: [id] });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function worker() {
  const sent: HostSyncMessage[] = [], messages = new Set<(value: unknown) => void>(), failures = new Set<() => void>();
  const port: SyncWorkerEndpoint = { post: (message) => { sent.push(message); }, onMessage: (fn) => { messages.add(fn); return () => { messages.delete(fn); }; },
    onFailure: (fn) => { failures.add(fn); return () => { failures.delete(fn); }; }, terminate: vi.fn() };
  const scope = (): WorkerScope => sent.find((message) => message.type === 'init')!.scope;
  const emit = (message: unknown) => { for (const fn of [...messages]) fn(message); };
  const publish = () => sent.filter((message) => message.type === 'publish').at(-1)!;
  return { port, sent, emit, scope, publish, listeners: () => messages.size + failures.size,
    ready: () => emit({ type: 'ready', scope: scope() }), fail: () => { for (const fn of [...failures]) fn(); } };
}
function harness() {
  const w = worker(), clock = fakeClock();
  let active = true, configuration: { revision: string; relays: ReturnType<typeof target>[] } | null = { revision: 'record-1', relays: [target(ENDPOINT), target(OTHER)] };
  const start = vi.fn(async (_signal: AbortSignal): Promise<SyncWorkerEndpoint> => w.port);
  const authenticate = vi.fn(async (_input: { endpoint: string; challenge: string }, _signal: AbortSignal): Promise<RelayAuthResult> => ({ kind: 'unavailable', reason: 'closed' }));
  let nonce = 0;
  const instance = vi.fn(() => (++nonce).toString(16).padStart(32, '0'));
  const transport = createSyncWorkerTransport({ start, instance, build: 'fixture-build', timers: clock,
    active: () => active, configuration: () => configuration, authenticate });
  const send = (controller = new AbortController(), endpoint = ENDPOINT) => ({ controller,
    result: transport.send({ endpoint: target(endpoint), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } }, controller.signal) });
  const ready = async () => { await flush(); w.ready(); await flush(); };
  const auth = (authId: string, challenge = authId) => w.emit({ type: 'authenticate', scope: w.scope(), request: w.publish().request, endpoint: ENDPOINT, authId, challenge });
  return { w, clock, start, instance, authenticate, transport, send, ready, auth, setActive: (v: boolean) => { active = v; }, setConfiguration: (v: typeof configuration) => { configuration = v; } };
}

describe('ciphertext worker host boundary', () => {
  it('starts lazily, shares startup, waits for ready and sends unchanged wire with no session token', async () => {
    const h = harness(); expect(h.start).not.toHaveBeenCalled();
    const a = h.send(), b = h.send(new AbortController(), OTHER); await flush();
    expect(h.start).toHaveBeenCalledTimes(1); expect(h.w.sent.map((value) => value.type)).toEqual(['init']);
    await h.ready();
    const publications = h.w.sent.filter((value) => value.type === 'publish');
    expect(publications).toHaveLength(2); expect(publications[0]).toMatchObject({ wire: '{"fixture":"stored wire"}', eventId: 'ab'.repeat(32) });
    expect(publications[0]).not.toHaveProperty('token');
    for (const message of publications) h.w.emit({ type: 'result', scope: h.w.scope(), request: message.request, outcome: { kind: 'accepted' } });
    expect(await a.result).toEqual({ kind: 'accepted' }); expect(await b.result).toEqual({ kind: 'accepted' });
    await h.transport.close();
  });

  it('rejects stale scopes, malformed outcomes and results before the matching build handshake', async () => {
    const h = harness(), a = h.send(); await flush();
    h.w.emit({ type: 'result', scope: h.w.scope(), request: 'request-1', outcome: { kind: 'accepted' } });
    await h.ready(); const request = h.w.publish().request;
    h.w.emit({ type: 'result', scope: { ...h.w.scope(), build: 'old-build' }, request, outcome: { kind: 'accepted' } });
    h.w.emit({ type: 'result', scope: h.w.scope(), request, outcome: { kind: 'accepted', truthy: true } });
    let settled = false; void a.result.then(() => { settled = true; }); await flush(); expect(settled).toBe(false);
    h.w.emit({ type: 'result', scope: h.w.scope(), request, outcome: { kind: 'accepted' } }); expect(await a.result).toEqual({ kind: 'accepted' });
    await h.transport.close();
  });

  it('cancels promptly during a stuck startup and terminates its late worker', async () => {
    const h = harness(), gate = deferred<SyncWorkerEndpoint>(); h.start.mockImplementation(() => gate.promise);
    const a = h.send(); await flush(); a.controller.abort();
    expect(await a.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.start.mock.calls[0]![0].aborted).toBe(true);
    gate.resolve(h.w.port); await flush(); expect(h.w.port.terminate).toHaveBeenCalledTimes(1); expect(h.w.sent).toHaveLength(0);
    await h.transport.close();
  });

  it('bounds a missing handshake and an abort-resistant operation without waiting for worker cleanup', async () => {
    const h = harness(), a = h.send(); await flush(); await h.clock.advance(10_000);
    expect(await a.result).toEqual({ kind: 'error', code: 'timeout' }); expect(h.w.port.terminate).toHaveBeenCalledTimes(1);
    const h2 = harness(), b = h2.send(); await h2.ready(); await h2.clock.advance(90_000);
    expect(await b.result).toEqual({ kind: 'error', code: 'timeout' }); expect(h2.w.sent.at(-1)?.type).toBe('cancel');
    await h.transport.close(); await h2.transport.close();
  });

  it('keeps a ready worker across first-connection cancellation and ignores late acknowledgements', async () => {
    const h = harness(), a = h.send(); await h.ready(); const first = h.w.publish();
    const notices: unknown[] = [];
    h.transport.subscribeConnection((event) => { notices.push(event); a.controller.abort(); });
    h.w.emit({ type: 'connected', scope: h.w.scope(), request: first.request, endpoint: ENDPOINT, connectionId: 'pool:1' });
    // The notice names the publication that rides the socket (spec 05 §5): its driver does not supersede that attempt.
    expect(notices).toEqual([{ endpoint: ENDPOINT, connectionId: expect.stringMatching(/-pool:1$/), eventIds: ['ab'.repeat(32)] }]);
    expect(await a.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.w.port.terminate).not.toHaveBeenCalled();
    const b = h.send(); await flush();
    h.w.emit({ type: 'result', scope: h.w.scope(), request: first.request, outcome: { kind: 'accepted' } });
    expect(h.start).toHaveBeenCalledTimes(1);
    h.w.emit({ type: 'result', scope: h.w.scope(), request: h.w.publish().request, outcome: { kind: 'accepted' } });
    expect(await b.result).toEqual({ kind: 'accepted' }); await h.transport.close();
  });

  it('aborts superseded AUTH requests and sends only the current endpoint/challenge result', async () => {
    const h = harness(), first = deferred<RelayAuthResult>(), second = deferred<RelayAuthResult>();
    h.authenticate.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const a = h.send(); await h.ready(); h.auth('auth-1', 'old'); await flush(); h.auth('auth-2', 'new'); await flush();
    expect(h.authenticate.mock.calls[0]![1].aborted).toBe(true);
    expect(h.authenticate.mock.calls[1]![0]).toEqual({ endpoint: ENDPOINT, challenge: 'new' });
    first.resolve({ kind: 'signed', eventId: 'cd'.repeat(32), eventWire: '{"old":true}' });
    second.resolve({ kind: 'signed', eventId: 'ef'.repeat(32), eventWire: '{"current":true}' }); await flush();
    const replies = h.w.sent.filter((message) => message.type === 'auth-result');
    expect(replies).toHaveLength(1); expect(replies[0]).toMatchObject({ authId: 'auth-2', result: { eventWire: '{"current":true}' } });
    h.transport.pause(); expect(await a.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(h.authenticate.mock.calls[1]![1].aborted).toBe(true); await h.transport.close();
  });

  it('keeps publication AUTH controller ownership when aborting A synchronously reenters C', async () => {
    const h = harness(), held = deferred<RelayAuthResult>();
    h.authenticate.mockImplementation((input, signal) => {
      if (input.challenge === 'A') signal.addEventListener('abort', () => h.auth('auth-C', 'C'), { once: true });
      return held.promise;
    });
    const op = h.send(); await h.ready(); h.auth('auth-A', 'A'); await flush(); h.auth('auth-B', 'B'); await flush();
    expect(h.authenticate.mock.calls.map(([input]) => input.challenge)).toEqual(['A', 'C']); expect(h.authenticate.mock.calls[1]![1].aborted).toBe(false);
    op.controller.abort(); expect(h.authenticate.mock.calls[1]![1].aborted).toBe(true); held.resolve({ kind: 'unavailable', reason: 'cancelled' });
    expect(await op.result).toMatchObject({ kind: 'unavailable' }); await h.transport.close();
  });

  it('bounds and deduplicates AUTH requests and refuses another endpoint', async () => {
    const h = harness(), a = h.send(); await h.ready();
    h.w.emit({ type: 'authenticate', scope: h.w.scope(), request: h.w.publish().request, endpoint: OTHER, authId: 'foreign', challenge: 'foreign' });
    h.auth('auth-1', ''); h.auth('auth-1', ''); await flush(); expect(h.authenticate).toHaveBeenCalledTimes(1);
    h.auth('auth-2'); h.auth('auth-3'); h.auth('auth-4');
    expect(await a.result).toEqual({ kind: 'error', code: 'protocol' }); await h.transport.close();
  });

  it('drops late AUTH on close and clears listeners even when termination throws', async () => {
    const h = harness(), signed = deferred<RelayAuthResult>(); h.authenticate.mockImplementation(() => signed.promise);
    const a = h.send(); await h.ready(); h.auth('auth-1'); await flush();
    vi.mocked(h.w.port.terminate).mockImplementation(() => { throw new Error('fixture cleanup failure'); });
    await h.transport.close(); expect(await a.result).toEqual({ kind: 'unavailable', reason: 'closed' }); expect(h.w.listeners()).toBe(0);
    signed.resolve({ kind: 'signed', eventId: 'cd'.repeat(32), eventWire: '{"late":true}' }); await flush();
    expect(h.w.sent.filter((message) => message.type === 'auth-result')).toHaveLength(0);
  });

  it('refuses dispatch outside the active configured attachment and abandons changed configuration', async () => {
    const h = harness(); h.setActive(false); expect(await h.send().result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.start).not.toHaveBeenCalled();
    h.setActive(true); expect(await h.send(new AbortController(), 'wss://unconfigured.example').result).toEqual({ kind: 'error', code: 'protocol' });
    const a = h.send(); await h.ready(); h.setConfiguration({ revision: 'record-2', relays: [target(ENDPOINT)] });
    h.w.emit({ type: 'result', scope: h.w.scope(), request: h.w.publish().request, outcome: { kind: 'accepted' } });
    expect(await a.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.w.port.terminate).toHaveBeenCalledTimes(1); await h.transport.close();
  });

  it('cleans partial listener registration when the next registration throws', async () => {
    const h = harness(); h.w.port.onFailure = () => { throw new Error('fixture listener registration failure'); };
    expect(await h.send().result).toEqual({ kind: 'error', code: 'connection' });
    expect(h.w.port.terminate).toHaveBeenCalledTimes(1); expect(h.w.listeners()).toBe(0); await h.transport.close();
  });

  it('contains synchronous timer/instance failures and releases the endpoint reservation', async () => {
    for (const failure of ['job-timer', 'startup-timer', 'instance'] as const) {
      const h = harness();
      if (failure === 'instance') h.instance.mockImplementationOnce(() => { throw new Error('fixture instance failure'); });
      else {
        const schedule = h.clock.schedule; let call = 0;
        vi.spyOn(h.clock, 'schedule').mockImplementation((ms, fn) => {
          if (++call === (failure === 'job-timer' ? 1 : 2)) throw new Error('fixture timer failure');
          return schedule(ms, fn);
        });
      }
      expect(await h.send().result).toEqual({ kind: 'error', code: 'connection' });
      const next = h.send(); await h.ready();
      h.w.emit({ type: 'result', scope: h.w.scope(), request: h.w.publish().request, outcome: { kind: 'accepted' } });
      expect(await next.result).toEqual({ kind: 'accepted' }); await h.transport.close();
    }
  });

  it('handles synchronous and asynchronous startup failures without retaining jobs', async () => {
    for (const synchronous of [true, false]) {
      const h = harness(); h.start.mockImplementation(() => { if (synchronous) throw new Error('fixture'); return Promise.reject(new Error('fixture')); });
      expect(await h.send().result).toEqual({ kind: 'error', code: 'connection' });
      await h.transport.close(); await h.clock.advance(100_000); expect(h.w.sent).toHaveLength(0);
    }
  });
});

describe('worker message parsers', () => {
  const scope: WorkerScope = { protocol: 5, instance: 'ab'.repeat(16), revision: 'record', build: 'build' };
  it('rejects unknown versions/fields, sparse endpoints, oversized frames and throwing objects', () => {
    const init = { type: 'init', scope, relays: [ENDPOINT], media: [] };
    expect(parseHostSyncMessage(init)).not.toBeNull();
    for (const value of [{ ...init, signer: {} }, { ...init, scope: { ...scope, protocol: 1 } }, { ...init, relays: Array(1) },
      { ...init, relays: Array(17).fill(ENDPOINT) }, { ...init, relays: [ENDPOINT, ENDPOINT] },
      { type: 'publish', scope, request: 'request-1', endpoint: ENDPOINT, eventId: 'ab'.repeat(32), wire: 'x'.repeat(1_048_577) },
      new Proxy({}, { get() { throw new Error('fixture'); } })]) expect(parseHostSyncMessage(value)).toBeNull();
    expect(parseWorkerSyncMessage({ type: 'authenticate', scope, request: 'request-1', authId: 'auth-1', endpoint: ENDPOINT, challenge: '' })).not.toBeNull();
    expect(parseWorkerSyncMessage({ type: 'result', scope, request: 'request-1', outcome: { kind: 'accepted', value: 1 } })).toBeNull();
    expect(parseWorkerSyncMessage(new Proxy({}, { get() { throw new Error('fixture'); } }))).toBeNull();
  });
});

function poolHarness() {
  const w = worker(), clock = fakeClock(), start = vi.fn(async (_signal: AbortSignal): Promise<SyncWorkerEndpoint> => w.port);
  let nonce = 0;
  const onPoison = vi.fn();
  const pool = createSyncWorkerPool({ start, build: 'fixture-build', instance: () => (++nonce).toString(16).padStart(32, '0'), onPoison });
  function view(relays: string[], revision = 'record-1') {
    let configuration = { revision, relays: relays.map(target) }, active = true;
    const authenticate = vi.fn(async (_input: { endpoint: string; challenge: string }, _signal: AbortSignal): Promise<RelayAuthResult> => ({ kind: 'unavailable', reason: 'closed' }));
    const transport = pool.attach({ timers: clock, active: () => active, configuration: () => configuration, authenticate });
    const send = (endpoint: string, eventId = 'ab'.repeat(32), controller = new AbortController()) =>
      transport.send({ endpoint: target(endpoint), payload: { kind: 'event', eventId, wire: '{"fixture":"stored wire"}' } }, controller.signal);
    return { transport, authenticate, send, setRelays(value: string[], next = configuration.revision + '-next') { configuration = { revision: next, relays: value.map(target) }; }, setActive(value: boolean) { active = value; } };
  }
  const publishes = () => w.sent.filter((message) => message.type === 'publish');
  const result = (request: string) => w.emit({ type: 'result', scope: w.scope(), request, outcome: { kind: 'accepted' } });
  return { w, clock, start, pool, view, publishes, result, onPoison, ready: async () => { await flush(); w.ready(); await flush(); } };
}

describe('one Worker pool shared by views', () => {
  it('two views share one Worker and a new endpoint reconfigures it in place', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), first = a.send(ENDPOINT); await h.ready();
    expect(h.w.sent.find((message) => message.type === 'init')).toMatchObject({ relays: [ENDPOINT], media: [], scope: { revision: 'pool' } });
    const b = h.view([ENDPOINT, OTHER]), second = b.send(OTHER, 'cd'.repeat(32)); await flush();
    expect(h.start).toHaveBeenCalledOnce(); expect(h.w.port.terminate).not.toHaveBeenCalled();
    expect(h.w.sent.map((message) => message.type)).toEqual(['init', 'publish', 'configure', 'publish']);
    expect(h.w.sent[2]).toMatchObject({ type: 'configure', scope: h.w.scope(), relays: [OTHER, ENDPOINT], media: [] });
    for (const message of h.publishes()) h.result(message.request);
    expect(await first).toEqual({ kind: 'accepted' }); expect(await second).toEqual({ kind: 'accepted' });
    await a.transport.close(); expect(h.w.port.terminate).not.toHaveBeenCalled();
    await b.transport.close(); expect(h.w.port.terminate).toHaveBeenCalledOnce();
  });

  it('a fresh socket\'s notice names to each view its own publications that ride it, not only the one the Worker reported it with', async () => {
    // Spec 05 §5: both publications go out on the one fresh socket; a view not told its own would supersede it and lose the relay's answer to it.
    const h = poolHarness(), a = h.view([ENDPOINT, OTHER]), b = h.view([ENDPOINT]), c = h.view([OTHER]);
    const one = a.send(ENDPOINT), two = b.send(ENDPOINT, 'cd'.repeat(32)), elsewhere = a.send(OTHER, 'ef'.repeat(32)); await h.ready();
    const notices = new Map<string, unknown[]>();
    for (const [name, view] of [['a', a], ['b', b], ['c', c]] as const) { notices.set(name, []); view.transport.subscribeConnection((event) => { notices.get(name)!.push(event); }); }
    const fromA = h.publishes().find((message) => message.endpoint === ENDPOINT)!;
    h.w.emit({ type: 'connected', scope: h.w.scope(), request: fromA.request, endpoint: ENDPOINT, connectionId: 'pool:1' }); await flush();
    const connectionId = expect.stringMatching(/-pool:1$/);
    expect(notices.get('a')).toEqual([{ endpoint: ENDPOINT, connectionId, eventIds: ['ab'.repeat(32)] }]);
    expect(notices.get('b')).toEqual([{ endpoint: ENDPOINT, connectionId, eventIds: ['cd'.repeat(32)] }]);
    expect(notices.get('c')).toEqual([{ endpoint: ENDPOINT, connectionId }]);
    for (const message of h.publishes()) h.result(message.request);
    await one; await two; await elsewhere; await h.pool.close();
  });

  it('a socket no publication opened is told to every view, with the publications of its own that will ride it', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT, OTHER]), b = h.view([ENDPOINT]), one = a.send(ENDPOINT), elsewhere = b.send(ENDPOINT, 'cd'.repeat(32)); await h.ready();
    h.result(h.publishes()[1]!.request); await elsewhere;
    const notices = new Map<string, unknown[]>();
    for (const [name, view] of [['a', a], ['b', b]] as const) { notices.set(name, []); view.transport.subscribeConnection((event) => { notices.get(name)!.push(event); }); }
    h.w.emit({ type: 'opened', scope: h.w.scope(), endpoint: ENDPOINT, connectionId: 'pool:2' });
    h.w.emit({ type: 'opened', scope: h.w.scope(), endpoint: 'wss://stranger.example', connectionId: 'pool:3' }); await flush();
    const connectionId = expect.stringMatching(/-pool:2$/);
    expect(notices.get('a')).toEqual([{ endpoint: ENDPOINT, connectionId, eventIds: ['ab'.repeat(32)] }]);
    expect(notices.get('b')).toEqual([{ endpoint: ENDPOINT, connectionId }]);
    h.result(h.publishes()[0]!.request); await one; await h.pool.close();
  });

  it('a view cannot use an endpoint only another view is configured for', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), b = h.view([OTHER]), held = b.send(OTHER); await h.ready();
    expect(await a.send(OTHER, 'cd'.repeat(32))).toEqual({ kind: 'error', code: 'protocol' });
    expect(h.publishes().map((message) => message.endpoint)).toEqual([OTHER]);
    a.setRelays([ENDPOINT], 'record-1'); a.transport.pause(); h.result(h.publishes()[0]!.request); await held; await h.pool.close();
  });

  it('routes AUTH to the view that admitted the job', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), b = h.view([ENDPOINT]), one = a.send(ENDPOINT), two = b.send(ENDPOINT, 'cd'.repeat(32)); await h.ready();
    const [fromA, fromB] = h.publishes();
    h.w.emit({ type: 'authenticate', scope: h.w.scope(), request: fromB!.request, endpoint: ENDPOINT, authId: 'auth-1', challenge: 'shared' }); await flush();
    expect(b.authenticate).toHaveBeenCalledWith({ endpoint: ENDPOINT, challenge: 'shared' }, expect.any(AbortSignal)); expect(a.authenticate).not.toHaveBeenCalled();
    expect(h.w.sent.at(-1)).toMatchObject({ type: 'auth-result', request: fromB!.request, authId: 'auth-1' });
    h.result(fromA!.request); h.result(fromB!.request); await one; await two; await h.pool.close();
  });

  it('pausing or reconfiguring one view cancels only its work in the running Worker', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), b = h.view([OTHER]), one = a.send(ENDPOINT), two = b.send(OTHER); await h.ready();
    const [fromA, fromB] = h.publishes();
    a.transport.pause(); expect(await one).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(h.w.sent.at(-1)).toMatchObject({ type: 'cancel', request: fromA!.request }); expect(h.w.port.terminate).not.toHaveBeenCalled();
    const three = a.send(ENDPOINT, 'ef'.repeat(32)); await flush(); const fromA2 = h.publishes().at(-1)!;
    a.setRelays([ENDPOINT]); h.w.emit({ type: 'connected', scope: h.w.scope(), request: fromB!.request, endpoint: OTHER, connectionId: 'c1' }); await flush();
    expect(await three).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.w.sent.some((message) => message.type === 'cancel' && message.request === fromA2.request)).toBe(true);
    expect(h.w.port.terminate).not.toHaveBeenCalled(); expect(h.start).toHaveBeenCalledOnce();
    h.result(fromB!.request); expect(await two).toEqual({ kind: 'accepted' }); await h.pool.close(); expect(h.w.port.terminate).toHaveBeenCalledOnce();
  });

  it("one view's stuck query is abandoned alone: another view's in-flight publish still lands and the Worker keeps running", async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), b = h.view([OTHER]);
    const callbacks: FiniteFactReceiveCallbacks = { batch: async () => 'ack', authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) };
    const op = a.transport.receive({ endpoint: ENDPOINT, filter: { kinds: [4460], authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } }, callbacks, new AbortController().signal); await h.ready();
    const started = h.w.sent.find((message) => message.type === 'query-start')!;
    await h.clock.advance(50_000); const held = b.send(OTHER); await flush();
    // The query's overall timeout, then its settlement grace, pass without any Worker settlement while B's publish is in flight.
    await h.clock.advance(50_000); expect((await op.result).stop).toEqual({ kind: 'error', code: 'timeout' });
    expect(h.w.sent.some((message) => message.type === 'cancel' && message.request === started.request)).toBe(true);
    await h.clock.advance(2_000); await op.settled;
    expect(h.w.port.terminate).not.toHaveBeenCalled(); expect(h.start).toHaveBeenCalledOnce();
    h.result(h.publishes()[0]!.request); expect(await held).toEqual({ kind: 'accepted' });
    await h.pool.close();
  });

  it('has room for three live subscriptions on each of four relays (spec 05 §6), and no more', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), callbacks: FiniteFactReceiveCallbacks = { batch: async () => 'ack', authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) };
    const open = Array.from({ length: 13 }, () => a.transport.live({ endpoint: ENDPOINT, filter: { kinds: [4470], authors: ['ef'.repeat(32)], limit: 32 } } as const, callbacks, new AbortController().signal)); await h.ready();
    expect(h.w.sent.filter((message) => message.type === 'live-start')).toHaveLength(12); expect((await open[12]!.result).stop).toEqual({ kind: 'unavailable', reason: 'busy' });
    await h.pool.close();
  });

  it('a live subscription stands beside the one finite query, reports EOSE and has no overall deadline', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), device = 'ef'.repeat(32), eose = vi.fn();
    const callbacks: FiniteFactReceiveCallbacks = { batch: async () => 'ack', authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }), eose };
    const live = a.transport.live({ endpoint: ENDPOINT, filter: { kinds: [1059], '#p': [device], limit: 64 } }, callbacks, new AbortController().signal); await h.ready();
    const started = h.w.sent.find((message) => message.type === 'live-start')!;
    expect(started).toMatchObject({ endpoint: ENDPOINT, filter: { kinds: [1059], '#p': [device], limit: 64 } });
    h.w.emit({ type: 'live-eose', scope: h.w.scope(), request: started.request }); await flush(); expect(eose).toHaveBeenCalledOnce();
    const finite = a.transport.receive({ endpoint: ENDPOINT, filter: { kinds: [4460], authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } }, callbacks, new AbortController().signal); await flush();
    expect(h.w.sent.some((message) => message.type === 'query-start')).toBe(true);
    await h.clock.advance(200_000);
    expect((await finite.result).stop).toEqual({ kind: 'error', code: 'timeout' });
    let ended = false; void live.result.then(() => { ended = true; }); await flush(); expect(ended).toBe(false);
    live.cancel(); expect((await live.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(h.w.sent.some((message) => message.type === 'cancel' && message.request === started.request)).toBe(true);
    expect(parseWorkerSyncMessage({ type: 'live-eose', scope: h.w.scope(), request: 'r-1', extra: 1 })).toBeNull();
    expect(parseHostSyncMessage({ ...started, filter: { kinds: [1059], '#p': [device, device], limit: 64 } })).toBeNull();
    expect(parseHostSyncMessage({ ...started, filter: { kinds: [1059], '#p': [device], authors: [device], limit: 64 } })).toBeNull();
    await h.pool.close();
  });

  it('a failed native termination poisons the pool once and tells its owner', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), sent = a.send(ENDPOINT); await h.ready();
    vi.mocked(h.w.port.terminate).mockImplementation(() => { throw Error('native failure'); });
    a.transport.pause(); expect(await sent).toEqual({ kind: 'unavailable', reason: 'closed' });
    expect(h.onPoison).toHaveBeenCalledOnce();
    expect(await h.view([ENDPOINT]).send(ENDPOINT, 'cd'.repeat(32))).toEqual({ kind: 'unavailable', reason: 'closed' });
    expect(h.onPoison).toHaveBeenCalledOnce();
  });

  // Spec 05 §6 (the owner's ruling of 3 November): what a dropped pool had out ends with it. A read has nothing to double-apply; a publication stays unconfirmed, and a resend settles it.
  describe.each([
    ['a failed native termination', async (h: ReturnType<typeof poolHarness>, a: ReturnType<ReturnType<typeof poolHarness>['view']>) => {
      vi.mocked(h.w.port.terminate).mockImplementation(() => { throw Error('native failure'); });
      a.transport.pause();
    }],
    ['a Worker retirement failure', async (h: ReturnType<typeof poolHarness>) => {
      h.w.emit({ type: 'publication-retirement-failed', scope: h.w.scope(), request: h.w.sent.find((message) => message.type === 'publish-owned')!.request });
    }],
  ])('a pool poisoned by %s', (_name, poisonIt) => {
    const facts = { endpoint: ENDPOINT, filter: { kinds: [4460] as [4460], authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } };
    const callbacks: FiniteFactReceiveCallbacks = { batch: async () => 'ack', authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) };
    const observed = (settled: Promise<void>) => { const seen = { resolved: false, rejected: false }; void settled.then(() => { seen.resolved = true; }, () => { seen.rejected = true; }); return seen; };
    it('settles a live query and a finite read as ended, claiming nothing, and a publication as unconfirmed', async () => {
      const h = poolHarness(), a = h.view([ENDPOINT]);
      const publication = a.transport.beginFactPublication({ endpoint: target(ENDPOINT), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } }, new AbortController().signal);
      const live = a.transport.live(facts, callbacks, new AbortController().signal), read = a.transport.receive(facts, callbacks, new AbortController().signal);
      await h.ready(); expect(h.w.sent.map((message) => message.type)).toEqual(expect.arrayContaining(['publish-owned', 'live-start', 'query-start']));
      h.w.emit({ type: 'live-eose', scope: h.w.scope(), request: h.w.sent.find((message) => message.type === 'live-start')!.request });
      const liveSeen = observed(live.settled), readSeen = observed(read.settled), publicationSeen = observed(publication.settled);
      await poisonIt(h, a); await flush();
      expect(h.onPoison).toHaveBeenCalledOnce();
      expect((await live.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(liveSeen).toEqual({ resolved: true, rejected: false });
      expect((await read.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      expect(readSeen).toEqual({ resolved: true, rejected: false });
      expect((await publication.result).kind).toBe('unavailable');
      expect(publicationSeen).toEqual({ resolved: true, rejected: false });
    });
    it.each([
      ['an identity read', (a: ReturnType<ReturnType<typeof poolHarness>['view']>, batch: FiniteFactReceiveCallbacks['batch']) => a.transport.receiveIdentity({ endpoint: ENDPOINT, filter: { kinds: [1059], '#p': ['ab'.repeat(32)], limit: 64 } }, { batch }, new AbortController().signal), 'identity-query-start'],
      ['a finite read', (a: ReturnType<ReturnType<typeof poolHarness>['view']>, batch: FiniteFactReceiveCallbacks['batch']) => a.transport.receive(facts, { ...callbacks, batch }, new AbortController().signal), 'query-start'],
    ] as const)('%s waits for the batch being ingested, and no credit goes back', async (_kind, start, type) => {
      const h = poolHarness(), a = h.view([ENDPOINT]), ingest = deferred<'ack'>(), batch = vi.fn(async () => ingest.promise);
      const publication = a.transport.beginFactPublication({ endpoint: target(ENDPOINT), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } }, new AbortController().signal);
      const read = start(a, batch), seen = observed(read.settled);
      await h.ready();
      h.w.emit({ type: 'query-batch', scope: h.w.scope(), request: (h.w.sent.find((message) => message.type === type) as { request: string }).request, sequence: 1, wires: ['{"fixture":"wire"}'] }); await flush();
      expect(batch).toHaveBeenCalledOnce();
      await poisonIt(h, a); await flush();
      expect(seen.resolved).toBe(false);
      const sent = h.w.sent.length; ingest.resolve('ack'); await flush();
      expect(seen).toEqual({ resolved: true, rejected: false }); expect(h.w.sent).toHaveLength(sent);
      expect((await read.result).stop).toEqual({ kind: 'unavailable', reason: 'cancelled' });
      await publication.settled;
    });
    it('a finite read waits for the page AUTH under way, whose answer never goes back', async () => {
      const h = poolHarness(), a = h.view([ENDPOINT]), signed = deferred<{ kind: 'unavailable'; reason: 'closed' }>();
      const publication = a.transport.beginFactPublication({ endpoint: target(ENDPOINT), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } }, new AbortController().signal);
      const authenticate = vi.fn(async () => signed.promise), read = a.transport.receive(facts, { ...callbacks, authenticate }, new AbortController().signal), seen = observed(read.settled);
      await h.ready();
      h.w.emit({ type: 'query-authenticate', scope: h.w.scope(), request: h.w.sent.find((message) => message.type === 'query-start')!.request, endpoint: ENDPOINT, authId: 'auth-1', challenge: 'challenge' }); await flush();
      expect(authenticate).toHaveBeenCalledOnce();
      await poisonIt(h, a); await flush();
      expect(seen.resolved).toBe(false);
      const sent = h.w.sent.length; signed.resolve({ kind: 'unavailable', reason: 'closed' }); await flush();
      expect(seen).toEqual({ resolved: true, rejected: false }); expect(h.w.sent).toHaveLength(sent);
      await publication.settled;
    });
    it('a query\'s real end, heard before the pool went, stands', async () => {
      const h = poolHarness(), a = h.view([ENDPOINT]), read = a.transport.receive(facts, callbacks, new AbortController().signal);
      const publication = a.transport.beginFactPublication({ endpoint: target(ENDPOINT), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } }, new AbortController().signal);
      await h.ready();
      const stop = { kind: 'eose' as const, hints: { finish: true, more: false, auth: false } };
      h.w.emit({ type: 'query-result', scope: h.w.scope(), request: h.w.sent.find((message) => message.type === 'query-start')!.request, result: { stop, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' } }); await flush();
      await poisonIt(h, a); await read.settled;
      expect((await read.result).stop).toEqual(stop);
      await publication.settled;
    });
    it('a live query waits for the batch being ingested, and no credit goes back', async () => {
      const h = poolHarness(), a = h.view([ENDPOINT]), ingest = deferred<'ack'>();
      const publication = a.transport.beginFactPublication({ endpoint: target(ENDPOINT), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } }, new AbortController().signal);
      void publication.settled.catch(() => {});
      const batch = vi.fn(async () => ingest.promise);
      const live = a.transport.live(facts, { ...callbacks, batch }, new AbortController().signal), seen = observed(live.settled);
      await h.ready();
      h.w.emit({ type: 'query-batch', scope: h.w.scope(), request: h.w.sent.find((message) => message.type === 'live-start')!.request, sequence: 1, wires: ['{"fixture":"wire"}'] }); await flush();
      expect(batch).toHaveBeenCalledOnce();
      await poisonIt(h, a); await flush();
      expect(seen.resolved).toBe(false);
      const sent = h.w.sent.length; ingest.resolve('ack'); await flush();
      expect(seen).toEqual({ resolved: true, rejected: false }); expect(h.w.sent).toHaveLength(sent);
    });
  });

  it('a non-last view close waits for its query to settle physically and shrinks the allowlist', async () => {
    const h = poolHarness(), a = h.view([ENDPOINT]), b = h.view([OTHER]), held = b.send(OTHER);
    const callbacks: FiniteFactReceiveCallbacks = { batch: async () => 'ack', authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }) };
    const op = a.transport.receive({ endpoint: ENDPOINT, filter: { kinds: [4460], authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } }, callbacks, new AbortController().signal); await h.ready();
    const started = h.w.sent.find((message) => message.type === 'query-start')!;
    let closed = false; void a.transport.close().then(() => { closed = true; }); await flush();
    expect((await op.result).stop).toEqual({ kind: 'unavailable', reason: 'closed' }); expect(h.w.sent.at(-1)).toMatchObject({ type: 'cancel', request: started.request }); expect(closed).toBe(false);
    h.w.emit({ type: 'query-settled', scope: h.w.scope(), request: started.request }); await flush();
    expect(closed).toBe(true); expect(h.w.port.terminate).not.toHaveBeenCalled();
    expect(h.w.sent.at(-1)).toMatchObject({ type: 'configure', relays: [OTHER] });
    h.result(h.publishes()[0]!.request); expect(await held).toEqual({ kind: 'accepted' }); await b.transport.close(); expect(h.w.port.terminate).toHaveBeenCalledOnce();
  });
});
