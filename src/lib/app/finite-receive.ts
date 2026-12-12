import type { RelayAuthResult } from '../core/sync/device-auth';
import type { FactComparisonExchangeReply, FactComparisonTransportOperation } from './fact-comparison';
import type { FiniteFactQuery, FiniteFactReceive, IdentityWrapScope, SyncQuery, FiniteFactReceiveProgress, FiniteFactReceiveRefusal, OpenFiniteFactReceiveOptions, OpenFiniteFactReceiveResult } from '../core/sync/finite-receive-types';
import { utf8 } from '../core/bytes';
import { captureFiniteFactOptions } from '../core/sync/requested-fact-ids';

export type FiniteFactBatchReply = 'ack' | 'unavailable' | 'failed';
export type FiniteFactReceiveStop =
  | { kind: 'eose'; hints: { finish: boolean; more: boolean; auth: boolean } }
  | { kind: 'bounded'; reason: 'event-limit' | 'byte-limit' | 'queue-limit' | 'frame-limit' | 'control-limit' }
  | { kind: 'refused'; reason: 'restricted' | 'blocked' | 'rate-limited' | 'auth-required' | 'other' }
  | { kind: 'error'; code: 'timeout' | 'connection' | 'protocol' | 'local-ingress' }
  | { kind: 'unavailable'; reason: 'cancelled' | 'closed' | 'busy' | 'stale-scope' | 'auth-unavailable' };
export interface FiniteFactReceiveSummary {
  stop: FiniteFactReceiveStop;
  receivedEvents: number;
  receivedBytes: number;
  deliveredEvents: number;
  relayComplete: 'unverified';
}
export interface FiniteFactReceiveTransportOperation {
  readonly result: Promise<FiniteFactReceiveSummary>;
  readonly settled: Promise<void>;
  cancel(): void;
}
export interface FiniteFactReceiveCallbacks {
  batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply>;
  authenticate(challenge: string, signal: AbortSignal): Promise<RelayAuthResult>;
  /** Live subscriptions only: the relay sent EOSE (stored events delivered). Never a completeness claim. */
  eose?(): void;
}
/** Spec 05 §6: one finite read of gift wraps addressed to a person's identity, on the unauthenticated identity connection (never authenticated; a relay that
 * demands AUTH ends it as `unavailable: auth-unavailable`). Takes the pool's one finite query slot. */
export interface IdentityReadTransport {
  receiveIdentity(query: SyncQuery, callbacks: { batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply> }, signal: AbortSignal): FiniteFactReceiveTransportOperation;
  /** Spec 05 §6: one windowless Negentropy comparison of the identity's gift wraps (`kinds:[1059]`, `#p:[identity]`, no since/until/limit) on the same unauthenticated
   * identity connection; the local side (the wraps this device has settled) is the caller's. Takes the pool's one finite query/NEG slot. */
  identityNegentropy?(scope: IdentityWrapScope, initial: Uint8Array, callbacks: { exchange(frame: Uint8Array, signal: AbortSignal): Promise<FactComparisonExchangeReply> },
    signal: AbortSignal): FactComparisonTransportOperation;
}
/** Ciphertext-only adapter. Actual core operations never cross this boundary. */
export interface FiniteFactReceiveTransport {
  receive(query: FiniteFactQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal): FiniteFactReceiveTransportOperation;
}
/** The inbound controller receives no local inventory or reconciliation methods. With `park` and `resume` (spec 05 §6, M4 task 12c) it holds the
 * Core's one finite receive only while it ingests a batch: parked from before the REQ, and `resume` (which waits while another holder has it) before
 * each batch. Without them it keeps the admission for the whole receive. */
export type FiniteReceiveCoreOperation=Pick<FiniteFactReceive,'query'|'signal'|'ingest'|'cancel'>&(Pick<FiniteFactReceive,'park'|'resume'>|{park?:undefined;resume?:undefined});
export type FiniteReceiveCoreOpenResult=Exclude<OpenFiniteFactReceiveResult,{kind:'ready'}>|{kind:'ready';operation:FiniteReceiveCoreOperation};
export interface FiniteReceiveOwner {
  openFiniteFactReceive(options: OpenFiniteFactReceiveOptions): Promise<FiniteReceiveCoreOpenResult>;
}
export interface FiniteReceivePorts {
  owner(): FiniteReceiveOwner;
  transport: FiniteFactReceiveTransport;
  active(): boolean;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>;
}
export type ExplicitFiniteReceiveResult =
  | { kind: 'finished'; summary: FiniteFactReceiveSummary; progress: FiniteFactReceiveProgress }
  | { kind: 'refused'; reason: FiniteFactReceiveRefusal; progress: FiniteFactReceiveProgress };
export interface ExplicitFiniteReceiveOperation {
  readonly result: Promise<ExplicitFiniteReceiveResult>;
  /** Joins actual begin/ingest and physical transport cleanup, never an abort race. */
  readonly settled: Promise<void>;
  cancel(): void;
}
export interface FiniteReceiveController {
  start(options?: OpenFiniteFactReceiveOptions): ExplicitFiniteReceiveOperation;
  /** Hide, writer loss, switch or invalidated attachment; no implicit retry. */
  cancel(): void;
  close(): void;
}
export interface FiniteReceiveFacility {
  controller(ports: FiniteReceivePorts): FiniteReceiveController;
}
const emptyProgress = (): FiniteFactReceiveProgress => ({ attempted: 0, attemptedBytes: 0, admitted: 0, dropped: 0 });
const safe = (fn: () => void): void => { try { fn(); } catch { /* cleanup cannot grant admission */ } };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }

let occupied: object | null = null;

/** All wrappers share one app-realm gate, outside facade/controller lifetimes. A blocked old
 * core promise keeps this one physical reservation even after its worker terminates. */
export function createFiniteReceiveFacility(): FiniteReceiveFacility {
  return { controller(ports) {
    let closed = false;
    let current: { cancel(reason?: 'cancelled' | 'closed' | 'stale-scope'): void } | null = null;
    return {
      start(options = {}) {
        const result = deferred<ExplicitFiniteReceiveResult>(), settled = deferred<void>();
        let progress = emptyProgress();
        if (closed || occupied !== null) {
          result.resolve({ kind: 'refused', reason: closed ? 'closed' : 'busy', progress }); settled.resolve();
          return { result: result.promise, settled: settled.promise, cancel() {} };
        }
        // Reserve before active/options getters, signal registration or owner callbacks.
        const reservation = {}; occupied = reservation;
        const cancellation = new AbortController();
        let cancelled = false, answered = false, revoked = false, ingesting = false, transportEnded = false;
        let boundedStop: Extract<FiniteFactReceiveStop, { kind: 'bounded' }> | null = null;
        let owner: FiniteReceiveOwner | null = null, core: FiniteReceiveCoreOperation | null = null;
        let transport: FiniteFactReceiveTransportOperation | null = null;
        let batchPending: Promise<FiniteFactBatchReply> | null = null, pendingWires: string[] | null = null, sequence = 1;
        let removeExternal = () => {}, removeCore = () => {};
        const authWork = new Set<{ cancellation: AbortController; promise: Promise<RelayAuthResult> }>();
        let authCalls = 0;
        const answer = (value: ExplicitFiniteReceiveResult): void => { if (!answered) { answered = true; result.resolve(value); } };
        const cancel = (reason: 'cancelled' | 'closed' | 'stale-scope' = 'cancelled'): void => {
          if (cancelled) return;
          cancelled = true;
          if (pendingWires) pendingWires.length = 0;
          // Invalidate before any externally reentrant cancellation callback.
          const owned = core; core = null;
          safe(() => owned?.cancel());
          safe(() => cancellation.abort());
          for (const auth of [...authWork]) safe(() => auth.cancellation.abort());
          safe(() => transport?.cancel());
          answer({ kind: 'refused', reason, progress: { ...progress } });
        };
        const operation = { cancel }; current = operation;
        const facadeLive = (): boolean => {
          if (cancelled || closed || current !== operation || occupied !== reservation) return false;
          const active = ports.active();
          const sameOwner = owner === null || ports.owner() === owner;
          return active && sameOwner && !cancelled && !closed && current === operation && occupied === reservation;
        };
        const authorityLive = (): boolean => !revoked && facadeLive();
        const live = (): boolean => !transportEnded && authorityLive();
        const run = async (): Promise<void> => {
          try {
            let captured: OpenFiniteFactReceiveOptions;
            try {
              captured = captureFiniteFactOptions(options);
              // The relays a storage change left are fact repair's alone (spec 05 §1): an explicit receive never names them.
              if (captured.repair !== undefined) throw Error('repair-only option');
              const external = captured.signal;
              if (external !== undefined) {
                if (!external || typeof external !== 'object' || typeof external.addEventListener !== 'function' || typeof external.removeEventListener !== 'function' || typeof external.aborted !== 'boolean') throw Error('invalid signal');
                const abort = () => cancel();
                removeExternal = () => external.removeEventListener('abort', abort);
                external.addEventListener('abort', abort, { once: true });
                if (external.aborted) cancel();
              }
            } catch { answer({ kind: 'refused', reason: 'invalid-options', progress }); return; }
            if (!live()) { cancel(closed ? 'closed' : 'cancelled'); return; }
            owner = ports.owner();
            if (!live()) { cancel('stale-scope'); return; }
            const opened = await owner.openFiniteFactReceive({ ...captured, signal: cancellation.signal });
            if (opened.kind !== 'ready') { answer({ ...opened, progress }); return; }
            const owned = opened.operation;
            if (!live()) { safe(() => owned.cancel()); cancel(closed ? 'closed' : 'stale-scope'); return; }
            core = owned;
            const coreAborted = (): void => {
              if (!ingesting) { cancel('stale-scope'); return; }
              // Own ingress may revoke before returning its committed progress. Stop
              // dispatch immediately, but let that actual result classify exhaustion.
              revoked = true;
              for (const auth of [...authWork]) safe(() => auth.cancellation.abort());
              if (pendingWires) pendingWires.length = 0;
              if (owned.signal.reason !== 'budget-exhausted') {
                safe(() => cancellation.abort());
                safe(() => transport?.cancel());
              }
            };
            removeCore = () => owned.signal.removeEventListener('abort', coreAborted);
            owned.signal.addEventListener('abort', coreAborted, { once: true });
            if (owned.signal.aborted || !live()) { cancel('stale-scope'); return; }
            // Spec 05 §6 (M4 task 12c): the admission is given up while the REQ waits on the relay, and taken back per batch.
            let parked = false;
            const parking = owned.park ? owned : null; // the type carries `park` and `resume` together
            const park = (): void => { if (!parked && parking && core === owned && !owned.signal.aborted) { try { parked = parking.park() === true; } catch { parked = false; } } };
            const callbacks: FiniteFactReceiveCallbacks = {
              batch(next, wires) {
                if (!live() || core !== owned || owned.signal.aborted) return Promise.resolve('unavailable');
                if (batchPending || next !== sequence || !Array.isArray(wires) || wires.length === 0 || wires.length > 32) return Promise.resolve('failed');
                let bytes = 0;
                for (const wire of wires) {
                  if (typeof wire !== 'string' || !wire.length || wire.length > 2 * 1024 * 1024) return Promise.resolve('failed');
                  const wireBytes = utf8(wire).byteLength;
                  if (wireBytes > 2 * 1024 * 1024) return Promise.resolve('failed');
                  bytes += wireBytes;
                  if (bytes > 4 * 1024 * 1024) return Promise.resolve('failed');
                }
                const immutable = [...wires]; pendingWires = immutable;
                // Register synchronously before invoking a core method or its callbacks.
                const job = Promise.resolve().then(async (): Promise<FiniteFactBatchReply> => {
                  if (parked && parking) {
                    const resumed = await parking.resume();
                    if (resumed.kind !== 'ready') {
                      if (live() && core === owned && !owned.signal.aborted) { answer({ kind: 'refused', reason: resumed.reason, progress: { ...progress } }); cancel(); }
                      return 'unavailable';
                    }
                    parked = false;
                  }
                  try { return await ingestBatch(); } finally { park(); }
                }).catch(() => { answer({ kind: 'refused', reason: 'storage-error', progress: { ...progress } }); cancel(); return 'failed' as const; });
                async function ingestBatch(): Promise<FiniteFactBatchReply> {
                  while (immutable.length) {
                    const wire = immutable.shift()!;
                    if (!live() || core !== owned || owned.signal.aborted) return 'unavailable';
                    ingesting = true;
                    const ingress = await owned.ingest(wire).finally(() => { ingesting = false; });
                    progress = { ...ingress.progress };
                    if (ingress.kind === 'refused' && ingress.reason === 'budget-exhausted' || ingress.kind === 'processed' && ingress.scope === 'exhausted') {
                      boundedStop = { kind: 'bounded', reason: progress.attempted >= owned.query.filter.limit ? 'event-limit' : 'byte-limit' };
                      revoked = true; core = null;
                      if (pendingWires) pendingWires.length = 0;
                      safe(removeCore); removeCore = () => {};
                      safe(() => owned.cancel());
                      for (const auth of [...authWork]) safe(() => auth.cancellation.abort());
                      // Return the batch result so the transport can report its actual
                      // frame/ack counters. Canonical core progress is a separate unit.
                      return 'unavailable';
                    }
                    if (ingress.kind === 'refused') { answer({ kind: 'refused', reason: ingress.reason, progress: { ...progress } }); cancel(); return ingress.reason === 'storage-error' ? 'failed' : 'unavailable'; }
                    if (ingress.scope !== 'live') { cancel('stale-scope'); return 'unavailable'; }
                  }
                  if (!live() || core !== owned || owned.signal.aborted) return 'unavailable';
                  sequence++;
                  return 'ack';
                }
                batchPending = job;
                void job.finally(() => { if (batchPending === job) { batchPending = null; pendingWires = null; } });
                return job;
              },
              authenticate(challenge, signal) {
                if (authCalls >= 3 || cancelled || transportEnded) return Promise.resolve({ kind: 'unavailable', reason: 'closed' });
                authCalls++;
                const auth = { cancellation: new AbortController(), promise: Promise.resolve<RelayAuthResult>({ kind: 'unavailable', reason: 'closed' }) };
                // Own admission before any signal/getter/port callback can reenter.
                authWork.add(auth);
                auth.promise = Promise.resolve().then(async (): Promise<RelayAuthResult> => {
                  const abort = () => auth.cancellation.abort();
                  let remove = () => {};
                  try {
                    remove = () => signal.removeEventListener('abort', abort);
                    signal.addEventListener('abort', abort, { once: true });
                    if (signal.aborted) abort();
                    if (!live() || core !== owned || owned.signal.aborted || auth.cancellation.signal.aborted) return { kind: 'unavailable', reason: 'closed' };
                    const reply = await ports.authenticate({ endpoint: owned.query.endpoint, challenge }, auth.cancellation.signal);
                    return live() && core === owned && !owned.signal.aborted && !auth.cancellation.signal.aborted ? reply : { kind: 'unavailable', reason: 'closed' };
                  } catch { return { kind: 'unavailable', reason: 'closed' }; }
                  finally { safe(remove); }
                }).finally(() => { authWork.delete(auth); });
                return auth.promise;
              },
            };
            park();
            transport = ports.transport.receive(owned.query, callbacks, cancellation.signal);
            if (!live()) safe(() => transport?.cancel());
            // Observe both immediately. Neither rejection nor logical cancellation frees
            // the reservation while another actual operation remains unresolved.
            const [received] = await Promise.allSettled([Promise.resolve().then(() => transport!.result).then((summary) => {
              transportEnded = true;
              if (pendingWires) pendingWires.length = 0;
              return summary;
            }), Promise.resolve().then(() => transport!.settled)]);
            if (batchPending) await batchPending;
            if (boundedStop && !cancelled) {
              if (!facadeLive()) { cancel(closed ? 'closed' : 'stale-scope'); return; }
              if (received.status === 'fulfilled') answer({ kind: 'finished', summary: { ...received.value, stop: boundedStop }, progress: { ...progress } });
              else answer({ kind: 'refused', reason: 'storage-error', progress: { ...progress } });
              return;
            }
            if (!authorityLive() || owned.signal.aborted) { cancel(closed ? 'closed' : 'stale-scope'); return; }
            if (received.status === 'fulfilled') answer({ kind: 'finished', summary: received.value, progress: { ...progress } });
            else answer({ kind: 'refused', reason: 'storage-error', progress: { ...progress } });
          } catch {
            answer({ kind: 'refused', reason: 'storage-error', progress: { ...progress } });
          } finally {
            safe(removeExternal); safe(removeCore);
            for (const auth of [...authWork]) safe(() => auth.cancellation.abort());
            const owned = core; core = null;
            safe(() => owned?.cancel());
            if (transport) {
              safe(() => transport?.cancel());
              try { await transport.settled; } catch { /* actual rejection is settlement */ }
            }
            if (batchPending) await batchPending;
            while (authWork.size) await Promise.allSettled([...authWork].map((auth) => auth.promise));
            if (current === operation) current = null;
            if (occupied === reservation) occupied = null;
            settled.resolve();
          }
        };
        void run();
        return { result: result.promise, settled: settled.promise, cancel: () => cancel() };
      },
      cancel() { current?.cancel(); },
      close() { if (closed) return; closed = true; current?.cancel('closed'); },
    };
  } };
}
