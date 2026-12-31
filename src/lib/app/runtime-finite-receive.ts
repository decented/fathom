import type { Clock, Fathom } from '../core';
import type { Held } from '../core/ports';
import type { OutboxConfiguration } from '../core/sync/outbox';
import type { OpenFiniteFactReceiveOptions } from '../core/sync/finite-receive-types';
import type { ExplicitFiniteReceiveOperation, ExplicitFiniteReceiveResult, FiniteFactReceiveSummary, FiniteFactReceiveTransport, FiniteFactReceiveTransportOperation, FiniteReceiveController, FiniteReceiveCoreOperation, FiniteReceiveOwner } from './finite-receive';
import type { OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import type { Environment, Timers } from './runtime-ports';
import { openWhenFree, parkingReceive } from './receive-turn';

export type RuntimeReceiveTransport = OutboxTransport & Partial<FiniteFactReceiveTransport>;
export interface RuntimeFiniteReceivePorts {
  current(): Fathom | null;
  active(): boolean;
  clock(): Clock;
  timers(): Timers;
  environment(): Environment;
  load(attachment: OutboxTransportAttachment): Promise<RuntimeReceiveTransport>;
  /** The Runtime's shared origin network lock; never null (lanes start only under it). */
  acquireNetwork?(): Promise<Held>;
  retiring(): void;
  onError?(error: unknown): void;
  /** Spec 05 §6 paged catch-up (M4 task 12a): the window of this one receive (relay, `since`, `until`, `limit`), and a look at each wire the Core has taken, one
   * ingest at a time: the page's ids and times count only what was ingested, including in the batch that reached the limit, which replies `unavailable` and leaves
   * the wires after the limit untaken. Neither widens the Core-owned query. */
  options?: Pick<OpenFiniteFactReceiveOptions, 'relayIndex' | 'since' | 'until' | 'limit' | 'authors'>;
  observe?(wires: readonly string[]): void;
  /** The catch-up's own read: the one an unbound device may answer AUTH for while a restore is finishing (spec 05 §6). */
  reading?: true;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); void promise.catch(() => {});
  return { promise, resolve, reject };
}
const refused = (reason: 'closed' | 'cancelled' | 'storage-error'): ExplicitFiniteReceiveResult => ({ kind: 'refused', reason,
  progress: { attempted: 0, attemptedBytes: 0, admitted: 0, dropped: 0 } });
const unavailable = (): FiniteFactReceiveSummary => ({ stop: { kind: 'unavailable', reason: 'cancelled' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });

/** One explicit bounded Core receive. Construction is inert. The Runtime owns
 * admission; the actual Core capability owns every filter and ingress decision. */
export function createRuntimeFiniteReceive(ports: RuntimeFiniteReceivePorts) {
  const answer = deferred<ExplicitFiniteReceiveResult>(), done = deferred<void>();
  let answered = false, started = false, closed = false, checking = false;
  let failed = false, failure: unknown;
  let core: Fathom | null = null, env: Environment | null = null;
  let controller: FiniteReceiveController | null = null, actual: ExplicitFiniteReceiveOperation | null = null;
  let transport: RuntimeReceiveTransport | null = null, transportClose: Promise<void> | null = null;
  let network: Held | null = null;
  let offCore = () => {}, offEnv = () => {};
  const respond = (value: ExplicitFiniteReceiveResult): void => { if (!answered) { answered = true; answer.resolve(value); } };
  function hold(error: unknown): void {
    if (!failed) { failed = true; failure = error; }
    try { ports.onError?.(error); } catch { /* A report grants no authority. */ }
  }
  const cleanup = (run: () => void): void => { try { run(); } catch (error) { hold(error); } };
  function admitted(): boolean { return !closed && !failed && ports.active() && !closed && !failed; }
  function eligible(): boolean {
    if (!admitted() || core === null || env === null) return false;
    const current = ports.current;
    if (!admitted()) return false;
    const same = current.call(undefined) === core;
    if (!same || !admitted()) return false;
    const visible = env.visible;
    if (!admitted() || !visible.call(env) || !admitted()) return false;
    const online = env.online;
    if (!admitted() || !online.call(env) || !admitted()) return false;
    const latest = ports.current;
    return admitted() && latest.call(undefined) === core && admitted();
  }
  function retiring(): void { try { ports.retiring(); } catch (error) { hold(error); close(); } }
  function close(): Promise<void> {
    if (!closed) {
      closed = true;
      if (actual) {
        const owned = actual;
        // The facility owns the last acknowledged Core progress. Cancelling
        // must not replace an already committed prefix with zero counters.
        void owned.result.then(respond, error => { hold(error); respond(refused('storage-error')); });
        cleanup(() => owned.cancel());
      } else respond(refused('cancelled'));
      cleanup(() => controller?.close());
      void closeTransport().catch(() => {});
      cleanup(offCore); offCore = () => {}; cleanup(offEnv); offEnv = () => {};
      if (!started) done.resolve();
    }
    return done.promise;
  }
  function changed(): void {
    if (!started || closed || checking) return;
    checking = true;
    void Promise.resolve().then(() => {
      checking = false;
      if (closed) return;
      try { if (!eligible()) retiring(); } catch (error) { hold(error); retiring(); }
    });
  }
  function closeTransport(): Promise<void> {
    if (transportClose) return transportClose;
    if (!transport) return Promise.resolve();
    const closedTransport = deferred<void>(); transportClose = closedTransport.promise;
    void Promise.resolve().then(() => transport!.close()).then(closedTransport.resolve, error => { hold(error); closedTransport.reject(error); });
    return closedTransport.promise;
  }
  const proxy: FiniteFactReceiveTransport = {
    receive(query, callbacks, signal) {
      const result = deferred<FiniteFactReceiveSummary>(), settled = deferred<void>();
      let operation: FiniteFactReceiveTransportOperation | null = null;
      let cancelled = false;
      const cancel = (): void => { cancelled = true; cleanup(() => operation?.cancel()); result.resolve(unavailable()); };
      void (async () => {
        try {
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          // This receive-only projection comes from the actual Core-owned query.
          // It grants no extra endpoint, media role, filter or caller authority.
          const snapshot = core!.snapshot();
          if (cancelled || signal.aborted || !eligible() || snapshot?.ledger.record.storage.mode !== 2) { result.resolve(unavailable()); return; }
          const configuration: OutboxConfiguration = Object.freeze({ mode: 2, revision: snapshot.ledger.record.eventId,
            relays: [Object.freeze({ id: query.endpoint, url: query.endpoint, aliases: Object.freeze([query.endpoint]) })], media: [], invalid: [] });
          const clock = ports.clock();
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          const timers = ports.timers();
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers,
            active: () => !cancelled && !signal.aborted && eligible(),
            configuration: () => !cancelled && !signal.aborted && eligible() ? configuration : null,
            authenticate: async () => ({ kind: 'unavailable' as const, reason: 'closed' as const }) });
          const acquire = ports.acquireNetwork;
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          if (acquire) {
            network = await acquire.call(undefined); // Adopt even after revocation.
            if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          }
          const load = ports.load;
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          transport = await load.call(undefined, attachment); // Adopt late values before checking revocation.
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          const receive = transport.receive;
          if (typeof receive !== 'function') throw Error('finite receive transport unavailable');
          if (cancelled || signal.aborted || !eligible()) { result.resolve(unavailable()); return; }
          operation = receive.call(transport, query, callbacks, signal);
          if (cancelled || signal.aborted || !eligible()) cleanup(() => operation?.cancel());
          const [value, physical] = await Promise.allSettled([operation.result, operation.settled]);
          if (physical.status === 'rejected') hold(physical.reason);
          if (value.status === 'fulfilled') result.resolve(value.value);
          else { hold(value.reason); result.resolve(unavailable()); }
        } catch (error) {
          const revokedAbort = (cancelled || signal.aborted || closed) && error instanceof Error && error.name === 'AbortError';
          if (!revokedAbort) hold(error);
          result.resolve(unavailable());
        }
        finally {
          if (operation) { cleanup(() => operation?.cancel()); try { await operation.settled; } catch (error) { hold(error); } }
          settled.resolve();
        }
      })();
      return Object.freeze({ result: result.promise, settled: settled.promise, cancel });
    },
  };
  async function run(): Promise<void> {
    try {
      if (!admitted()) { respond(refused('closed')); return; }
      const current = ports.current;
      if (!admitted()) { respond(refused('closed')); return; }
      core = current.call(undefined);
      if (!core || !admitted()) { respond(refused('closed')); return; }
      env = ports.environment();
      if (!eligible()) { respond(refused('cancelled')); return; }
      const subscribeEnv = env.subscribe;
      if (!eligible()) { respond(refused('cancelled')); return; }
      offEnv = subscribeEnv.call(env, event => { if (event === 'hidden' || event === 'offline') retiring(); });
      if (!eligible()) { respond(refused('cancelled')); return; }
      const subscribeCore = core.subscribe;
      if (!eligible()) { respond(refused('cancelled')); return; }
      offCore = subscribeCore.call(core, changed);
      if (!eligible()) { respond(refused('cancelled')); return; }
      const module = await import('./finite-receive');
      if (!eligible()) { respond(refused('cancelled')); return; }
      const owned = core, observe = ports.observe;
      const observing = (operation: FiniteReceiveCoreOperation): FiniteReceiveCoreOperation => !observe ? operation : Object.freeze({ ...operation,
        ingest: async (wire: string) => {
          const taken = await operation.ingest(wire);
          if (taken.kind === 'processed') { try { observe.call(ports, [wire]); } catch { /* A look at a wire grants and blocks nothing. */ } }
          return taken;
        } });
      const owner: FiniteReceiveOwner = { openFiniteFactReceive(options) {
        if (!eligible()) return Promise.resolve({ kind: 'refused', reason: 'cancelled' });
        const method = owned.openFiniteFactReceive;
        if (!eligible()) return Promise.resolve({ kind: 'refused', reason: 'cancelled' });
        // Waits while the live lane (or another holder) has the Core's one finite receive, bounded (spec 05 §6); holds it only per batch (task 12c).
        const timers = ports.timers();
        return openWhenFree(owned, input => method.call(owned, input), options, timers)
          .then(opened => !opened ? { kind: 'refused' as const, reason: 'cancelled' as const }
            : opened.kind !== 'ready' ? opened : { kind: 'ready' as const, operation: observing(parkingReceive(owned, opened.operation, options.signal, timers)) });
      } };
      controller = module.createFiniteReceiveFacility().controller({ owner: () => owner, transport: proxy, active: eligible,
        authenticate(input, signal) {
          if (signal.aborted || !eligible()) return Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
          const method = owned.authenticateRelay;
          return !signal.aborted && eligible() ? method.call(owned, ports.reading ? { ...input, reading: true } : input, signal) : Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
        } });
      if (!eligible()) { respond(refused('cancelled')); return; }
      actual = controller.start(ports.options ? { ...ports.options } : {});
      if (!eligible()) cleanup(() => controller?.close());
      respond(await actual.result);
    } catch (error) { hold(error); respond(refused('storage-error')); }
    finally {
      retiring(); close();
      if (actual) { try { await actual.settled; } catch (error) { hold(error); } }
      try { await closeTransport(); } catch { /* The first failure remains sticky. */ }
      cleanup(offCore); offCore = () => {}; cleanup(offEnv); offEnv = () => {};
      if (!failed && network) {
        try { await network.release(); network = null; } catch (error) { hold(error); }
      }
      if (failed) done.reject(failure); else done.resolve();
    }
  }
  const operation: ExplicitFiniteReceiveOperation = Object.freeze({ result: answer.promise, settled: done.promise, cancel: retiring });
  return Object.freeze({ operation, start() { if (started || closed) return; started = true; void run(); }, changed,
    settled: () => done.promise, close });
}
