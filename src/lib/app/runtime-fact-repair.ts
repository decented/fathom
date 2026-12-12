import type { Fathom } from '../core';
import type { Held } from '../core/ports';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { FactCandidateSelectionOperation, FactReconciliationOperation, FiniteFactReceive } from '../core/sync/finite-receive-types';
import type { OutboxConfiguration, OutboxSessionPort, PreparedAttempt } from '../core/sync/outbox';
import type { FactComparisonExchangeReply, FactComparisonSummary, FactComparisonTransport, FactComparisonTransportOperation } from './fact-comparison';
import { captureMissingFactNeedDelta, FACT_COMPARISON_MAX_ITEMS } from './missing-facts';
import { utf8 } from '../core/bytes';
import { silentMarker } from '../core/sync/relay-size';
import { captureFactRepairPermission, FACT_REPAIR_MAX_BYTES, type ExplicitFactRepairOperation, type ExplicitFactRepairResult, type FactRepairProgress } from './fact-repair';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { RuntimeFactComparisonPorts } from './runtime-fact-comparison';
import { openWhenFree, resumeWhenFree } from './receive-turn';
import type { Environment } from './runtime-ports';

export type RuntimeFactRepairTransport = OutboxTransport & Partial<FactComparisonTransport>;
export interface RuntimeFactRepairPorts extends Omit<RuntimeFactComparisonPorts, 'load'> {
  load(attachment: OutboxTransportAttachment): Promise<RuntimeFactRepairTransport>;
  /** Internal automatic sync (spec 05 §6): which configured relay; omitted, the canonical first. */
  relayIndex?: number;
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
const listen = EventTarget.prototype.addEventListener, unlisten = EventTarget.prototype.removeEventListener;
const emptyProgress = (): FactRepairProgress => Object.freeze({ selected: 0, prepared: 0, blocked: 0, attempted: 0, attemptedBytes: 0, accepted: 0, refused: 0, errors: 0, unavailable: 0, applied: 0, ignored: 0, receiptErrors: 0 });

/** Inert until the coordinator installs its actual slot and lifetime observer.
 * Comparison and incoming permissions grant no outgoing ciphertext publication. */
export function createRuntimeFactRepair(ports: RuntimeFactRepairPorts, options: unknown) {
  const answer = deferred<ExplicitFactRepairResult>(), done = deferred<void>(), cancellation = new NativeController();
  let started = false, closed = false, answered = false, failed = false, failure: unknown, checking = false;
  let core: Fathom | null = null, env: Environment | null = null, record: string | null = null;
  let capability: FiniteFactReceive | null = null, engine: FactReconciliationOperation | null = null, child: FactCandidateSelectionOperation | null = null;
  let engineSettled: Promise<void> | null = null, childSettled: Promise<void> | null = null, adoptingChild = false, childCancelled = false, capabilityCancelled = false, engineCancelled = false;
  let query: Physical<FactComparisonSummary> | null = null;
  let outbox: OutboxSessionPort | null = null, prepared: PreparedAttempt | null = null;
  let configuration: OutboxConfiguration | null = null;
  let transport: RuntimeFactRepairTransport | null = null, closingTransport: Promise<void> | null = null, network: Held | null = null;
  let phase: 'comparison' | 'selecting' | 'publishing' = 'comparison', exchanging = false, invokingEngine = false;
  let localTerminal = false, localFinished = false;
  let have = 0, need = 0, ids: readonly string[] = Object.freeze([]), progress = emptyProgress(), authCalls = 0;
  const callbacks = new Set<Promise<unknown>>(), authControllers = new Set<AbortController>();
  let offCore = () => {}, offEnv = () => {}, offAuthority = () => {}, offEngine = () => {}, offChild = () => {};
  const counts = () => Object.freeze({ have, need });
  const respond = (value: ExplicitFactRepairResult): void => { if (!answered) { answered = true; answer.resolve(value); } };
  const refuse = (reason: Extract<ExplicitFactRepairResult, { kind: 'refused' }>['reason']): void => respond({ kind: 'refused', reason, counts: counts(), progress: Object.freeze({ ...progress }) });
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
    for (const operation of [capability, child]) if (operation) { const signal = operation.signal; if (!admitted() || aborted.call(signal) || !admitted()) return false; }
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
  function releasePrepared(): void {
    const attempt = prepared; prepared = null;
    if (attempt && outbox) cleanup(() => { const release = outbox!.release; release.call(outbox, attempt.token); });
  }
  function close(): Promise<void> {
    if (!closed) {
      closed = true; refuse('cancelled'); cleanup(() => abortNative.call(cancellation));
      for (const auth of [...authControllers]) cleanup(() => abortNative.call(auth));
      releasePrepared(); cancelPhysical(query);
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
    if (aborted.call(signal) || !live()) return false;
    if (phase === 'comparison') return !localTerminal && engine !== null && !aborted.call(engine.signal);
    return phase === 'publishing' && prepared !== null && child !== null && !aborted.call(child.signal);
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
        const result = await method.call(core, { endpoint, challenge }, owned);
        return authLive(owned) ? result : { kind: 'unavailable', reason: 'cancelled' };
      } finally { cleanup(remove); authControllers.delete(controller); }
    });
  }
  function authenticateComparison(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
    if (closed || phase !== 'comparison' || localTerminal) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
    return authenticate(input, signal);
  }
  function authenticatePublication(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult> {
    if (closed || phase !== 'publishing') return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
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
        const delta = step.haveIds; if (!live() || aborted.call(signal)) return { kind: 'unavailable' };
        const next = captureMissingFactNeedDelta(delta, ids, () => live() && !aborted.call(signal));
        if (next.kind === 'refused') { refuse(next.reason); retiring(); return { kind: 'unavailable' }; } ids = next.ids;
        if (step.kind === 'continue') return { kind: 'continue', frame: step.frame };
        if (ids.length !== have) { refuse('invalid-input'); retiring(); return { kind: 'unavailable' }; }
        localTerminal = true; localFinished = true; return { kind: 'finished' };
      } finally { exchanging = false; }
    });
  }
  async function run(): Promise<void> {
    try {
      if (!admitted()) { refuse('closed'); return; }
      if (!captureFactRepairPermission(options, admitted)) { refuse(closed ? 'cancelled' : 'permission-required'); return; } options = undefined;
      const current = ports.current; if (!admitted()) { refuse('cancelled'); return; } core = current.call(undefined); if (!core || !admitted()) { refuse('closed'); return; }
      const environment = ports.environment; if (!admitted()) { refuse('cancelled'); return; } env = environment.call(undefined); if (!eligible()) { refuse('cancelled'); return; }
      const snapshot = core.snapshot; if (!eligible()) { refuse('cancelled'); return; } record = snapshot.call(core)!.ledger.record.eventId; if (!eligible()) { refuse('stale-scope'); return; }
      const subscribeEnv = env.subscribe; if (!eligible()) { refuse('cancelled'); return; } offEnv = subscribeEnv.call(env, event => { if (event === 'hidden' || event === 'offline') retiring(); });
      if (!eligible()) { refuse('cancelled'); return; } const subscribe = core.subscribe; if (!eligible()) { refuse('cancelled'); return; } offCore = subscribe.call(core, changed);
      if (!eligible()) { refuse('cancelled'); return; } const open = core.openFiniteFactReceive; if (!eligible()) { refuse('cancelled'); return; }
      const readWaitTimers = ports.timers; if (!eligible()) { refuse('cancelled'); return; } const waitTimers = readWaitTimers.call(undefined);
      // Wait while the live lane (or another holder) has the Core's one finite receive, bounded (spec 05 §6).
      const opened = await openWhenFree(core, input => open.call(core!, input), { signal: cancellation.signal, repair: true, ...(ports.relayIndex === undefined ? {} : { relayIndex: ports.relayIndex }) }, waitTimers); if (!opened) { refuse('cancelled'); return; } if (opened.kind !== 'ready') { refuse(opened.reason); return; } capability = opened.operation;
      if (!live()) { cancelCapability(); refuse('cancelled'); return; } offAuthority = observeAbort(capability.signal, retiring);
      if (!live()) { refuse('cancelled'); return; } const getOutbox = core.outbox; if (!live()) { refuse('cancelled'); return; }
      outbox = getOutbox.call(core); if (!live()) { refuse('cancelled'); return; }
      const read = outbox.read; if (!live()) { refuse('cancelled'); return; }
      const queue = await read.call(outbox); if (!live()) { refuse('cancelled'); return; }
      configuration = queue.configuration;
      // spec 05 §1: the relays a storage change left stay in repair for 30 days.
      if (configuration.mode !== 2 || configuration.invalid.some(problem => problem.role === 'relay') || ![...configuration.relays, ...configuration.previous ?? []].some(relay => relay.id === capability!.query.endpoint)) { refuse('invalid-configuration'); return; }
      if (!live()) { refuse('cancelled'); return; } const reconcile = capability.reconcile; if (!live()) { refuse('cancelled'); return; }
      const local = await reconcile.call(capability, { maxItems: FACT_COMPARISON_MAX_ITEMS }); if (local.kind === 'refused') { refuse(local.reason); return; } if (local.kind === 'bounded') { refuse('budget-exhausted'); return; }
      engine = local.operation; engineSettled = observePromise(Promise.resolve(engine.settled));
      // Spec 05 §6 (M4 task 12c): the snapshot is captured; the Core's one finite receive is given up while the comparison waits on the relay.
      const park = capability.park; park.call(capability);
      if (!live()) { cancelEngine(); refuse('cancelled'); return; } offEngine = observeAbort(engine.signal, () => { if (!invokingEngine) retiring(); });
      if (!live() || aborted.call(engine.signal)) { refuse('stale-scope'); return; }
      const scope = engine.scope; if (!live()) { refuse('cancelled'); return; } const endpoint = scope.endpoint; if (!live()) { refuse('cancelled'); return; }
      const initial = engine.initial; if (!live()) { refuse('cancelled'); return; }
      const selectedConfiguration = Object.freeze({ ...configuration, relays: Object.freeze([...configuration.relays, ...configuration.previous ?? []].filter(relay => relay.id === endpoint).slice(0, 1)), media: Object.freeze([]) });
      const readClock = ports.clock; if (!live()) { refuse('cancelled'); return; } const clock = readClock.call(undefined); if (!live()) { refuse('cancelled'); return; }
      const readTimers = ports.timers; if (!live()) { refuse('cancelled'); return; } const timers = readTimers.call(undefined); if (!live()) { refuse('cancelled'); return; }
      const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers, active: live, configuration: () => live() ? selectedConfiguration : null, authenticate: authenticateComparison });
      const acquire = ports.acquireNetwork; if (!live()) { refuse('cancelled'); return; }
      if (acquire) { network = await acquire.call(undefined); if (!live()) { refuse('cancelled'); return; } }
      const load = ports.load; if (!live()) { refuse('cancelled'); return; } transport = await load.call(undefined, attachment); if (!live()) { refuse('cancelled'); return; }
      const negentropy = transport.negentropy; if (typeof negentropy !== 'function') throw Error('fact-repair comparison transport unavailable'); if (!live()) { refuse('cancelled'); return; }
      const compared = adopt(negentropy.call(transport, scope, initial, { exchange }, cancellation.signal), value => { query = value; });
      const [logical] = await Promise.allSettled([compared.result, compared.settled]);
      // A peer can stop before the local engine reaches a terminal exchange.
      // Retire that engine before joining it, without changing the peer stop.
      if (!localTerminal) { cleanup(offEngine); offEngine = () => {}; cancelEngine(); }
      if (engineSettled) await engineSettled; while (callbacks.size) await Promise.allSettled([...callbacks]);
      if (logical.status === 'rejected') { hold(logical.reason); refuse('storage-error'); return; } if (!live()) { refuse('cancelled'); return; }
      const summary = logical.value; if (summary.stop.kind !== 'finished') { respond({ kind: 'stopped', comparison: summary, counts: counts(), progress }); return; }
      if (!localFinished) { refuse('invalid-input'); return; }
      if (ids.length === 0) { respond({ kind: 'finished', comparison: summary, remotePossession: 'unverified', agreement: 'peer-reported', counts: counts(), progress }); return; }
      phase = 'selecting'; cleanup(offEngine); offEngine = () => {};
      const resumed = await resumeWhenFree(core, capability, cancellation.signal, waitTimers); if (resumed.kind !== 'ready') { refuse(resumed.reason); return; }
      const select = capability.select; if (!live()) { refuse('cancelled'); return; }
      const selected = await select.call(capability, ids); if (selected.kind !== 'ready') { refuse(selected.reason); return; }
      // The selection keeps the cut's erasure fence through publishing; the admission is given up again (nothing is ingested).
      park.call(capability);
      adoptingChild = true; child = selected.operation;
      try { childSettled = observePromise(Promise.resolve(child.settled)); } finally { adoptingChild = false; }
      if (!live()) { cancelChild(); refuse('cancelled'); return; }
      offChild = observeAbort(child.signal, retiring); if (!live() || aborted.call(child.signal)) { refuse('stale-scope'); return; }
      const selectedQuery = child.query; if (!live() || selectedQuery.endpoint !== endpoint) { refuse('stale-scope'); return; }
      // The local selection owns the exact original cut's erasure signal. It
      // starts no incoming REQ and supplies no publication authority.
      // The NEG adapter and its AUTH entry retire before a separate publication
      // adapter is acquired. Old metadata AUTH can never gain send authority.
      await closeTransport(); if (!live()) { refuse('cancelled'); return; }
      transport = null; closingTransport = null; query = null;
      phase = 'publishing'; progress = Object.freeze({ ...progress, selected: ids.length });
      const publicationAttachment: OutboxTransportAttachment = Object.freeze({ clock, timers, active: live,
        configuration: () => live() ? selectedConfiguration : null, authenticate: authenticatePublication });
      const publicationLoad = ports.load; if (!live()) { refuse('cancelled'); return; }
      transport = await publicationLoad.call(undefined, publicationAttachment); if (!live()) { refuse('cancelled'); return; }
      for (const eventId of ids) {
        if (!live()) { refuse('cancelled'); return; }
        const prepare = core.prepareFactRepair; if (!live()) { refuse('cancelled'); return; }
        const result = await prepare.call(core, { expectedRecord: record!, configurationRevision: configuration.revision, endpoint, eventId, signal: cancellation.signal });
        if (result.kind === 'ready') prepared = result.attempt; // Adopt late tokens before testing retirement.
        if (!live()) { releasePrepared(); refuse('cancelled'); return; }
        if (result.kind === 'blocked') { progress = Object.freeze({ ...progress, blocked: progress.blocked + 1 }); continue; }
        if (result.kind === 'refused') { refuse(result.reason); return; }
        const attempt = prepared!;
        progress = Object.freeze({ ...progress, prepared: progress.prepared + 1 });
        if (attempt.payload.kind !== 'event' || attempt.payload.eventId !== eventId || attempt.endpoint.id !== endpoint || attempt.configurationRevision !== configuration.revision) { refuse('invalid-input'); return; }
        const bytes = utf8(attempt.payload.wire).length;
        if (progress.attemptedBytes + bytes > FACT_REPAIR_MAX_BYTES) { respond({ kind: 'bounded', reason: 'payload-byte-limit', comparison: summary, counts: counts(), progress }); return; }
        const send = transport.send; if (!live()) { refuse('cancelled'); return; }
        progress = Object.freeze({ ...progress, attempted: progress.attempted + 1, attemptedBytes: progress.attemptedBytes + bytes });
        const outcome = await send.call(transport, { endpoint: attempt.endpoint, payload: attempt.payload }, cancellation.signal);
        if (!live()) { refuse('cancelled'); return; }
        progress = Object.freeze({ ...progress, ...(outcome.kind === 'accepted' ? { accepted: progress.accepted + 1 } : outcome.kind === 'refused' && !silentMarker(outcome) ? { refused: progress.refused + 1 } : outcome.kind === 'error' || silentMarker(outcome) ? { errors: progress.errors + 1 } : { unavailable: progress.unavailable + 1 }) });
        const complete = outbox.complete; if (!live()) { refuse('cancelled'); return; }
        const completed = await complete.call(outbox, attempt.token, outcome);
        if (completed.kind === 'applied') progress = Object.freeze({ ...progress, applied: progress.applied + 1 });
        else if (completed.kind === 'storage-error') { progress = Object.freeze({ ...progress, receiptErrors: progress.receiptErrors + 1 }); refuse('storage-error'); return; }
        else progress = Object.freeze({ ...progress, ignored: progress.ignored + 1 });
        releasePrepared(); if (!live()) { refuse('cancelled'); return; }
      }
      respond({ kind: 'finished', comparison: summary, agreement: 'peer-reported', remotePossession: 'unverified', counts: counts(), progress });
    } catch (cause) {
      if (!(closed && cause instanceof Error && cause.name === 'AbortError')) hold(cause); refuse('storage-error');
    } finally {
      retiring(); void close(); cancelChild(); cancelEngine(); cancelCapability();
      for (const work of [query]) if (work) { try { await work.settled; } catch (cause) { hold(cause); } }
      for (const promise of [childSettled, engineSettled]) if (promise) { try { await promise; } catch (cause) { hold(cause); } }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      try { await closeTransport(); } catch { /* The first exact failure remains authoritative. */ }
      while (callbacks.size) await Promise.allSettled([...callbacks]);
      for (const remove of [offChild, offEngine, offAuthority, offCore, offEnv]) cleanup(remove);
      if (!failed && network) { try { await network.release(); network = null; } catch (cause) { hold(cause); } }
      releasePrepared(); options = undefined; ids = Object.freeze([]); configuration = null; outbox = null; core = null; env = null; capability = null; engine = null; child = null; transport = null;
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  const operation: ExplicitFactRepairOperation = Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring });
  return Object.freeze({ operation, start() { if (started || closed) return; started = true; void run(); }, changed, close });
}
