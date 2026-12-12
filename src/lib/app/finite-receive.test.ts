import { describe, expect, it, vi } from 'vitest';
import type { FiniteFactIngressResult, FiniteFactReceive, FiniteFactReceiveProgress } from '../core/sync/finite-receive-types';
import { createFiniteReceiveFacility, type FiniteFactReceiveCallbacks, type FiniteFactReceiveSummary, type FiniteReceiveOwner, type FiniteReceiveCoreOpenResult } from './finite-receive';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
const summary = (): FiniteFactReceiveSummary => ({ stop: { kind: 'eose', hints: { finish: false, more: false, auth: false } }, receivedEvents: 1, receivedBytes: 4, deliveredEvents: 1, relayComplete: 'unverified' });
const progress = (attempted = 1): FiniteFactReceiveProgress => ({ attempted, attemptedBytes: attempted * 4, admitted: attempted, dropped: 0 });
const processed = (n = 1, scope: 'live' | 'changed' | 'exhausted' = 'live'): FiniteFactIngressResult => ({ kind: 'processed', admitted: 1, dropped: 0, scope, progress: progress(n) });
function harness() {
  const abort = new AbortController(), network = deferred<FiniteFactReceiveSummary>(), retired = deferred<void>();
  const ingest = vi.fn(async (_wire: string): Promise<FiniteFactIngressResult> => processed());
  const core: Pick<FiniteFactReceive,'query'|'signal'|'ingest'|'cancel'> = { query: { endpoint: 'wss://relay.example', filter: { kinds: [4460], authors: ['ab'.repeat(32)], '#v': ['cd'.repeat(16)], limit: 128 } }, signal: abort.signal, ingest, cancel: vi.fn(() => abort.abort()) };
  const owner: FiniteReceiveOwner = { openFiniteFactReceive: vi.fn(async () => ({ kind: 'ready' as const, operation: core })) };
  let actualOwner = owner, callbacks!: FiniteFactReceiveCallbacks, active = true;
  const cancelTransport = vi.fn();
  const receive = vi.fn((_query: unknown, cb: FiniteFactReceiveCallbacks, _signal: AbortSignal) => { callbacks = cb; return { result: network.promise, settled: retired.promise, cancel: cancelTransport }; });
  const authenticate = vi.fn(async (_input: { endpoint: string; challenge: string }, _signal: AbortSignal) => ({ kind: 'unavailable' as const, reason: 'closed' as const }));
  const ports = { owner: () => actualOwner, transport: { receive }, active: () => active, authenticate };
  const controller = createFiniteReceiveFacility().controller(ports);
  const finish = async () => { network.resolve(summary()); retired.resolve(); await flush(); };
  return { core, owner, abort, ingest, receive, authenticate, controller, ports, network, retired, cancelTransport, finish, callbacks: () => callbacks,
    setOwner(v: FiniteReceiveOwner) { actualOwner = v; }, setActive(v: boolean) { active = v; } };
}

describe('explicit finite receive facility', () => {
  it('holds admission before requested-ID getter reentry into another start', async () => {
    const h = harness(), ids = ['ef'.repeat(32)]; let nested: ReturnType<typeof h.controller.start> | undefined;
    Object.defineProperty(ids, 0, { get() { nested = h.controller.start(); return 'ef'.repeat(32); } });
    const op = h.controller.start({ ids }); expect(await nested!.result).toMatchObject({ reason: 'busy' }); await nested!.settled;
    await flush(); expect(h.owner.openFiniteFactReceive).toHaveBeenCalledOnce(); await h.finish(); await op.settled;
  });
  it('owns requested IDs before signal-registration callbacks mutate the caller array', async () => {
    const h = harness(), ids = ['ef'.repeat(32)];
    const signal = { aborted: false, addEventListener() { ids[0] = 'ff'.repeat(32); }, removeEventListener() {} } as unknown as AbortSignal;
    const op = h.controller.start({ ids, signal }); await flush();
    expect(h.owner.openFiniteFactReceive).toHaveBeenCalledWith(expect.objectContaining({ ids: ['ef'.repeat(32)] }));
    await h.finish(); await op.settled;
  });
  it('rejects invalid requested IDs before calling owner or transport', async () => {
    const h = harness(), op = h.controller.start({ ids: [] });
    expect(await op.result).toMatchObject({ kind: 'refused', reason: 'invalid-options' }); await op.settled;
    expect(h.owner.openFiniteFactReceive).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
  });
  it('is inert until explicit start and preserves aggregate unverified result', async () => {
    const h = harness(); expect(h.owner.openFiniteFactReceive).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
    const op = h.controller.start(); await flush();
    expect(h.receive.mock.calls[0]![0]).toBe(h.core.query);
    expect(await h.callbacks().batch(1, ['wire'])).toBe('ack');
    await h.finish(); expect(await op.result).toEqual({ kind: 'finished', summary: summary(), progress: progress() }); await op.settled;
    expect(h.core.cancel).toHaveBeenCalledOnce();
  });

  it('retains a blocked actual begin across cancellation and fresh facility/facade/controller wrappers', async () => {
    const h = harness(), begin = deferred<FiniteReceiveCoreOpenResult>();
    vi.mocked(h.owner.openFiniteFactReceive).mockImplementation(() => begin.promise);
    const op = h.controller.start(); op.cancel(); expect(await op.result).toMatchObject({ reason: 'cancelled' });
    let physicallySettled = false; void op.settled.then(() => { physicallySettled = true; });
    for (let i = 0; i < 25; i++) {
      const other = createFiniteReceiveFacility().controller(h.ports).start();
      expect(await other.result).toMatchObject({ reason: 'busy' }); await other.settled;
    }
    expect(h.owner.openFiniteFactReceive).toHaveBeenCalledOnce(); expect(physicallySettled).toBe(false);
    begin.resolve({ kind: 'ready', operation: h.core }); await op.settled;
    expect(h.core.cancel).toHaveBeenCalledOnce(); expect(h.receive).not.toHaveBeenCalled();
  });

  it('worker retirement cannot release an unresolved actual core ingress', async () => {
    const h = harness(), held = deferred<FiniteFactIngressResult>(); h.ingest.mockImplementation(() => held.promise);
    const op = h.controller.start(); await flush(); const batch = h.callbacks().batch(1, ['wire']); await flush();
    op.cancel(); await h.finish(); expect(await op.result).toMatchObject({ reason: 'cancelled' });
    for (let i = 0; i < 25; i++) expect(await createFiniteReceiveFacility().controller(h.ports).start().result).toMatchObject({ reason: 'busy' });
    expect(h.ingest).toHaveBeenCalledOnce(); held.resolve(processed()); expect(await batch).toBe('unavailable'); await op.settled;
    const next = harness(), nextOp = next.controller.start(); await flush(); expect(next.receive).toHaveBeenCalledOnce(); await next.finish(); await nextOp.settled;
  });

  it('serializes one event at a time and preserves changed-scope committed progress despite synchronous core revocation', async () => {
    const h = harness(); let n = 0;
    h.ingest.mockImplementation(async () => { if (++n === 2) { h.abort.abort(); return processed(2, 'changed'); } return processed(); });
    const op = h.controller.start(); await flush();
    expect(await h.callbacks().batch(1, ['one', 'two', 'never'])).toBe('unavailable');
    expect(h.ingest.mock.calls.map(([wire]) => wire)).toEqual(['one', 'two']);
    expect(await op.result).toEqual({ kind: 'refused', reason: 'stale-scope', progress: progress(2) }); await h.finish(); await op.settled;
  });

  it('classifies core exhaustion as bounded, including its final committed progress', async () => {
    const h = harness(); h.ingest.mockImplementation(async () => { h.abort.abort('budget-exhausted'); return processed(128, 'exhausted'); });
    const op = h.controller.start(); await flush(); expect(await h.callbacks().batch(1, ['edge', 'never'])).toBe('unavailable');
    await h.finish(); expect(await op.result).toMatchObject({ kind: 'finished', summary: { stop: { kind: 'bounded', reason: 'event-limit' }, relayComplete: 'unverified' }, progress: progress(128) });
    expect(h.ingest).toHaveBeenCalledOnce(); await op.settled;
  });

  it('waits for the final actual ingress when a bounded transport result arrives first', async () => {
    const h = harness(), held = deferred<FiniteFactIngressResult>(); h.ingest.mockImplementation(() => held.promise);
    const op = h.controller.start(); await flush(); const batch = h.callbacks().batch(1, ['last', 'never']); await flush();
    h.network.resolve({ ...summary(), stop: { kind: 'bounded', reason: 'event-limit' } }); h.retired.resolve(); await flush();
    let answered = false; void op.result.then(() => { answered = true; }); await flush(); expect(answered).toBe(false);
    expect(h.abort.signal.aborted).toBe(false); expect(h.ingest).toHaveBeenCalledOnce();
    h.abort.abort('budget-exhausted'); held.resolve(processed(128, 'exhausted')); expect(await batch).toBe('unavailable');
    expect(await op.result).toMatchObject({ kind: 'finished', summary: { stop: { kind: 'bounded', reason: 'event-limit' } }, progress: progress(128) }); await op.settled;
  });

  it('preserves actual transport frame/ack observations separately from canonical core exhaustion progress', async () => {
    const h = harness(); h.ingest.mockImplementation(async () => { h.abort.abort('budget-exhausted'); return processed(128, 'exhausted'); });
    const op = h.controller.start(); await flush(); expect(await h.callbacks().batch(1, ['wire'])).toBe('unavailable');
    h.network.resolve({ ...summary(), receivedBytes: 44, deliveredEvents: 0 }); h.retired.resolve();
    expect(await op.result).toMatchObject({ kind: 'finished', summary: { stop: { kind: 'bounded', reason: 'event-limit' }, receivedBytes: 44, deliveredEvents: 0 }, progress: progress(128) }); await op.settled;
  });

  it('rejects overlapping, repeated or skipped batches without another core call', async () => {
    const h = harness(), held = deferred<FiniteFactIngressResult>(); h.ingest.mockImplementationOnce(() => held.promise);
    const op = h.controller.start(); await flush();
    expect(await h.callbacks().batch(2, ['wrong'])).toBe('failed');
    const first = h.callbacks().batch(1, ['wire']); await flush(); expect(await h.callbacks().batch(1, ['duplicate'])).toBe('failed');
    held.resolve(processed()); expect(await first).toBe('ack'); expect(await h.callbacks().batch(1, ['replay'])).toBe('failed'); expect(h.ingest).toHaveBeenCalledOnce();
    await h.finish(); await op.settled;
  });

  it('reserves before option getters and releases only after refused begin settles', async () => {
    const h = harness(); let inner!: ReturnType<typeof h.controller.start>;
    vi.mocked(h.owner.openFiniteFactReceive).mockResolvedValue({ kind: 'refused', reason: 'not-mode2' });
    const op = h.controller.start({ get limit() { inner = createFiniteReceiveFacility().controller(h.ports).start(); return 128; } });
    expect(await inner.result).toMatchObject({ reason: 'busy' }); expect(await op.result).toMatchObject({ reason: 'not-mode2' }); await op.settled;
  });

  it('stops before subsequent ingress or AUTH when the actual facade changes while active', async () => {
    const h = harness(), replacement: FiniteReceiveOwner = { openFiniteFactReceive: vi.fn() };
    h.ingest.mockImplementation(async () => { h.setOwner(replacement); return processed(); });
    const op = h.controller.start(); await flush(); expect(await h.callbacks().batch(1, ['one', 'never'])).toBe('unavailable'); expect(h.ingest).toHaveBeenCalledOnce();
    expect(await h.callbacks().authenticate('challenge', new AbortController().signal)).toMatchObject({ kind: 'unavailable' }); expect(h.authenticate).not.toHaveBeenCalled();
    op.cancel(); await h.finish(); await op.settled;
  });

  it('requires actual transport cleanup even with no blocked core promise', async () => {
    const h = harness(), op = h.controller.start(); await flush(); op.cancel(); h.network.resolve(summary()); await flush();
    expect(await createFiniteReceiveFacility().controller(h.ports).start().result).toMatchObject({ reason: 'busy' });
    h.retired.resolve(); await op.settled;
  });

  it('bounds malformed/oversized batches and UTF8 bytes before invoking core', async () => {
    const h = harness(), op = h.controller.start(); await flush();
    for (const wires of [[], Array(33).fill('x'), ['字'.repeat(800000)], Array(3).fill('x'.repeat(2 * 1024 * 1024))]) expect(await h.callbacks().batch(1, wires)).toBe('failed');
    expect(h.ingest).not.toHaveBeenCalled(); await h.finish(); await op.settled;
  });

  it('revokes before reentrant cleanup and leaves no stale result authority after close', async () => {
    const h = harness(), op = h.controller.start(); await flush(); let replacement!: ReturnType<typeof h.controller.start>;
    h.cancelTransport.mockImplementation(() => { replacement = createFiniteReceiveFacility().controller(h.ports).start(); });
    h.controller.close(); expect(await op.result).toMatchObject({ reason: 'closed' }); expect(await replacement.result).toMatchObject({ reason: 'busy' });
    expect(await h.callbacks().batch(1, ['late'])).toBe('unavailable'); expect(h.ingest).not.toHaveBeenCalled();
    await h.finish(); await op.settled; expect(await h.controller.start().result).toMatchObject({ reason: 'closed' });
  });

  it('answers stale when a blocked begin returns into a replacement facade', async () => {
    const h = harness(), held = deferred<FiniteReceiveCoreOpenResult>(); vi.mocked(h.owner.openFiniteFactReceive).mockImplementation(() => held.promise);
    const op = h.controller.start(); h.setOwner({ openFiniteFactReceive: vi.fn() }); held.resolve({ kind: 'ready', operation: h.core }); await op.settled;
    expect(await op.result).toMatchObject({ kind: 'refused', reason: 'stale-scope' }); expect(h.receive).not.toHaveBeenCalled(); expect(h.core.cancel).toHaveBeenCalledOnce();
  });

  it('refuses malformed options/signals without invoking the owner and releases its reservation', async () => {
    const h = harness();
    const malformed = [null, [], { extra: true }, { signal: 0 }, { signal: {} }, { get limit() { throw Error('private'); } }, { relayIndex: 2, repair: true }];
    for (const value of malformed) {
      const op = h.controller.start(value as never); expect(await op.result).toMatchObject({ reason: 'invalid-options' }); await op.settled;
    }
    expect(h.owner.openFiniteFactReceive).not.toHaveBeenCalled();
    const op = h.controller.start(); await flush(); await h.finish(); await op.settled;
  });

  it('preserves a core storage refusal and the known committed prefix', async () => {
    const h = harness(); h.ingest.mockResolvedValue({ kind: 'refused', reason: 'storage-error', progress: progress(2) });
    const op = h.controller.start(); await flush(); expect(await h.callbacks().batch(1, ['wire', 'never'])).toBe('failed');
    expect(await op.result).toEqual({ kind: 'refused', reason: 'storage-error', progress: progress(2) }); expect(h.ingest).toHaveBeenCalledOnce(); await h.finish(); await op.settled;
  });

  it('keeps actual AUTH work in the app gate even if a replaceable transport reports retirement', async () => {
    const h = harness(), held = deferred<Awaited<ReturnType<typeof h.authenticate>>>(); h.authenticate.mockImplementation(() => held.promise);
    const op = h.controller.start(); await flush(); const auth = h.callbacks().authenticate('challenge', new AbortController().signal); await flush();
    op.cancel(); await h.finish(); expect(await op.result).toMatchObject({ reason: 'cancelled' });
    expect((h.authenticate.mock.calls[0] as unknown as [unknown, AbortSignal])[1].aborted).toBe(true);
    for (let i = 0; i < 10; i++) expect(await createFiniteReceiveFacility().controller(h.ports).start().result).toMatchObject({ reason: 'busy' });
    held.resolve({ kind: 'unavailable', reason: 'closed' }); expect(await auth).toMatchObject({ kind: 'unavailable' }); await op.settled;
  });

  it('bounds AUTH callbacks before external reentry and observes all admitted work', async () => {
    const h = harness(), held = deferred<Awaited<ReturnType<typeof h.authenticate>>>(); h.authenticate.mockImplementation(() => held.promise);
    const op = h.controller.start(); await flush(); const callbacks = h.callbacks();
    const auth = [1, 2, 3].map((n) => callbacks.authenticate(String(n), new AbortController().signal));
    expect(await callbacks.authenticate('fourth', new AbortController().signal)).toMatchObject({ kind: 'unavailable' }); await flush(); expect(h.authenticate).toHaveBeenCalledTimes(3);
    op.cancel(); await h.finish(); held.resolve({ kind: 'unavailable', reason: 'closed' }); await Promise.all(auth); await op.settled;
  });

  it('keeps both transport reads observed when a result getter throws synchronously', async () => {
    const h = harness(); h.receive.mockImplementation(() => ({ get result(): Promise<FiniteFactReceiveSummary> { throw Error('private'); }, settled: h.retired.promise, cancel: h.cancelTransport }));
    const op = h.controller.start(); await flush();
    expect(await createFiniteReceiveFacility().controller(h.ports).start().result).toMatchObject({ reason: 'busy' });
    h.retired.resolve(); expect(await op.result).toMatchObject({ reason: 'storage-error' }); await op.settled;
  });

  it('does not dispatch after an active callback synchronously closes the controller', async () => {
    const h = harness(); h.ports.active = () => { h.controller.close(); return true; };
    const op = h.controller.start(); expect(await op.result).toMatchObject({ reason: 'closed' }); await op.settled;
    expect(h.owner.openFiniteFactReceive).not.toHaveBeenCalled(); expect(h.receive).not.toHaveBeenCalled();
  });
});
