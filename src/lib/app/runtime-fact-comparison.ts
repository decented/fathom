import type { Clock, Fathom } from '../core';
import type { Held } from '../core/ports';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { FactReconciliationOperation, FiniteFactReceive } from '../core/sync/finite-receive-types';
import type { OutboxConfiguration } from '../core/sync/outbox';
import { captureFactComparisonPermission, type ExplicitFactComparisonOperation, type ExplicitFactComparisonResult, type FactComparisonExchangeReply, type FactComparisonSummary, type FactComparisonTransport, type FactComparisonTransportOperation } from './fact-comparison';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { Environment, Timers } from './runtime-ports';
import { openWhenFree } from './receive-turn';

export type RuntimeComparisonTransport = OutboxTransport & Partial<FactComparisonTransport>;
export interface RuntimeFactComparisonPorts {
  current(): Fathom | null;
  active(): boolean;
  clock(): Clock;
  timers(): Timers;
  environment(): Environment;
  load(attachment: OutboxTransportAttachment): Promise<RuntimeComparisonTransport>;
  /** The Runtime's shared origin network lock; never null (lanes start only under it). */
  acquireNetwork?(): Promise<Held>;
  retiring(): void;
  onError?(error: unknown): void;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
const NativeController = AbortController, abortNative = AbortController.prototype.abort;
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const listen = EventTarget.prototype.addEventListener, unlisten = EventTarget.prototype.removeEventListener;
/** Inert owner. Runtime installs its physical reservation and lifetime observer
 * before start. Explicit permission precedes even Core/environment lookup. */
export function createRuntimeFactComparison(ports: RuntimeFactComparisonPorts, options: unknown) {
  const answer = deferred<ExplicitFactComparisonResult>(), done = deferred<void>(), cancellation = new NativeController();
  let started = false, closed = false, answered = false, failed = false, failure: unknown;
  let core: Fathom | null = null, env: Environment | null = null, record: string | null = null;
  let capability: FiniteFactReceive | null = null, engine: FactReconciliationOperation | null = null;
  let transport: RuntimeComparisonTransport | null = null, query: FactComparisonTransportOperation | null = null;
  let closingTransport: Promise<void> | null = null, exchanging = false, invokingEngine = false, localFinished = false, localTerminal = false, checking = false;
  let have = 0, need = 0;
  const callbacks = new Set<Promise<unknown>>(), authControllers = new Set<AbortController>();
  let authCalls = 0;
  let offCore = () => {}, offEnv = () => {}, offAuthority = () => {}, offEngine = () => {};
  const counts = () => Object.freeze({ have, need });
  function respond(value: ExplicitFactComparisonResult): void { if (!answered) { answered = true; answer.resolve(value); } }
  function refuse(reason: Extract<ExplicitFactComparisonResult, { kind: 'refused' }>['reason']): void { respond({ kind: 'refused', reason, counts: counts() }); }
  function hold(error: unknown): void {
    if (!failed) { failed = true; failure = error; }
    try { ports.onError?.call(undefined, error); } catch { /* Reporting grants no authority. */ }
  }
  const cleanup = (fn: () => void): void => { try { fn(); } catch (error) { hold(error); } };
  function admitted(): boolean { return !closed && !failed && ports.active() && !closed && !failed; }
  function eligible(): boolean {
    if (!admitted() || !core || !env) return false;
    const current = ports.current;
    if (!admitted() || current.call(undefined) !== core || !admitted()) return false;
    const visible = env.visible;
    if (!admitted() || !visible.call(env) || !admitted()) return false;
    const online = env.online;
    if (!admitted() || !online.call(env) || !admitted()) return false;
    const snapshot = core.snapshot;
    if (!admitted()) return false;
    const view = snapshot.call(core);
    if (!admitted() || view === null || record !== null && view.ledger.record.eventId !== record) return false;
    const latest = ports.current;
    return admitted() && latest.call(undefined) === core && admitted();
  }
  function live(): boolean {
    if (!eligible()) return false;
    const actual = capability;
    if (actual !== null) {
      const signal = actual.signal;
      if (!admitted() || aborted.call(signal) || !admitted()) return false;
    }
    return eligible();
  }
  function retiring(): void { if (closed) return; try { ports.retiring(); } catch (error) { hold(error); } finally { void close(); } }
  function closeTransport(): Promise<void> {
    if (closingTransport) return closingTransport;
    if (!transport) return Promise.resolve();
    const actual = deferred<void>(); closingTransport = actual.promise;
    void Promise.resolve().then(() => transport!.close()).then(actual.resolve, error => { hold(error); actual.reject(error); });
    return actual.promise;
  }
  function close(): Promise<void> {
    if (!closed) {
      closed = true; // Invalidate before native/public cancellation callbacks.
      refuse('cancelled');
      cleanup(() => abortNative.call(cancellation));
      for (const auth of [...authControllers]) cleanup(() => abortNative.call(auth));
      cleanup(() => query?.cancel()); cleanup(() => engine?.cancel()); cleanup(() => capability?.cancel());
      cleanup(offEngine); offEngine = () => {}; cleanup(offAuthority); offAuthority = () => {};
      cleanup(offCore); offCore = () => {}; cleanup(offEnv); offEnv = () => {};
      void closeTransport().catch(() => {});
      if (!started) done.resolve();
    }
    return done.promise;
  }
  function changed(): void {
    if (!started || closed || checking) return;
    checking = true;
    void Promise.resolve().then(() => {
      checking = false; if (closed) return;
      try { if (!live()) retiring(); } catch (error) { hold(error); retiring(); }
    });
  }
  function observeAbort(signal: AbortSignal, callback: () => void): () => void {
    listen.call(signal, 'abort', callback, { once: true });
    if (aborted.call(signal)) callback();
    return () => unlisten.call(signal, 'abort', callback);
  }
  function ownedCallback<T>(run: () => Promise<T> | T): Promise<T> {
    // Reserve before any caller input, method getter, policy or callback can reenter.
    const result = deferred<T>(); callbacks.add(result.promise);
    void Promise.resolve().then(run).then(result.resolve, error => { hold(error); result.reject(error); })
      .finally(() => { callbacks.delete(result.promise); });
    return result.promise;
  }
  function authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
    if (closed || localTerminal || authCalls >= 3) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
    authCalls++;
    const controller = new NativeController(); authControllers.add(controller);
    return ownedCallback(async (): Promise<RelayAuthResult> => {
      let remove = () => {};
      try {
        if (closed) return { kind: 'unavailable', reason: 'cancelled' };
        remove = observeAbort(signal, () => abortNative.call(controller));
        const ownedSignal = controller.signal;
        if (aborted.call(ownedSignal) || !live() || localTerminal || engine === null || aborted.call(engine.signal)) return { kind: 'unavailable', reason: 'cancelled' };
        const endpoint = input.endpoint;
        if (aborted.call(ownedSignal) || !live() || localTerminal || endpoint !== engine.scope.endpoint) return { kind: 'unavailable', reason: 'cancelled' };
        const challenge = input.challenge;
        if (aborted.call(ownedSignal) || !live() || localTerminal || aborted.call(engine.signal)) return { kind: 'unavailable', reason: 'cancelled' };
        const authenticate = core!.authenticateRelay;
        if (aborted.call(ownedSignal) || !live() || localTerminal || aborted.call(engine.signal)) return { kind: 'unavailable', reason: 'cancelled' };
        const value = await authenticate.call(core, { endpoint, challenge }, ownedSignal);
        return !aborted.call(ownedSignal) && live() && !localTerminal && !aborted.call(engine.signal) ? value : { kind: 'unavailable', reason: 'cancelled' };
      } finally { cleanup(remove); authControllers.delete(controller); }
    });
  }
  function exchange(frame: Uint8Array, signal: AbortSignal): Promise<FactComparisonExchangeReply> {
    if (exchanging || localTerminal || closed) return Promise.resolve({ kind: 'unavailable' });
    exchanging = true;
    return ownedCallback((): FactComparisonExchangeReply => {
      try {
        if (aborted.call(signal) || !live() || !engine || aborted.call(engine.signal)) return { kind: 'unavailable' };
        const method = engine.exchange;
        if (aborted.call(signal) || !live() || aborted.call(engine.signal)) return { kind: 'unavailable' };
        let value: ReturnType<FactReconciliationOperation['exchange']>;
        invokingEngine = true;
        try { value = method.call(engine, frame); } finally { invokingEngine = false; }
        if (aborted.call(signal) || !live()) return { kind: 'unavailable' };
        if (value.kind === 'refused') { refuse(value.reason); retiring(); return { kind: 'unavailable' }; }
        if (value.kind === 'continue' && aborted.call(engine.signal)) return { kind: 'unavailable' };
        have = value.progress.have; need = value.progress.need;
        if (value.kind === 'continue') return { kind: 'continue', frame: value.frame };
        localTerminal = true;
        if (value.kind === 'finished') { localFinished = true; return { kind: 'finished' }; }
        return { kind: 'bounded' };
      } finally { exchanging = false; }
    });
  }
  async function run(): Promise<void> {
    try {
      if (!admitted()) { refuse('closed'); return; }
      if (!captureFactComparisonPermission(options, admitted)) { refuse(closed ? 'cancelled' : 'disclosure-required'); return; }
      options = undefined;
      const current = ports.current;
      if (!admitted()) { refuse('cancelled'); return; }
      core = current.call(undefined);
      if (!core || !admitted()) { refuse('closed'); return; }
      const environment = ports.environment;
      if (!admitted()) { refuse('cancelled'); return; }
      env = environment.call(undefined);
      if (!eligible()) { refuse('cancelled'); return; }
      const snapshot = core.snapshot;
      if (!eligible()) { refuse('cancelled'); return; }
      record = snapshot.call(core)!.ledger.record.eventId;
      if (!eligible()) { refuse('stale-scope'); return; }
      const subscribeEnv = env.subscribe;
      if (!eligible()) { refuse('cancelled'); return; }
      offEnv = subscribeEnv.call(env, event => { if (event === 'hidden' || event === 'offline') retiring(); });
      if (!eligible()) { refuse('cancelled'); return; }
      const subscribeCore = core.subscribe;
      if (!eligible()) { refuse('cancelled'); return; }
      offCore = subscribeCore.call(core, changed);
      if (!eligible()) { refuse('cancelled'); return; }
      const open = core.openFiniteFactReceive;
      if (!eligible()) { refuse('cancelled'); return; }
      const readWaitTimers = ports.timers;
      if (!eligible()) { refuse('cancelled'); return; }
      const waitTimers = readWaitTimers.call(undefined);
      // Own actual factory, no abort race; waits while the live lane (or another holder) has the Core's one finite receive (spec 05 §6).
      const opened = await openWhenFree(core, input => open.call(core!, input), { signal: cancellation.signal }, waitTimers);
      if (!opened) { refuse('cancelled'); return; }
      if (opened.kind !== 'ready') { refuse(opened.reason); return; }
      capability = opened.operation; // Adopt even after cancellation.
      if (!live()) { refuse('cancelled'); return; }
      offAuthority = observeAbort(capability.signal, retiring);
      if (!live()) { refuse('cancelled'); return; }
      const reconcile = capability.reconcile;
      if (!live()) { refuse('cancelled'); return; }
      const local = await reconcile.call(capability); // Own actual queued metadata startup.
      if (local.kind === 'refused') { refuse(local.reason); return; }
      if (local.kind === 'bounded') { refuse('budget-exhausted'); return; }
      engine = local.operation; // Late ready values must still be cancelled and drained.
      // Spec 05 §6 (M4 task 12c): the snapshot is captured; the Core's one finite receive is given up while the comparison waits on the relay.
      const park = capability.park; park.call(capability);
      if (!live()) { refuse('cancelled'); return; }
      offEngine = observeAbort(engine.signal, () => { if (!invokingEngine) retiring(); });
      if (!live() || aborted.call(engine.signal)) { refuse('stale-scope'); return; }
      const endpoint = engine.scope.endpoint;
      const configuration: OutboxConfiguration = Object.freeze({ mode: 2, revision: record!, relays: [Object.freeze({ id: endpoint, url: endpoint, aliases: Object.freeze([endpoint]) })], media: [], invalid: [] });
      const readClock = ports.clock;
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      const clock = readClock.call(undefined);
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      const readTimers = ports.timers;
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      const timers = readTimers.call(undefined);
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers,
        active: () => live() && (localTerminal || !aborted.call(engine!.signal)),
        configuration: () => live() && (localTerminal || !aborted.call(engine!.signal)) ? configuration : null,
        authenticate });
      const acquire = ports.acquireNetwork;
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      if (acquire) {
        network = await acquire.call(undefined);
        if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      }
      const load = ports.load;
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      transport = await load.call(undefined, attachment);
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      const negentropy = transport.negentropy;
      if (typeof negentropy !== 'function') throw Error('comparison transport unavailable');
      if (!live() || aborted.call(engine.signal)) { refuse('cancelled'); return; }
      query = negentropy.call(transport, engine.scope, engine.initial, { exchange }, cancellation.signal);
      if (!live()) cleanup(() => query?.cancel());
      const [value, physical] = await Promise.allSettled([query.result, query.settled]);
      if (physical.status === 'rejected') hold(physical.reason);
      if (value.status === 'rejected') { hold(value.reason); refuse('storage-error'); return; }
      if (!live()) { refuse('cancelled'); return; }
      const summary = value.value;
      if (summary.stop.kind === 'finished' && !localFinished) { refuse('invalid-input'); return; }
      respond(summary.stop.kind === 'finished' ? { kind: 'compared', summary, counts: counts(), agreement: 'peer-reported' } : { kind: 'stopped', summary, counts: counts() });
    } catch (error) {
      const expectedAbort = closed && error instanceof Error && error.name === 'AbortError';
      if (!expectedAbort) hold(error);
      refuse('storage-error');
    } finally {
      retiring(); void close();
      if (query) { try { await query.settled; } catch (error) { hold(error); } }
      if (engine) { try { await engine.settled; } catch (error) { hold(error); } }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      try { await closeTransport(); } catch { /* First exact failure remains held. */ }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      cleanup(offEngine); offEngine = () => {}; cleanup(offAuthority); offAuthority = () => {};
      cleanup(offCore); offCore = () => {}; cleanup(offEnv); offEnv = () => {};
      if (!failed && network) { try { await network.release(); network = null; } catch (error) { hold(error); } }
      options = undefined; engine = null; capability = null; query = null; transport = null; core = null; env = null; record = null;
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  let network: Held | null = null;
  const operation: ExplicitFactComparisonOperation = Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring });
  return Object.freeze({ operation, start() { if (started || closed) return; started = true; void run(); }, changed, close });
}
