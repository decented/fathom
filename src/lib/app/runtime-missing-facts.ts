import type { Fathom } from '../core';
import type { Held } from '../core/ports';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { FactCandidateSelectionOperation, FactReconciliationOperation, FiniteFactReceive, FiniteFactReceiveProgress } from '../core/sync/finite-receive-types';
import type { OutboxConfiguration } from '../core/sync/outbox';
import type { FactComparisonExchangeReply, FactComparisonSummary, FactComparisonTransport, FactComparisonTransportOperation } from './fact-comparison';
import type { ExplicitFiniteReceiveOperation, FiniteFactReceiveTransport, FiniteFactReceiveTransportOperation, FiniteReceiveController, FiniteReceiveCoreOperation, FiniteReceiveOwner } from './finite-receive';
import { captureMissingFactFetchPermission, captureMissingFactNeedDelta, FACT_COMPARISON_MAX_ITEMS, type ExplicitMissingFactFetchOperation, type ExplicitMissingFactFetchResult } from './missing-facts';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { RuntimeFactComparisonPorts } from './runtime-fact-comparison';
import { openWhenFree, resumeWhenFree } from './receive-turn';
import type { Environment } from './runtime-ports';

export type RuntimeMissingFactsTransport = OutboxTransport & Partial<FactComparisonTransport & FiniteFactReceiveTransport>;
export interface RuntimeMissingFactsPorts extends Omit<RuntimeFactComparisonPorts, 'load'> {
  load(attachment: OutboxTransportAttachment): Promise<RuntimeMissingFactsTransport>;
  /** Internal automatic sync (spec 05 §6): which configured relay; omitted, the canonical first. */
  relayIndex?: number;
  /** The catch-up's own read (spec 05 §6), as in runtime-finite-receive.ts. */
  reading?: true;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); void promise.catch(() => {});
  return { promise, resolve, reject };
}
interface Physical<T> {
  operation: { readonly result: Promise<T>; readonly settled: Promise<void>; cancel(): void };
  result: Promise<T>; settled: Promise<void>; adopting: boolean; cancelled: boolean;
}
const NativeController = AbortController, abortNative = AbortController.prototype.abort;
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const abortReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')!.get!;
const listen = EventTarget.prototype.addEventListener, unlisten = EventTarget.prototype.removeEventListener;
const emptyProgress = (): FiniteFactReceiveProgress => Object.freeze({ attempted: 0, attemptedBytes: 0, admitted: 0, dropped: 0 });

/** Inert until the coordinator installs its actual slot and lifetime observer.
 * Comparison-only permission never reaches this owner as fetch permission. */
export function createRuntimeMissingFacts(ports: RuntimeMissingFactsPorts, options: unknown) {
  const answer = deferred<ExplicitMissingFactFetchResult>(), done = deferred<void>(), cancellation = new NativeController();
  let started = false, closed = false, answered = false, failed = false, failure: unknown, checking = false;
  let core: Fathom | null = null, env: Environment | null = null, record: string | null = null;
  let capability: FiniteFactReceive | null = null, engine: FactReconciliationOperation | null = null, child: FactCandidateSelectionOperation | null = null;
  let engineSettled: Promise<void> | null = null, childSettled: Promise<void> | null = null, adoptingChild = false, childCancelled = false, capabilityCancelled = false, engineCancelled = false;
  let query: Physical<FactComparisonSummary> | null = null;
  let receiveWork: Physical<Awaited<FiniteFactReceiveTransportOperation['result']>> | null = null;
  let receiver: Physical<Awaited<ExplicitFiniteReceiveOperation['result']>> | null = null, controller: FiniteReceiveController | null = null;
  let transport: RuntimeMissingFactsTransport | null = null, closingTransport: Promise<void> | null = null, network: Held | null = null;
  let phase: 'comparison' | 'selecting' | 'receiving' = 'comparison', exchanging = false, invokingEngine = false, invokingIngress = false;
  let localTerminal = false, localFinished = false, ownBudgetTerminal = false, facilityEnding = false;
  let have = 0, need = 0, ids: readonly string[] = Object.freeze([]), progress = emptyProgress(), authCalls = 0;
  const callbacks = new Set<Promise<unknown>>(), authControllers = new Set<AbortController>();
  let offCore = () => {}, offEnv = () => {}, offAuthority = () => {}, offEngine = () => {}, offChild = () => {};
  const counts = () => Object.freeze({ have, need });
  const respond = (value: ExplicitMissingFactFetchResult): void => { if (!answered) { answered = true; answer.resolve(value); } };
  const refuse = (reason: Extract<ExplicitMissingFactFetchResult, { kind: 'refused' }>['reason']): void => respond({ kind: 'refused', reason, counts: counts(), progress: Object.freeze({ ...progress }) });
  function hold(cause: unknown): void {
    if (!failed) { failed = true; failure = cause; }
    try { ports.onError?.call(undefined, cause); } catch { /* Reporting grants no authority. */ }
  }
  const cleanup = (run: () => void): void => { try { run(); } catch (cause) { hold(cause); } };
  const admitted = (): boolean => !closed && !failed && ports.active() && !closed && !failed;
  function eligible(): boolean {
    if (!admitted() || !core || !env) return false;
    const current = ports.current; if (!admitted() || current.call(undefined) !== core || !admitted()) return false;
    const visible = env.visible; if (!admitted() || !visible.call(env) || !admitted()) return false;
    const online = env.online; if (!admitted() || !online.call(env) || !admitted()) return false;
    const snapshot = core.snapshot; if (!admitted()) return false; const view = snapshot.call(core);
    if (!admitted() || !view || record !== null && view.ledger.record.eventId !== record) return false;
    const latest = ports.current; return admitted() && latest.call(undefined) === core && admitted();
  }
  function live(): boolean {
    if (!eligible()) return false;
    if (capability) { const signal = capability.signal; if (!admitted() || aborted.call(signal) && !ownBudgetTerminal || !admitted()) return false; }
    return eligible();
  }
  function observeAbort(signal: AbortSignal, callback: () => void): () => void {
    listen.call(signal, 'abort', callback, { once: true }); if (aborted.call(signal)) callback();
    return () => unlisten.call(signal, 'abort', callback);
  }
  function retiring(): void { if (closed) return; try { ports.retiring(); } catch (cause) { hold(cause); } finally { void close(); } }
  function cancelPhysical<T>(value: Physical<T> | null): void {
    if (!value || value.adopting || value.cancelled) return;
    value.cancelled = true; cleanup(() => { const cancel = value.operation.cancel; cancel.call(value.operation); });
    if (failed && !closed) retiring();
  }
  function observePromise<T>(promise: Promise<T>): Promise<T> {
    void promise.then(undefined, cause => { hold(cause); retiring(); }); return promise;
  }
  function adopt<T>(operation: Physical<T>['operation'], install: (value: Physical<T>) => void): Physical<T> {
    const value: Physical<T> = { operation, result: Promise.resolve(undefined as T), settled: Promise.resolve(), adopting: true, cancelled: false };
    install(value); // Reserve before either returned promise getter can reenter.
    try { value.result = observePromise(Promise.resolve(operation.result)); }
    catch (cause) { hold(cause); value.result = Promise.reject(cause); void value.result.catch(() => {}); }
    try { value.settled = observePromise(Promise.resolve(operation.settled)); }
    catch (cause) { hold(cause); value.settled = Promise.reject(cause); void value.settled.catch(() => {}); }
    value.adopting = false;
    if (closed || failed) { cancelPhysical(value); if (failed && !closed) retiring(); }
    return value;
  }
  function cancelChild(): void {
    if (!child || adoptingChild || childCancelled) return; childCancelled = true;
    cleanup(() => { const cancel = child!.cancel; cancel.call(child); }); if (failed && !closed) retiring();
  }
  function cancelEngine(): void { if (engine && !engineCancelled) { engineCancelled = true; cleanup(() => { const cancel = engine!.cancel; cancel.call(engine); }); } }
  function cancelCapability(): void { if (capability && !capabilityCancelled) { capabilityCancelled = true; cleanup(() => { const cancel = capability!.cancel; cancel.call(capability); }); } }
  function closeTransport(): Promise<void> {
    if (closingTransport) return closingTransport; if (!transport) return Promise.resolve();
    const value = deferred<void>(); closingTransport = value.promise;
    void Promise.resolve().then(() => { const close = transport!.close; return close.call(transport); }).then(value.resolve, cause => { hold(cause); value.reject(cause); });
    return value.promise;
  }
  function close(): Promise<void> {
    if (!closed) {
      closed = true; refuse('cancelled'); cleanup(() => abortNative.call(cancellation));
      for (const auth of [...authControllers]) cleanup(() => abortNative.call(auth));
      cancelPhysical(receiver); cleanup(() => controller?.close()); cancelPhysical(receiveWork); cancelPhysical(query);
      cancelChild(); cancelEngine(); cancelCapability();
      for (const remove of [offChild, offEngine, offAuthority, offCore, offEnv]) cleanup(remove);
      offChild = offEngine = offAuthority = offCore = offEnv = () => {};
      void closeTransport().catch(() => {}); if (!started) done.resolve();
    }
    return done.promise;
  }
  function changed(): void {
    if (!started || closed || checking) return; checking = true;
    void Promise.resolve().then(() => { checking = false; if (closed) return; try { if (!live()) retiring(); } catch (cause) { hold(cause); retiring(); } });
  }
  function ownedCallback<T>(run: () => Promise<T> | T): Promise<T> {
    const value = deferred<T>(); callbacks.add(value.promise);
    void Promise.resolve().then(run).then(value.resolve, cause => { hold(cause); retiring(); value.reject(cause); }).finally(() => { callbacks.delete(value.promise); });
    return value.promise;
  }
  function authLive(signal: AbortSignal): boolean {
    if (aborted.call(signal) || !live() || ownBudgetTerminal || facilityEnding) return false;
    if (phase === 'comparison') return !localTerminal && engine !== null && !aborted.call(engine.signal);
    return phase === 'receiving' && child !== null && !aborted.call(child.signal);
  }
  function authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
    if (closed || authCalls >= 3) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
    authCalls++; const controller = new NativeController(); authControllers.add(controller);
    return ownedCallback(async (): Promise<RelayAuthResult> => {
      let remove = () => {};
      try {
        if (closed) return { kind: 'unavailable', reason: 'cancelled' };
        remove = observeAbort(signal, () => abortNative.call(controller)); const owned = controller.signal;
        if (!authLive(owned)) return { kind: 'unavailable', reason: 'cancelled' };
        const endpoint = input.endpoint; if (!authLive(owned) || endpoint !== capability!.query.endpoint) return { kind: 'unavailable', reason: 'cancelled' };
        const challenge = input.challenge; if (!authLive(owned)) return { kind: 'unavailable', reason: 'cancelled' };
        const method = core!.authenticateRelay; if (!authLive(owned)) return { kind: 'unavailable', reason: 'cancelled' };
        const result = await method.call(core, { endpoint, challenge, ...(ports.reading ? { reading: true as const } : {}) }, owned);
        return authLive(owned) ? result : { kind: 'unavailable', reason: 'cancelled' };
      } finally { cleanup(remove); authControllers.delete(controller); }
    });
  }
  function authenticateComparison(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
    if (closed || phase !== 'comparison' || localTerminal) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
    return authenticate(input, signal);
  }
  function authenticateReceive(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
    if (closed || phase !== 'receiving') return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
    return authenticate(input, signal);
  }
  function exchange(frame: Uint8Array, signal: AbortSignal): Promise<FactComparisonExchangeReply> {
    if (exchanging || localTerminal || closed) return Promise.resolve({ kind: 'unavailable' }); exchanging = true;
    return ownedCallback((): FactComparisonExchangeReply => {
      try {
        if (aborted.call(signal) || !live() || !engine || aborted.call(engine.signal)) return { kind: 'unavailable' };
        const method = engine.exchange; if (aborted.call(signal) || !live() || aborted.call(engine.signal)) return { kind: 'unavailable' };
        invokingEngine = true; let step: ReturnType<FactReconciliationOperation['exchange']>;
        try { step = method.call(engine, frame); } finally { invokingEngine = false; }
        if (aborted.call(signal) || !live()) return { kind: 'unavailable' };
        if (step.kind === 'refused') { refuse(step.reason); retiring(); return { kind: 'unavailable' }; }
        if (step.kind === 'continue' && aborted.call(engine.signal)) return { kind: 'unavailable' };
        have = step.progress.have; need = step.progress.need;
        if (step.kind === 'bounded') { localTerminal = true; return { kind: 'bounded' }; }
        const delta = step.needIds; if (!live() || aborted.call(signal)) return { kind: 'unavailable' };
        const next = captureMissingFactNeedDelta(delta, ids, () => live() && !aborted.call(signal));
        if (next.kind === 'refused') { refuse(next.reason); retiring(); return { kind: 'unavailable' }; } ids = next.ids;
        if (step.kind === 'continue') return { kind: 'continue', frame: step.frame };
        if (ids.length !== need) { refuse('invalid-input'); retiring(); return { kind: 'unavailable' }; }
        localTerminal = true; localFinished = true; return { kind: 'finished' };
      } finally { exchanging = false; }
    });
  }
  function scopeAborted(signal: AbortSignal, ownedChild = false): void {
    if (invokingIngress && abortReason.call(signal) === 'budget-exhausted') { ownBudgetTerminal = true; return; }
    if (!ownedChild || !facilityEnding) retiring();
  }
  async function run(): Promise<void> {
    try {
      if (!admitted()) { refuse('closed'); return; }
      if (!captureMissingFactFetchPermission(options, admitted)) { refuse(closed ? 'cancelled' : 'permission-required'); return; } options = undefined;
      const current = ports.current; if (!admitted()) { refuse('cancelled'); return; } core = current.call(undefined); if (!core || !admitted()) { refuse('closed'); return; }
      const environment = ports.environment; if (!admitted()) { refuse('cancelled'); return; } env = environment.call(undefined); if (!eligible()) { refuse('cancelled'); return; }
      const snapshot = core.snapshot; if (!eligible()) { refuse('cancelled'); return; } record = snapshot.call(core)!.ledger.record.eventId; if (!eligible()) { refuse('stale-scope'); return; }
      const subscribeEnv = env.subscribe; if (!eligible()) { refuse('cancelled'); return; } offEnv = subscribeEnv.call(env, event => { if (event === 'hidden' || event === 'offline') retiring(); });
      if (!eligible()) { refuse('cancelled'); return; } const subscribe = core.subscribe; if (!eligible()) { refuse('cancelled'); return; } offCore = subscribe.call(core, changed);
      if (!eligible()) { refuse('cancelled'); return; } const open = core.openFiniteFactReceive; if (!eligible()) { refuse('cancelled'); return; }
      const readWaitTimers = ports.timers; if (!eligible()) { refuse('cancelled'); return; } const waitTimers = readWaitTimers.call(undefined);
      // Wait while the live lane (or another holder) has the Core's one finite receive, bounded (spec 05 §6).
      const opened = await openWhenFree(core, input => open.call(core!, input), { signal: cancellation.signal, ...(ports.relayIndex === undefined ? {} : { relayIndex: ports.relayIndex }) }, waitTimers); if (!opened) { refuse('cancelled'); return; } if (opened.kind !== 'ready') { refuse(opened.reason); return; } capability = opened.operation;
      if (!live()) { cancelCapability(); refuse('cancelled'); return; } offAuthority = observeAbort(capability.signal, () => scopeAborted(capability!.signal));
      if (!live()) { refuse('cancelled'); return; } const reconcile = capability.reconcile; if (!live()) { refuse('cancelled'); return; }
      const local = await reconcile.call(capability, { maxItems: FACT_COMPARISON_MAX_ITEMS }); if (local.kind === 'refused') { refuse(local.reason); return; } if (local.kind === 'bounded') { refuse('budget-exhausted'); return; }
      engine = local.operation; engineSettled = observePromise(Promise.resolve(engine.settled));
      // Spec 05 §6 (M4 task 12c): the snapshot is captured; the Core's one finite receive is given up while the comparison waits on the relay.
      const park = capability.park; park.call(capability);
      if (!live()) { cancelEngine(); refuse('cancelled'); return; } offEngine = observeAbort(engine.signal, () => { if (!invokingEngine) retiring(); });
      if (!live() || aborted.call(engine.signal)) { refuse('stale-scope'); return; }
      const scope = engine.scope; if (!live()) { refuse('cancelled'); return; } const endpoint = scope.endpoint; if (!live()) { refuse('cancelled'); return; }
      const initial = engine.initial; if (!live()) { refuse('cancelled'); return; }
      const configuration: OutboxConfiguration = Object.freeze({ mode: 2, revision: record!, relays: [Object.freeze({ id: endpoint, url: endpoint, aliases: Object.freeze([endpoint]) })], media: [], invalid: [] });
      const readClock = ports.clock; if (!live()) { refuse('cancelled'); return; } const clock = readClock.call(undefined); if (!live()) { refuse('cancelled'); return; }
      const readTimers = ports.timers; if (!live()) { refuse('cancelled'); return; } const timers = readTimers.call(undefined); if (!live()) { refuse('cancelled'); return; }
      const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers, active: live, configuration: () => live() ? configuration : null, authenticate: authenticateComparison });
      const acquire = ports.acquireNetwork; if (!live()) { refuse('cancelled'); return; }
      if (acquire) { network = await acquire.call(undefined); if (!live()) { refuse('cancelled'); return; } }
      const load = ports.load; if (!live()) { refuse('cancelled'); return; } transport = await load.call(undefined, attachment); if (!live()) { refuse('cancelled'); return; }
      const negentropy = transport.negentropy; if (typeof negentropy !== 'function') throw Error('missing-facts comparison transport unavailable'); if (!live()) { refuse('cancelled'); return; }
      const compared = adopt(negentropy.call(transport, scope, initial, { exchange }, cancellation.signal), value => { query = value; });
      const [logical] = await Promise.allSettled([compared.result, compared.settled]);
      // A peer stop can leave the local engine open without a terminal exchange.
      // Retire it only after the actual transport drains, without replacing that stop.
      if (!localTerminal) { cleanup(offEngine); offEngine = () => {}; cancelEngine(); }
      if (engineSettled) await engineSettled; while (callbacks.size) await Promise.allSettled([...callbacks]);
      if (logical.status === 'rejected') { hold(logical.reason); refuse('storage-error'); return; } if (!live()) { refuse('cancelled'); return; }
      const summary = logical.value; if (summary.stop.kind !== 'finished') { respond({ kind: 'stopped', comparison: summary, counts: counts(), progress }); return; }
      if (!localFinished) { refuse('invalid-input'); return; }
      if (ids.length === 0) { respond({ kind: 'finished', comparison: summary, receive: null, agreement: 'peer-reported', counts: counts(), progress }); return; }
      phase = 'selecting'; cleanup(offEngine); offEngine = () => {};
      // Taken back to select; what arrived live meanwhile is already held, and the pipeline drops it as a duplicate.
      const resumed = await resumeWhenFree(core, capability, cancellation.signal, waitTimers); if (resumed.kind !== 'ready') { refuse(resumed.reason); return; }
      const select = capability.select; if (!live()) { refuse('cancelled'); return; }
      const selected = await select.call(capability, ids); if (selected.kind !== 'ready') { refuse(selected.reason); return; }
      adoptingChild = true; child = selected.operation;
      try { childSettled = observePromise(Promise.resolve(child.settled)); } finally { adoptingChild = false; }
      if (!live()) { cancelChild(); refuse('cancelled'); return; }
      offChild = observeAbort(child.signal, () => scopeAborted(child!.signal, true)); if (!live() || aborted.call(child.signal)) { refuse('stale-scope'); return; }
      const selectedQuery = child.query; if (!live() || selectedQuery.endpoint !== endpoint) { refuse('stale-scope'); return; }
      const receive = transport.receive; if (typeof receive !== 'function') throw Error('missing-facts receive transport unavailable'); if (!live()) { refuse('cancelled'); return; }
      phase = 'receiving'; const actualChild = child, actualCapability = capability, actualCore = core;
      const projected: FiniteReceiveCoreOperation = Object.freeze({ query: selectedQuery, signal: child.signal,
        ingest(wire) {
          return ownedCallback(async () => {
            if (!live() || ownBudgetTerminal || facilityEnding || aborted.call(actualChild.signal)) return { kind: 'refused', reason: 'cancelled', progress };
            const ingest = actualChild.ingest; if (!live() || aborted.call(actualChild.signal)) return { kind: 'refused', reason: 'cancelled', progress };
            invokingIngress = true;
            try { const result = await ingest.call(actualChild, wire); progress = Object.freeze({ ...result.progress }); return result; }
            finally { invokingIngress = false; }
          });
        },
        // Parked while the REQ waits on the relay, taken back per batch (task 12c).
        park: () => !live() || aborted.call(actualChild.signal) ? false : actualCapability.park(),
        resume() {
          return ownedCallback(async () => {
            if (!live() || ownBudgetTerminal || facilityEnding || aborted.call(actualChild.signal)) return { kind: 'refused' as const, reason: 'cancelled' as const };
            return resumeWhenFree(actualCore, actualCapability, cancellation.signal, waitTimers);
          });
        }, cancel() { facilityEnding = true; cancelChild(); } });
      const owner: FiniteReceiveOwner = Object.freeze({ openFiniteFactReceive: async () => live() && !aborted.call(actualChild.signal) ? { kind: 'ready' as const, operation: projected } : { kind: 'refused' as const, reason: 'cancelled' as const } });
      const proxy: FiniteFactReceiveTransport = { receive(query, callbacks, signal) {
        if (!live() || ownBudgetTerminal || facilityEnding || aborted.call(actualChild.signal)) {
          const result: Awaited<FiniteFactReceiveTransportOperation['result']> = { stop: { kind: 'unavailable', reason: 'cancelled' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' };
          return Object.freeze({ result: Promise.resolve(result), settled: Promise.resolve(), cancel() {} });
        }
        try {
          const value = adopt(receive.call(transport!, query, callbacks, signal), work => { receiveWork = work; });
          return Object.freeze({ result: value.result, settled: value.settled, cancel: () => cancelPhysical(value) });
        } catch (cause) { hold(cause); retiring(); throw cause; }
      } };
      const module = await import('./finite-receive');
      if (!live() || aborted.call(actualChild.signal)) { refuse('cancelled'); return; }
      controller = module.createFiniteReceiveFacility().controller({ owner: () => owner, active: live, transport: proxy, authenticate: authenticateReceive });
      const receiving = adopt(controller.start(), value => { receiver = value; });
      const [received] = await Promise.allSettled([receiving.result, receiving.settled]);
      if (received.status === 'rejected') { hold(received.reason); refuse('storage-error'); return; }
      if (!live()) { refuse('cancelled'); return; }
      const result = received.value; progress = Object.freeze({ ...result.progress });
      if (result.kind === 'refused') { refuse(result.reason); return; }
      respond({ kind: 'finished', comparison: summary, receive: result.summary, agreement: 'peer-reported', counts: counts(), progress });
    } catch (cause) {
      if (!(closed && cause instanceof Error && cause.name === 'AbortError')) hold(cause); refuse('storage-error');
    } finally {
      retiring(); void close(); cancelChild(); cancelEngine(); cancelCapability();
      for (const work of [receiver, receiveWork, query]) if (work) { try { await work.settled; } catch (cause) { hold(cause); } }
      for (const promise of [childSettled, engineSettled]) if (promise) { try { await promise; } catch (cause) { hold(cause); } }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      try { await closeTransport(); } catch { /* The first exact failure remains authoritative. */ }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      for (const remove of [offChild, offEngine, offAuthority, offCore, offEnv]) cleanup(remove);
      if (!failed && network) { try { await network.release(); network = null; } catch (cause) { hold(cause); } }
      options = undefined; ids = Object.freeze([]); core = null; env = null; capability = null; engine = null; child = null; transport = null;
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  const operation: ExplicitMissingFactFetchOperation = Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring });
  return Object.freeze({ operation, start() { if (started || closed) return; started = true; void run(); }, changed, close });
}
