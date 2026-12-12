import { expect, it, vi } from 'vitest';
import { SyncWorkerRetirementError } from './sync-worker-retirement';
import { fakeClock } from '../../../../test/fake-signer/clock';
import type { OutboxSendInput } from '../../app/outbox-driver';
import type { AttemptOutcome } from '../../core/sync/outbox';
import { createSyncWorkerTransport, type SyncWorkerEndpoint } from './sync-worker-host';
import type { HostSyncMessage } from './sync-worker-protocol';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import type { SyncWorkerHostPorts } from './sync-worker-host';

const endpoint = 'wss://relay.fixture.example', other = 'wss://other.fixture.example';
const target = (id: string) => ({ id, url: id, aliases: [id] });
const input = (id = endpoint): OutboxSendInput => ({ endpoint: target(id), payload: { kind: 'event', eventId: 'ab'.repeat(32), wire: '{"fixture":"stored wire"}' } });
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
type PrivateTransport = ReturnType<typeof createSyncWorkerTransport> & Partial<{
  beginFactPublication(input: OutboxSendInput, signal: AbortSignal): { result: Promise<AttemptOutcome>; settled: Promise<void> };
}>;
function harness(reenter = false) {
  const messages: HostSyncMessage[] = [], listeners = new Set<(value: unknown) => void>();
  const worker: SyncWorkerEndpoint = { post: message => { messages.push(message); }, onMessage: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onFailure: () => () => {}, terminate: vi.fn() };
  const start = vi.fn(async () => worker), clock = fakeClock(); let serial = 0, transport!: PrivateTransport;
  transport = createSyncWorkerTransport({ start, timers: clock, build: 'fixture-build', active: () => true,
    configuration: () => ({ revision: 'record-1', relays: [target(endpoint), target(other)] }),
    authenticate: async () => ({ kind: 'unavailable', reason: 'closed' }),
    instance() { const current = ++serial; if (reenter && current === 1) void transport.send(input(other), new AbortController().signal); return current.toString(16).padStart(32, '0'); },
  });
  return { transport, start, messages, worker };
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function ownedHarness() {
  const messages: HostSyncMessage[] = [], listeners = new Set<(value: unknown) => void>(), failures = new Set<() => void>();
  const worker: SyncWorkerEndpoint = {
    post: vi.fn((message: HostSyncMessage) => { messages.push(message); }),
    onMessage: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onFailure: fn => { failures.add(fn); return () => { failures.delete(fn); }; }, terminate: vi.fn(),
  };
  const clock = fakeClock(), start = vi.fn(async (_signal: AbortSignal) => worker);
  const authenticate = vi.fn(async (_input: { endpoint: string; challenge: string }, _signal: AbortSignal): Promise<RelayAuthResult> => ({ kind: 'unavailable', reason: 'closed' }));
  let active = true, revision = 'record-1', serial = 0;
  const ports: SyncWorkerHostPorts = { start, timers: clock, build: 'fixture-build', active: () => active,
    configuration: () => ({ revision, relays: [endpoint, other, ...[3, 4, 5].map(n => `wss://relay${n}.fixture.example`)].map(target) }),
    authenticate, instance: () => (++serial).toString(16).padStart(32, '0') };
  const transport = createSyncWorkerTransport(ports), controllers: AbortController[] = [];
  const emit = (message: unknown) => { for (const fn of [...listeners]) fn(message); };
  const scope = () => messages.filter(message => message.type === 'init').at(-1)!.scope;
  const startOwned = (id = endpoint) => {
    const controller = new AbortController(); controllers.push(controller);
    const operation = transport.beginFactPublication(input(id), controller.signal);
    let outcome: AttemptOutcome | null = null, settled = false, rejected: unknown[] = [];
    void operation.result.then(value => { outcome = value; });
    void operation.settled.then(() => { settled = true; }, cause => { rejected = [cause]; });
    return { ...operation, controller, observed: () => ({ outcome, settled, rejected }) };
  };
  const ready = async () => { await flush(); emit({ type: 'ready', scope: scope() }); await flush(); };
  const publication = () => messages.filter(message => message.type === 'publish-owned').at(-1)!;
  const reply = (type: 'publication-result' | 'publication-settled' | 'publication-retirement-failed', request = publication().request, outcome: AttemptOutcome = { kind: 'accepted' }) => emit({ type, scope: scope(), request, ...(type === 'publication-result' ? { outcome } : {}) });
  const auth = (id: string, request = publication().request) => emit({ type: 'authenticate', scope: scope(), request, endpoint, authId: id, challenge: id });
  return { transport, ports, clock, start, authenticate, worker, messages, startOwned, ready, scope, emit, publication, reply, auth,
    setRevision: (value: string) => { revision = value; }, setActive: (value: boolean) => { active = value; }, fail: () => { for (const fn of [...failures]) fn(); } };
}

it('exposes an inert private fact operation with separate result and physical settlement', async () => {
  const h = harness();
  try { expect(typeof h.transport.beginFactPublication).toBe('function'); expect(h.start).not.toHaveBeenCalled(); }
  finally { await h.transport.close(); }
});

it('reserves shared startup before callback-bearing nonce lookup can reenter another publication', async () => {
  const h = harness(true); void h.transport.send(input(), new AbortController().signal); await flush();
  try { expect(h.start).toHaveBeenCalledOnce(); }
  finally { await h.transport.close(); }
});

it('uses only the private Worker result and retains an endpoint until its actual terminal', async () => {
  const h = ownedHarness(), first = h.startOwned();
  try {
    await h.ready(); const request = h.publication().request;
    h.emit({ type: 'result', scope: h.scope(), request, outcome: { kind: 'accepted' } }); await flush();
    expect(first.observed().outcome).toBeNull();
    h.reply('publication-result'); expect(await first.result).toEqual({ kind: 'accepted' }); await flush();
    expect(first.observed().settled).toBe(false);
    const busy = h.startOwned(); await flush();
    expect(busy.observed().outcome).toEqual({ kind: 'error', code: 'protocol' });
    expect(h.messages.filter(message => message.type === 'publish-owned')).toHaveLength(1);
    h.reply('publication-settled', request); await first.settled;
    const fresh = h.startOwned(); await flush(); h.reply('publication-result'); h.reply('publication-settled');
    expect(await fresh.result).toEqual({ kind: 'accepted' }); await fresh.settled; expect(h.start).toHaveBeenCalledOnce();
  } finally { await h.transport.close(); }
});

it('joins actual Core AUTH after cancellation and genuine Worker-side settlement', async () => {
  const h = ownedHarness(), body = deferred<RelayAuthResult>(); h.authenticate.mockImplementation(() => body.promise);
  const first = h.startOwned();
  try {
    await h.ready(); const request = h.publication().request; h.auth('auth-held'); await flush();
    first.controller.abort(); expect(await first.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    h.reply('publication-settled', request); await flush();
    expect(h.authenticate.mock.calls[0]![1].aborted).toBe(true); expect(first.observed().settled).toBe(false);
    const busy = h.startOwned(); await flush(); expect(busy.observed().outcome).toEqual({ kind: 'error', code: 'protocol' });
    body.resolve({ kind: 'signed', eventId: 'cd'.repeat(32), eventWire: '{"obsolete":true}' });
    await first.settled;
    expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(0);
  } finally { body.resolve({ kind: 'unavailable', reason: 'cancelled' }); await h.transport.close(); }
});

it('retains superseded actual AUTH bodies through acceptance and Worker settlement', async () => {
  const h = ownedHarness(), first = deferred<RelayAuthResult>(), second = deferred<RelayAuthResult>();
  h.authenticate.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  const job = h.startOwned();
  try {
    await h.ready(); h.auth('auth-A'); await flush(); h.auth('auth-B'); await flush();
    expect(h.authenticate.mock.calls[0]![1].aborted).toBe(true);
    h.reply('publication-result'); h.reply('publication-settled'); await flush();
    expect(await job.result).toEqual({ kind: 'accepted' }); expect(job.observed().settled).toBe(false);
    second.resolve({ kind: 'unavailable', reason: 'cancelled' }); await flush(); expect(job.observed().settled).toBe(false);
    first.resolve({ kind: 'unavailable', reason: 'cancelled' }); await job.settled;
    expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(0);
  } finally { first.resolve({ kind: 'unavailable', reason: 'cancelled' }); second.resolve({ kind: 'unavailable', reason: 'cancelled' }); await h.transport.close(); }
});

it('blocks private reuse while a logically cancelled ordinary Core AUTH body still runs', async () => {
  const h = ownedHarness(), body = deferred<RelayAuthResult>(), caller = new AbortController(); h.authenticate.mockImplementation(() => body.promise);
  const ordinary = h.transport.send(input(), caller.signal);
  try {
    await h.ready(); const request = h.messages.find(message => message.type === 'publish')!.request;
    h.auth('legacy-held', request); await flush(); caller.abort(); expect(await ordinary).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    const blocked = h.startOwned(); await flush(); expect(blocked.observed().outcome).toEqual({ kind: 'error', code: 'protocol' }); await blocked.settled;
    expect(h.messages.filter(message => message.type === 'publish-owned')).toHaveLength(0);
    body.resolve({ kind: 'unavailable', reason: 'cancelled' }); await flush();
    const fresh = h.startOwned(); await flush(); h.reply('publication-result'); h.reply('publication-settled');
    expect(await fresh.result).toEqual({ kind: 'accepted' }); await fresh.settled;
  } finally { body.resolve({ kind: 'unavailable', reason: 'cancelled' }); await h.transport.close(); }
});

// Spec 05 §6: an ordinary termination is a clean retirement. The Worker and its sockets are gone, so a dispatched publication has nothing left to wait for, and its answer is that it was cancelled.
it('a clean native termination retires a dispatched publication: it was cancelled, the pool is not poisoned, and the next one starts a Worker', async () => {
  const h = ownedHarness(), job = h.startOwned();
  try {
    await h.ready(); h.transport.pause(); await flush();
    expect(await job.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    expect(job.observed()).toMatchObject({ settled: true, rejected: [] });
    expect(h.worker.terminate).toHaveBeenCalledOnce();
    const next = h.startOwned(); await flush();
    expect(next.observed().outcome).toBeNull(); expect(h.start).toHaveBeenCalledTimes(2);
  } finally { await h.transport.close(); }
});

it('continues joining actual Core work after a proven Worker terminal and pool pause', async () => {
  const h = ownedHarness(), body = deferred<RelayAuthResult>(); h.authenticate.mockImplementation(() => body.promise);
  const job = h.startOwned();
  try {
    await h.ready(); h.auth('held'); await flush(); job.controller.abort(); h.reply('publication-settled'); await flush();
    h.transport.pause(); await flush(); expect(job.observed()).toMatchObject({ settled: false, rejected: [] });
    body.resolve({ kind: 'unavailable', reason: 'cancelled' }); await job.settled;
    expect(h.worker.terminate).toHaveBeenCalledOnce(); expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(0);
  } finally { body.resolve({ kind: 'unavailable', reason: 'cancelled' }); await h.transport.close(); }
});

// Spec 05 §6 (the owner's ruling of 3 November): the publication stays unconfirmed, and it does not outlive the pool that owned it.
it.each([false, null])('a failed native termination (%s) ends a publication unconfirmed and retires it', async cause => {
  const h = ownedHarness(), job = h.startOwned();
  try {
    await h.ready(); vi.mocked(h.worker.terminate).mockImplementation(() => { throw cause; }); h.transport.pause(); await flush();
    expect(job.observed().rejected).toEqual([]); expect(job.observed().settled).toBe(true);
    expect((await job.result).kind).toBe('unavailable');
  } finally { await h.transport.close(); }
});
it('its own retirement failure ends a publication with no answer unconfirmed, and retires it once its page AUTH has drained; it poisons the pool', async () => {
  const h = ownedHarness(), job = h.startOwned(), signed = deferred<RelayAuthResult>();
  try {
    await h.ready(); h.authenticate.mockImplementation(() => signed.promise);
    h.auth('auth-1'); await flush(); expect(h.authenticate).toHaveBeenCalledOnce();
    h.reply('publication-retirement-failed'); await flush();
    expect((await job.result).kind).toBe('unavailable');
    expect(job.observed()).toMatchObject({ settled: false, rejected: [] });
    signed.resolve({ kind: 'unavailable', reason: 'closed' }); await flush();
    expect(job.observed()).toMatchObject({ settled: true, rejected: [] });
    expect(await h.startOwned().result).toEqual({ kind: 'unavailable', reason: 'closed' });
  } finally { await h.transport.close(); }
});
it('a startup whose Worker failed to terminate ends a publication unconfirmed, never dispatched, and poisons the pool', async () => {
  const h = ownedHarness(); h.start.mockRejectedValue(new SyncWorkerRetirementError());
  const job = h.startOwned();
  try {
    await flush();
    expect(await job.result).toEqual({ kind: 'unavailable', reason: expect.any(String) });
    expect(job.observed()).toMatchObject({ settled: true, rejected: [] });
    expect(await h.startOwned().result).toEqual({ kind: 'unavailable', reason: 'closed' });
  } finally { await h.transport.close(); }
});
it('a relay\'s actual answer, heard before its Worker failed to retire, stands', async () => {
  const h = ownedHarness(), job = h.startOwned();
  try {
    await h.ready(); h.reply('publication-result'); await flush();
    h.reply('publication-retirement-failed'); await flush();
    expect(await job.result).toEqual({ kind: 'accepted' }); expect(job.observed()).toMatchObject({ settled: true, rejected: [] });
  } finally { await h.transport.close(); }
});

it.each([false, null])('retains exact private timer cleanup failure %s', async cause => {
  const h = ownedHarness(), schedule = h.clock.schedule;
  vi.spyOn(h.clock, 'schedule').mockImplementation((ms, fn) => {
    const off = schedule(ms, fn); return ms === 90_000 ? () => { off(); throw cause; } : off;
  });
  const job = h.startOwned();
  try { await h.ready(); h.reply('publication-result'); await flush(); expect(job.observed().rejected).toEqual([cause]); expect(job.observed().settled).toBe(false); }
  finally { await h.transport.close(); }
});

it('rechecks accepted current authority after cleanup synchronously closes the host', async () => {
  const h = ownedHarness(), schedule = h.clock.schedule;
  vi.spyOn(h.clock, 'schedule').mockImplementation((ms, fn) => {
    const off = schedule(ms, fn); return ms === 90_000 ? () => { off(); void h.transport.close(); } : off;
  });
  const job = h.startOwned();
  try { await h.ready(); h.reply('publication-result'); expect(await job.result).toEqual({ kind: 'unavailable', reason: 'closed' }); }
  finally { await h.transport.close(); }
});

it('shares four event admissions with ordinary publication and rejects blob ownership', async () => {
  const h = ownedHarness(), privateJob = h.startOwned();
  try {
    await h.ready();
    for (const id of [other, 'wss://relay3.fixture.example', 'wss://relay4.fixture.example']) void h.transport.send(input(id), new AbortController().signal);
    const full = h.startOwned('wss://relay5.fixture.example'); await flush(); expect(full.observed().outcome).toEqual({ kind: 'error', code: 'protocol' });
    expect(await h.transport.send(input(), new AbortController().signal)).toEqual({ kind: 'error', code: 'protocol' });
    const bytes = new Uint8Array(4), transfer = vi.fn(); h.ports.takeUploadBody = transfer;
    const blob = h.transport.beginFactPublication({ endpoint: target(endpoint), payload: { kind: 'blob', sha256: 'ab'.repeat(32), bytes } }, new AbortController().signal);
    expect(await blob.result).toEqual({ kind: 'error', code: 'protocol' }); await blob.settled; expect(transfer).not.toHaveBeenCalled(); expect(bytes.byteLength).toBe(4);
    h.reply('publication-result'); h.reply('publication-settled'); await privateJob.settled;
  } finally { await h.transport.close(); }
});

it('aborts ownerless startup promptly but joins the actual late factory before retirement', async () => {
  const h = ownedHarness(), factory = deferred<SyncWorkerEndpoint>(); h.start.mockImplementation(() => factory.promise);
  const job = h.startOwned();
  try {
    await flush(); job.controller.abort(); expect(await job.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await flush();
    expect(h.start.mock.calls[0]![0].aborted).toBe(true); expect(job.observed().settled).toBe(false);
    factory.resolve(h.worker); await job.settled;
    expect(h.messages).toHaveLength(0); expect(h.worker.terminate).toHaveBeenCalledOnce();
  } finally { factory.resolve(h.worker); await h.transport.close(); await flush(); }
});

it('keeps shared startup when a private caller cancels beside an ordinary owner', async () => {
  const h = ownedHarness(), factory = deferred<SyncWorkerEndpoint>(); h.start.mockImplementation(() => factory.promise);
  const job = h.startOwned(), ordinary = h.transport.send(input(other), new AbortController().signal);
  try {
    await flush(); job.controller.abort(); await flush(); expect(h.start.mock.calls[0]![0].aborted).toBe(false);
    factory.resolve(h.worker); await h.ready();
    const request = h.messages.find(message => message.type === 'publish')!.request;
    h.emit({ type: 'result', scope: h.scope(), request, outcome: { kind: 'accepted' } });
    expect(await ordinary).toEqual({ kind: 'accepted' }); await job.settled;
    expect(h.messages.filter(message => message.type === 'publish-owned')).toHaveLength(0); expect(h.start).toHaveBeenCalledOnce();
  } finally { factory.resolve(h.worker); await h.transport.close(); }
});

it('ignores wrong build, instance, request and AUTH endpoint scopes', async () => {
  const h = ownedHarness(), job = h.startOwned();
  try {
    await h.ready(); const request = h.publication().request, scope = h.scope();
    for (const foreign of [{ ...scope, build: 'old' }, { ...scope, instance: 'fe'.repeat(16) }, { ...scope, revision: 'old' }]) {
      h.emit({ type: 'publication-result', scope: foreign, request, outcome: { kind: 'accepted' } });
      h.emit({ type: 'publication-settled', scope: foreign, request });
    }
    h.emit({ type: 'publication-settled', scope, request: 'unknown' });
    h.emit({ type: 'authenticate', scope, request, endpoint: other, authId: 'foreign', challenge: 'foreign' }); await flush();
    expect(job.observed()).toEqual({ outcome: null, settled: false, rejected: [] }); expect(h.authenticate).not.toHaveBeenCalled();
    h.reply('publication-result'); h.reply('publication-settled'); await job.settled;
  } finally { await h.transport.close(); }
});

it('waits actual asynchronous private cleanup even after the actual Worker terminal', async () => {
  const h = ownedHarness(), cleanup = deferred<void>(), schedule = h.clock.schedule;
  vi.spyOn(h.clock, 'schedule').mockImplementation((ms, fn) => {
    const off = schedule(ms, fn); return ms === 90_000 ? () => { off(); return cleanup.promise; } : off;
  });
  const job = h.startOwned();
  try {
    await h.ready(); h.reply('publication-result'); h.reply('publication-settled'); await flush();
    expect(await job.result).toEqual({ kind: 'accepted' }); expect(job.observed().settled).toBe(false);
    const busy = h.startOwned(); await flush(); expect(busy.observed().outcome).toEqual({ kind: 'error', code: 'protocol' });
    cleanup.resolve(); await job.settled;
  } finally { cleanup.resolve(); await h.transport.close(); }
});

it('revokes before an AUTH provider getter can cancel and never invokes its returned signer', async () => {
  const h = ownedHarness(), job = h.startOwned(), signer = vi.fn(async (): Promise<RelayAuthResult> => ({ kind: 'unavailable', reason: 'closed' }));
  try {
    await h.ready(); Object.defineProperty(h.ports, 'authenticate', { get() { job.controller.abort(); return signer; } });
    h.auth('getter-cancel'); await flush(); h.reply('publication-settled'); await job.settled;
    expect(await job.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(signer).not.toHaveBeenCalled();
    expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(0);
  } finally { await h.transport.close(); }
});

it('keeps ordinary asynchronous AUTH result rejection recoverable after its actual body ends', async () => {
  const h = ownedHarness(), job = h.startOwned(); h.authenticate.mockImplementationOnce(async () => { throw false; });
  try {
    await h.ready(); h.auth('rejected-body'); await flush();
    expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(1);
    h.reply('publication-result', undefined, { kind: 'unavailable', reason: 'signer-unreachable' }); h.reply('publication-settled'); await job.settled;
    expect(job.observed().rejected).toEqual([]);
    const fresh = h.startOwned(); await flush(); h.reply('publication-result'); h.reply('publication-settled');
    expect(await fresh.result).toEqual({ kind: 'accepted' }); await fresh.settled;
  } finally { await h.transport.close(); }
});

it('rechecks current scope after AUTH result reflection before reading or posting signature bytes', async () => {
  const h = ownedHarness(), job = h.startOwned(), body = deferred<RelayAuthResult>(); h.authenticate.mockImplementation(() => body.promise);
  let wireReads = 0;
  try {
    await h.ready(); h.auth('changing-result'); await flush();
    const value = { get kind() { h.setRevision('record-2'); return 'signed' as const; }, eventId: 'cd'.repeat(32), get eventWire() { wireReads++; return '{"obsolete":true}'; } };
    body.resolve(value); await flush();
    expect(await job.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(wireReads).toBe(0);
    h.reply('publication-settled'); await job.settled;
    expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(0);
  } finally { body.resolve({ kind: 'unavailable', reason: 'closed' }); await h.transport.close(); }
});

it('preserves private startup when an ordinary caller cancels its separate request', async () => {
  const h = ownedHarness(), factory = deferred<SyncWorkerEndpoint>(), caller = new AbortController(); h.start.mockImplementation(() => factory.promise);
  const job = h.startOwned(), ordinary = h.transport.send(input(other), caller.signal);
  try {
    await flush(); caller.abort(); expect(await ordinary).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await flush();
    expect(job.observed().outcome).toBeNull(); expect(h.start.mock.calls[0]![0].aborted).toBe(false);
    factory.resolve(h.worker); await h.ready(); h.reply('publication-result'); h.reply('publication-settled');
    expect(await job.result).toEqual({ kind: 'accepted' }); await job.settled;
    expect(h.messages.filter(message => message.type === 'publish')).toHaveLength(0); expect(h.start).toHaveBeenCalledOnce();
  } finally { factory.resolve(h.worker); await h.transport.close(); }
});

it('bounds and deduplicates private AUTH at the original three challenges', async () => {
  const h = ownedHarness(), job = h.startOwned();
  try {
    await h.ready(); h.auth('one'); h.auth('one'); await flush(); expect(h.authenticate).toHaveBeenCalledOnce();
    h.auth('two'); await flush(); h.auth('three'); await flush(); h.auth('four'); await flush();
    expect(await job.result).toEqual({ kind: 'error', code: 'protocol' }); expect(h.authenticate).toHaveBeenCalledTimes(3);
    expect(job.observed().settled).toBe(false); h.reply('publication-settled'); await job.settled;
  } finally { await h.transport.close(); }
});

it('keeps the original ninety-second logical deadline separate from physical retirement', async () => {
  const h = ownedHarness(), job = h.startOwned();
  try {
    await h.ready(); await h.clock.advance(89_999); expect(job.observed().outcome).toBeNull();
    await h.clock.advance(1); expect(await job.result).toEqual({ kind: 'error', code: 'timeout' }); expect(job.observed().settled).toBe(false);
    h.reply('publication-settled'); await job.settled;
    expect(h.messages.filter(message => message.type === 'cancel')).toHaveLength(1);
  } finally { await h.transport.close(); }
});

it('does not reflect or forward legacy signature bytes after its result getter cancels the caller', async () => {
  const h = ownedHarness(), body = deferred<RelayAuthResult>(), caller = new AbortController(); h.authenticate.mockImplementation(() => body.promise);
  const ordinary = h.transport.send(input(), caller.signal); let wireReads = 0;
  try {
    await h.ready(); const request = h.messages.find(message => message.type === 'publish')!.request;
    h.auth('legacy-result-reentry', request); await flush();
    body.resolve({ get kind() { caller.abort(); return 'signed' as const; }, eventId: 'cd'.repeat(32), get eventWire() { wireReads++; return '{"obsolete":true}'; } });
    expect(await ordinary).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await flush();
    expect(wireReads).toBe(0); expect(h.messages.filter(message => message.type === 'auth-result')).toHaveLength(0);
  } finally { body.resolve({ kind: 'unavailable', reason: 'closed' }); await h.transport.close(); }
});

it('quarantines a synchronous actual Worker factory failure without inventing retirement', async () => {
  const h = ownedHarness(); h.start.mockImplementation(() => { throw false; }); const job = h.startOwned();
  try { await flush(); expect(job.observed().rejected).toEqual([false]); expect(job.observed().settled).toBe(false); }
  finally { await h.transport.close(); }
});

it('does not invent factory uncertainty when lookup cancels before the returned factory is called', async () => {
  const h = ownedHarness(), factory = vi.fn(async () => h.worker), job = h.startOwned();
  Object.defineProperty(h.ports, 'start', { get() { job.controller.abort(); return factory; } });
  try {
    await flush(); expect(factory).not.toHaveBeenCalled(); expect(job.observed().rejected).toEqual([]);
    expect(job.observed().settled).toBe(true); expect(await job.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); expect(h.messages).toHaveLength(0);
  } finally { await h.transport.close(); }
});

it('admits private publication on a fresh Worker after an ordinary termination of a network-bearing Worker', async () => {
  const h = ownedHarness(), ordinary = h.transport.send(input(), new AbortController().signal);
  try {
    await h.ready(); const request = h.messages.find(message => message.type === 'publish')!.request;
    h.emit({ type: 'result', scope: h.scope(), request, outcome: { kind: 'accepted' } }); expect(await ordinary).toEqual({ kind: 'accepted' });
    h.transport.pause(); const privateJob = h.startOwned(); await flush();
    expect(privateJob.observed().outcome).toBeNull(); expect(h.start).toHaveBeenCalledTimes(2);
  } finally { await h.transport.close(); await flush(); }
});

it('sends an identity-addressed wrap as publish-identity and never answers a device AUTH request for it (spec 05 §6)', async () => {
  const h = ownedHarness(), controller = new AbortController();
  const operation = h.transport.beginIdentityPublication!(input(), controller.signal);
  try {
    await h.ready();
    const sent = h.messages.filter(message => message.type === 'publish-identity');
    expect(sent).toHaveLength(1); expect(h.messages.some(message => message.type === 'publish-owned')).toBe(false);
    const request = sent[0]!.request;
    h.emit({ type: 'authenticate', scope: h.scope(), request, endpoint, authId: 'identity-auth', challenge: 'c' }); await flush();
    expect(h.authenticate).not.toHaveBeenCalled();
    expect(await operation.result).toEqual({ kind: 'error', code: 'protocol' });
    h.reply('publication-settled', request); await operation.settled;
  } finally { await h.transport.close(); }
});
