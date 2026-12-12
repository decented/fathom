import type { OutboxSendInput } from '../../app/outbox-driver';
import type { Timers } from '../../app/runtime-ports';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import type { AttemptOutcome, OutboxConfiguration } from '../../core/sync/outbox';
import { RelayPhysicalWork } from '../../core/sync/relay-physical';
import { parseHostSyncMessage, sameWorkerScope, type HostSyncMessage, type WorkerScope, type WorkerSyncMessage } from './sync-worker-protocol';
import { SyncWorkerRetirementError } from './sync-worker-retirement';

export interface OwnedFactPublication { readonly result: Promise<AttemptOutcome>; readonly settled: Promise<void> }
export interface OwnedFactTransport {
  beginFactPublication(input: OutboxSendInput, signal: AbortSignal): OwnedFactPublication;
  /** Spec 05 §6: a gift wrap addressed to an identity, on a separate unauthenticated connection (`publish-identity`). A relay that
   * demands AUTH yields `unavailable: authorization-unavailable`: not sent, and no device AUTH is ever offered for it. */
  beginIdentityPublication?(input: OutboxSendInput, signal: AbortSignal): OwnedFactPublication;
}
type Configuration = Pick<OutboxConfiguration, 'revision' | 'relays'> & Partial<Pick<OutboxConfiguration, 'invalid'>>;
export interface FactPublicationHostPorts<W extends { scope: WorkerScope }> {
  closed(): boolean; generation(): number; configuration(): Configuration | null;
  current(worker: W | null, generation: number, revision: string): boolean;
  /** The shared Worker still runs: a cancel may be posted even when this view's job is no longer current. */
  alive(worker: W): boolean;
  canAdmit(endpoint: string, eventId: string): boolean; start(): Promise<W>;
  post(worker: W, message: HostSyncMessage): void;
  poison(): void; idle(): void; request(): string; build: string; timers: Timers;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>;
}
interface Job<W> {
  request: string; endpoint: string; eventId: string; revision: string; generation: number; worker: W | null;
  /** `identity` (spec 05 §6) and `calendar` (spec 09 B.4) go on their own unauthenticated connections and never authenticate. */
  role: PublicationRole;
  caller: AbortSignal; controller: AbortController; physical: RelayPhysicalWork; releaseWorker(): void;
  outcome: AttemptOutcome | null; resolve(value: AttemptOutcome): void;
  setup: boolean; dispatched: boolean; workerRetired: boolean; failed: boolean; done: boolean;
  auth: AbortController | null; latestAuth: string | null; authIds: Set<string>;
  removeAbort: (() => void) | null; clearOverall: (() => void) | null;
}
type PublicationRole = 'device' | 'identity' | 'calendar';
const PUBLICATION_TYPES = { device: 'publish-owned', identity: 'publish-identity', calendar: 'publish-calendar' } as const;
export interface FactPublicationHost<W extends { scope: WorkerScope }> extends Required<OwnedFactTransport> {
  /** Spec 09 B.4: a private calendar event as `publish-calendar`, on the unauthenticated calendar connection. The Worker sends it only as its grants allow;
   * a relay that demands AUTH yields `unavailable: authorization-unavailable`, and no device AUTH is ever offered for it. */
  beginCalendarPublication(input: OutboxSendInput, signal: AbortSignal): OwnedFactPublication;
  readonly count: number; readonly admitting: boolean; hasEvent(endpoint: string, eventId: string): boolean; active(): boolean;
  receive(worker: W, message: WorkerSyncMessage): boolean;
  revoke(): void;
  /** The pool has dropped the Worker, whether its native termination succeeded or failed: no terminal from it can be heard now (spec 05 §6). A publication with no answer
   * ends unconfirmed (`unavailable`, no claim either way) and leaves once its page AUTH has drained, so its slot does not outlive the pool; a resend is safe (`duplicate:` counts as accepted). */
  paused(): void;
  failure(cause: unknown): void;
  /** View-scoped cancellation: every job is cancelled in the still-running shared Worker. */
  cancelAll(): void;
  /** Cancels jobs whose view configuration is no longer current. */
  check(): void;
}
const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const addListener = EventTarget.prototype.addEventListener, removeListener = EventTarget.prototype.removeEventListener;

/** An operation terminal joins actual Worker work and actual page AUTH, never pool/Source retirement. */
export function createFactPublicationHost<W extends { scope: WorkerScope }>(ports: FactPublicationHostPorts<W>): FactPublicationHost<W> {
  const jobs = new Set<Job<W>>(); let admitting = false;
  const unavailable = (): AttemptOutcome => ({ kind: 'unavailable', reason: ports.closed() ? 'closed' : 'cancelled' });
  const refused = (outcome: AttemptOutcome): OwnedFactPublication => ({ result: Promise.resolve(outcome), settled: Promise.resolve() });
  function fail(job: Job<W>, cause: unknown): void {
    if (job.done || job.failed) return;
    job.failed = true; job.physical.fail(cause);
    terminal(job, { kind: 'error', code: 'protocol' });
    try { ports.poison(); } catch { /* First exact failure still owns uncertainty. */ }
  }
  function cleanup(job: Job<W>, run: () => void): void {
    try { void job.physical.observe(run, true).catch(cause => fail(job, cause)); }
    catch (cause) { fail(job, cause); }
  }
  function clear(job: Job<W>, key: 'removeAbort' | 'clearOverall'): void {
    const off = job[key]; job[key] = null; if (off) cleanup(job, off);
  }
  function workerRetired(job: Job<W>): void {
    if (job.workerRetired) return; job.workerRetired = true; job.releaseWorker();
  }
  function terminal(job: Job<W>, outcome: AttemptOutcome): void {
    if (job.outcome || job.done) return;
    job.outcome = outcome;
    const auth = job.auth; job.auth = null; job.latestAuth = null;
    clear(job, 'removeAbort'); clear(job, 'clearOverall');
    cleanup(job, () => job.controller.abort()); if (auth) cleanup(job, () => auth.abort());
    cleanup(job, () => ports.idle());
    if (outcome.kind === 'accepted') {
      let current = false;
      try { current = !nativeAborted.call(job.caller) && ports.current(job.worker, job.generation, job.revision); }
      catch (cause) { fail(job, cause); }
      if (!current) outcome = unavailable();
    }
    job.outcome = outcome;
    job.resolve(outcome); job.physical.finish();
  }
  function live(job: Job<W>, worker = job.worker): boolean {
    if (job.done || job.failed || job.outcome) return false;
    if (nativeAborted.call(job.caller) || !ports.current(worker, job.generation, job.revision)) {
      cancel(job); return false;
    }
    return !job.done && !job.failed && !job.outcome;
  }
  function post(job: Job<W>, worker: W, message: HostSyncMessage): Promise<void> {
    try { return job.physical.observe(() => ports.post(worker, message), true).catch(cause => { fail(job, cause); }); }
    catch (cause) { fail(job, cause); return Promise.resolve(); }
  }
  function cancel(job: Job<W>, outcome = unavailable()): void {
    if (job.done || job.outcome) return;
    terminal(job, outcome);
    if (job.dispatched && job.worker && ports.alive(job.worker)) {
      void post(job, job.worker, { type: 'cancel', scope: job.worker.scope, request: job.request });
    }
  }
  function authenticate(job: Job<W>, worker: W, message: Extract<WorkerSyncMessage, { type: 'authenticate' }>): void {
    if (!live(job) || message.endpoint !== job.endpoint || job.authIds.has(message.authId)) return;
    // An identity or calendar publication never authenticates: a device AUTH request for it is a protocol error.
    if (job.role !== 'device') { cancel(job, { kind: 'error', code: 'protocol' }); return; }
    if (job.authIds.size >= 3) { cancel(job, { kind: 'error', code: 'protocol' }); return; }
    job.authIds.add(message.authId);
    const previous = job.auth, controller = new AbortController(); job.auth = controller; job.latestAuth = message.authId;
    if (previous) cleanup(job, () => previous.abort());
    const current = (): boolean => live(job) && job.worker === worker && job.auth === controller && job.latestAuth === message.authId && !nativeAborted.call(controller.signal);
    if (!current()) return;
    try {
      // Own the complete actual body, including result reflection and reply dispatch.
      void job.physical.observe(async () => {
        let body: Promise<RelayAuthResult>;
        try {
          const method = ports.authenticate;
          if (!current()) return;
          body = method.call(ports, { endpoint: job.endpoint, challenge: message.challenge }, controller.signal);
        } catch (cause) { fail(job, cause); return; }
        let value: RelayAuthResult;
        try { value = await body; }
        catch {
          if (current()) await post(job, worker, { type: 'auth-result', scope: worker.scope, request: job.request, authId: message.authId, result: { kind: 'unavailable' } });
          return;
        }
        if (!current()) return;
        const kind = value.kind; if (!current()) return;
        let result: { kind: 'unavailable' } | { kind: 'signed'; eventId: string; eventWire: string } = { kind: 'unavailable' };
        if (kind === 'signed') {
          const eventId = value.eventId; if (!current()) return;
          const eventWire = value.eventWire; if (!current()) return;
          result = { kind, eventId, eventWire };
        }
        if (current()) await post(job, worker, { type: 'auth-result', scope: worker.scope, request: job.request, authId: message.authId, result });
      }, true).catch(cause => fail(job, cause));
    } catch (cause) { fail(job, cause); }
  }
  return {
    get count() { return jobs.size; }, get admitting() { return admitting; },
    hasEvent(endpoint, eventId) { return [...jobs].some(job => job.endpoint === endpoint && job.eventId === eventId); },
    cancelAll() { for (const job of [...jobs]) cancel(job); },
    check() { for (const job of [...jobs]) live(job); },
    active() { return [...jobs].some(job => !job.done && !job.failed && !job.outcome); },
    failure(cause) { for (const job of [...jobs]) fail(job, cause); },
    revoke() { for (const job of [...jobs]) terminal(job, unavailable()); },
    paused() { for (const job of [...jobs]) { terminal(job, unavailable()); workerRetired(job); } },
    receive(worker, message) {
      const job = [...jobs].find(value => value.worker === worker && value.request === ('request' in message ? message.request : null));
      if (!job || job.done || !sameWorkerScope(message.scope, worker.scope)) return false;
      // Its socket's retirement is unknown, so this Worker goes (spec 05 §6). A relay's actual answer that already came still stands; otherwise it ends unconfirmed.
      if (message.type === 'publication-retirement-failed') { terminal(job, unavailable()); workerRetired(job); ports.poison(); return true; }
      if (message.type === 'publication-settled') {
        if (!job.outcome) terminal(job, { kind: 'error', code: 'protocol' });
        workerRetired(job); return true;
      }
      if (!live(job)) return true;
      if (message.type === 'publication-result') { terminal(job, message.outcome); return true; }
      if (message.type === 'authenticate') authenticate(job, worker, message);
      return true;
    },
    beginFactPublication(input, signal) { return begin(input, signal, 'device'); },
    beginIdentityPublication(input, signal) { return begin(input, signal, 'identity'); },
    beginCalendarPublication(input, signal) { return begin(input, signal, 'calendar'); },
  };
  function begin(input: OutboxSendInput, signal: AbortSignal, role: PublicationRole): OwnedFactPublication {
      const type = PUBLICATION_TYPES[role];
      if (ports.closed() || admitting || jobs.size >= 4) return refused(unavailable());
      const physical = new RelayPhysicalWork(); let resolve!: (value: AttemptOutcome) => void;
      const result = new Promise<AttemptOutcome>(yes => { resolve = yes; });
      const job: Job<W> = { request: '', endpoint: '', eventId: '', revision: '', generation: ports.generation(), worker: null, role,
        caller: signal, controller: new AbortController(), physical, releaseWorker: physical.reserve(), outcome: null, resolve,
        setup: true, dispatched: false, workerRetired: false, failed: false, done: false,
        auth: null, latestAuth: null, authIds: new Set(), removeAbort: null, clearOverall: null };
      const releaseSetup = physical.reserve(); jobs.add(job); admitting = true;
      void physical.settled.then(() => { job.done = true; jobs.delete(job); }, cause => fail(job, cause));
      let eventId = '', wire = '', valid = true;
      try {
        if (nativeAborted.call(signal)) { terminal(job, unavailable()); valid = false; }
        else {
          const payload = input.payload;
          if (payload.kind !== 'event') { terminal(job, { kind: 'error', code: 'protocol' }); valid = false; }
          else {
            const endpoint = input.endpoint; job.endpoint = endpoint.id;
            const url = endpoint.url; eventId = payload.eventId; wire = payload.wire; job.eventId = eventId;
            // The same event on the same endpoint is exclusive; different events share the endpoint.
            if ([...jobs].some(other => other !== job && other.endpoint === job.endpoint && other.eventId === eventId)) {
              terminal(job, { kind: 'error', code: 'protocol' }); valid = false;
            }
            const configuration = job.outcome ? null : ports.configuration();
            if (!configuration || configuration.invalid?.some(issue => issue.role === 'relay') || !configuration.relays.some(target => target.id === job.endpoint && target.url === url) || url !== job.endpoint) {
              terminal(job, { kind: 'error', code: 'protocol' }); valid = false;
            } else {
              job.revision = configuration.revision; job.request = ports.request();
              const scope: WorkerScope = { protocol: 5, instance: '0'.repeat(32), revision: job.revision, build: ports.build };
              if (!parseHostSyncMessage({ type, scope, request: job.request, endpoint: job.endpoint, eventId, wire }) || !ports.canAdmit(job.endpoint, eventId)) {
                terminal(job, { kind: 'error', code: 'protocol' }); valid = false;
              }
            }
          }
        }
      } catch { terminal(job, { kind: 'error', code: 'protocol' }); valid = false; }
      finally { admitting = false; }
      // Setup is owned before callbacks can run; its actual startup promise is never raced away.
      void physical.observe(async () => {
        if (!valid || !live(job)) return;
        const abort = (): void => cancel(job);
        job.removeAbort = () => removeListener.call(signal, 'abort', abort);
        addListener.call(signal, 'abort', abort, { once: true });
        if (!live(job)) return;
        const timers = ports.timers, schedule = timers.schedule;
        if (!live(job)) return;
        const off = schedule.call(timers, 90_000, () => cancel(job, { kind: 'error', code: 'timeout' }));
        if (typeof off !== 'function') throw Error('Missing private publication timer cleanup');
        if (job.outcome) cleanup(job, off); else job.clearOverall = off;
        if (!live(job)) return;
        let worker: W;
        try { worker = await ports.start(); }
        catch (cause) {
          // A Worker that failed native termination during startup: the pool is dropped, and this publication, never dispatched, goes with it.
          if (cause instanceof SyncWorkerRetirementError) terminal(job, unavailable());
          else terminal(job, { kind: 'error', code: 'connection' });
          return;
        }
        if (!live(job, worker)) return;
        job.worker = worker; job.dispatched = true;
        // The pool's post sends the view's current calendar grants first, on this Worker, when it has not had them (spec 09 B.4).
        await post(job, worker, { type, scope: worker.scope, request: job.request, endpoint: job.endpoint, eventId, wire });
      }, true).catch(cause => fail(job, cause)).finally(() => {
        job.setup = false; if (!job.dispatched) workerRetired(job); releaseSetup();
      });
      return { result, settled: physical.settled };
  }
}
