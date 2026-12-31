import type { RemovalTransport } from '../../app/removal-publisher';
import { createNegentropyHostLane,type NegentropyHostLane } from './sync-worker-negentropy-host';
import type { BoundNegentropyOperation } from './finite-negentropy-binding';
import type { NegentropyExchangeReply,NegentropyQueryScope } from './finite-negentropy-types';
import type { FiniteFactReceiveCallbacks, FiniteFactReceiveSummary, FiniteFactReceiveTransport, IdentityReadTransport, FiniteFactReceiveTransportOperation, FiniteFactBatchReply } from '../../app/finite-receive';
import type { AuthorizeUpload, OutboxTransport } from '../../app/outbox-driver';
import type { Timers } from '../../app/runtime-ports';
import type { RelayAuthResult } from '../../core/sync/device-auth';
import type { AttemptOutcome, OutboxConfiguration } from '../../core/sync/outbox';
import { BLOSSOM_HOST_TIMEOUT_MS, BLOSSOM_SETTLE_GRACE_MS, MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from './blossom-policy';
import type { BlobFetchOutcome, BlobFetchTransport } from '../../app/blob-fetch';
import { validUploadBuffer } from './body-ownership';
import { browserEndpointCodec } from './sync-endpoint';
import { captureCalendarReadFilter, parseHostSyncMessage, parseWorkerSyncMessage, sameWorkerScope, SYNC_POOL_REVISION, validCalendarGrants, type HostSyncMessage, type WorkerScope } from './sync-worker-protocol';
import type { CalendarGrant, CalendarReadResult, CalendarReadStop, CalendarTransport } from '../../app/calendar-transport';
import { SyncWorkerRetirementError } from './sync-worker-retirement';
import { captureSyncQuery } from './finite-facts-parser';
import { LIVE_SUBSCRIPTIONS_MAX, type SyncQuery } from '../../core/sync/finite-receive-types';
import { createFactPublicationHost, type FactPublicationHost, type OwnedFactTransport } from './sync-worker-publication-host';

export interface SyncNegentropyTransport {
  negentropy(scope:NegentropyQueryScope,initial:Uint8Array,callbacks:{exchange(frame:Uint8Array,signal:AbortSignal):Promise<NegentropyExchangeReply>},signal:AbortSignal):BoundNegentropyOperation;
}
export interface SyncWorkerEndpoint {
  post(message: HostSyncMessage, transfer?: readonly ArrayBuffer[]): void;
  onMessage(fn: (value: unknown) => void): () => void;
  onFailure(fn: () => void): () => void;
  /** Returns only after native termination, or throws a retirement error. */
  terminate(): void;
}
type Configuration = Pick<OutboxConfiguration, 'revision' | 'relays'> & Partial<Pick<OutboxConfiguration, 'media' | 'invalid'>>;
/** One Worker incarnation at a time, shared by every attached view. */
export interface SyncWorkerPoolPorts {
  start(signal: AbortSignal): Promise<SyncWorkerEndpoint>;
  instance(): string;
  build: string;
  takeUploadBody?(bytes: Uint8Array): ArrayBuffer;
  /** Called once when uncertain Worker cleanup poisons this pool; every view is then closed and the owner replaces the pool. */
  onPoison?(): void;
}
/** One operation's attachment: its own timers, currentness, configuration and device AUTH. */
export interface SyncWorkerViewPorts {
  timers: Timers;
  active(): boolean;
  configuration(): Configuration | null;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>;
  /** Told once when the pool is poisoned (its views are closed for good). What it had out settles with it (spec 05 §6). */
  poisoned?(): void;
  /** Told how each native termination of this pool's Worker went, also once this view has closed (false: it failed, once per pool). Pass the same function for every view of one owner. */
  terminated?: (clean: boolean) => void;
}
export type SyncWorkerHostPorts = SyncWorkerPoolPorts & SyncWorkerViewPorts;
/** Spec 05 §6 live: a standing subscription on the view's configured relay, sharing the device socket. */
export interface SyncLiveTransport { live(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal): FiniteFactReceiveTransportOperation }
/** Spec 05 §6: the live lane's own bounded read (its paged read of this device's wraps), on the view's configured relay. */
export interface SyncLaneReadTransport { receive(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal): FiniteFactReceiveTransportOperation }
export type SyncWorkerView = OutboxTransport & FiniteFactReceiveTransport & SyncLaneReadTransport & SyncNegentropyTransport & OwnedFactTransport & SyncLiveTransport & IdentityReadTransport & BlobFetchTransport & Required<Pick<RemovalTransport, 'deleteBlob'>> & CalendarTransport;
export interface SyncWorkerPool {
  /** A view's jobs use its own configuration, currentness and AUTH; closing the last view terminates the Worker. */
  attach(view: SyncWorkerViewPorts): SyncWorkerView;
  close(): Promise<void>;
}
interface View {
  ports: SyncWorkerViewPorts; closed: boolean; closing: Promise<void> | null; pausing: boolean;
  /** Bumped by view and pool pauses; a job admitted under an older epoch is no longer current. */
  epoch: number;
  /** Configuration revision of the view's current host jobs; a change pauses this view only. */
  revision: string | null;
  listeners: Set<(event: { endpoint: string; connectionId: string; eventIds?: readonly string[] }) => void>;
  /** Result/settlement promises of this view's operations, joined by a non-last close. */
  work: Set<Promise<unknown>>;
  factLane: FactPublicationHost<RunningWorker>; negLane: NegentropyHostLane<RunningWorker>;
  /** Spec 09 B.4: this view's calendar grants (a validated copy) and their key; sent to a Worker before this view's calendar work when it has other ones. The Worker
   * holds them under `grantsView`, beside other views' (m6). */
  grants: CalendarGrant[]; grantsKey: string; grantsView: string;
  /** Spec 09 B.4 (M6): this view's device and identity keys, told to the Worker before any grant; the Worker's list only grows. */
  protect: string[];
}
/** Spec 09 B.8: one calendar read in the shared Worker, answered by its one `calendar-read-result`. */
interface CalendarRead {
  request: string; view: View; epoch: number; generation: number; worker: RunningWorker | null; done: boolean;
  resolve(value: CalendarReadResult): void; clearOverall(): void; removeAbort(): void;
}
/** A calendar read's whole deadline on the page: its wait for a socket, the connection and the read. */
const CALENDAR_READ_HOST_TIMEOUT_MS = 100_000;
const NO_GRANTS = JSON.stringify([]);
interface JobBase {
  request: string; endpoint: string; generation: number; configuration: string; view: View; epoch: number;
  cancellation: AbortController; callerSignal: AbortSignal; done: boolean;
  clearOverall(): void; removeAbort(): void; resolve(outcome: AttemptOutcome): void;
  authCancellation: AbortController | null;
}
interface QueryJob extends JobBase {
  kind: 'query'; live: boolean;
  identity?: boolean; authPending: Set<Promise<unknown>>; authIds: Set<string>; latestAuth: string | null; callbacks: FiniteFactReceiveCallbacks | null;
  summary: FiniteFactReceiveSummary | null; resolveSummary(value: FiniteFactReceiveSummary): void; resolveSettled(): void;
  sequence: number; batch: Promise<FiniteFactBatchReply> | null; starting: boolean; retired: boolean; cancelled: boolean;
  clearGrace: (() => void) | null; owner: RunningWorker | null;
}
interface EventJob extends JobBase { kind: 'event'; eventId: string; authIds: Set<string>; latestAuth: string | null }
interface BlobJob extends JobBase {
  kind: 'blob'; sha256: string; declaredSize: number;
  /** A retrieval (`download`), not an upload: it has no body to send and no credential, and its bytes arrive in `sink`. */
  download: boolean; sink: { body: ArrayBuffer | null } | null;
  body: ArrayBuffer | null; owner: RunningWorker | null;
  outcome: AttemptOutcome | null; cancelled: boolean; clearGrace: (() => void) | null;
  authorizeUpload: AuthorizeUpload | null; authId: string | null;
}
type Job = EventJob | BlobJob | QueryJob;
interface RunningWorker {
  endpoint: SyncWorkerEndpoint; scope: WorkerScope; generation: number;
  ready: Promise<void>; isReady: boolean; allowed: string;
  /** The key of the calendar grants this Worker last received from each view; a fresh Worker has none. */
  granted: Map<string, string>;
  /** The keys this Worker has been told never to grant or sign for (M6). */
  protected: Set<string>;
  readyResolve(): void; readyReject(): void; dispose(): void;
}

/** A single-view pool: one operation's transport, closed with its only view. */
export function createSyncWorkerTransport(ports: SyncWorkerHostPorts): SyncWorkerView {
  return createSyncWorkerPool(ports).attach(ports);
}

/** Ciphertext network ownership only. Actual completion tokens remain in the driver.
 * One Worker serves every attached view; its allowlists are the union of the views' current
 * configurations and change in place (`configure`), never by a restart. */
export function createSyncWorkerPool(ports: SyncWorkerPoolPorts): SyncWorkerPool {
  let generation = 0, serial = 0, viewSerial = 0, closed = false, retiring = false, poisoned = false, admittingBlob = false, admittingDownload = false;
  let queryOutstanding: QueryJob | null = null, admittingQuery = false;
  let unsafeNativeRetirement = false;
  let running: RunningWorker | null = null;
  let starting: { cancellation: AbortController; promise: Promise<RunningWorker> } | null = null;
  const jobs = new Map<string, Job>();
  const views = new Set<View>();
  const calendarReads = new Map<string, CalendarRead>();
  // Page AUTH bodies of ordinary publications outlive their logical jobs; keyed by endpoint and event.
  const relayAuth = new Map<string, Set<Promise<unknown>>>();
  const eventKey = (endpoint: string, eventId: string): string => `${endpoint}\0${eventId}`;
  // A Worker whose native termination failed may still hold sockets: the reference is kept, and this pool never restarts. Its owner drops the pool, and a fresh one has its own budget (spec 05 §6).
  const unsafeWorkers = new Set<SyncWorkerEndpoint>();
  const terminationWatchers = new Set<(clean: boolean) => void>();
  const terminationWent = (clean: boolean): void => { for (const told of [...terminationWatchers]) { try { told(clean); } catch { /* Reporting grants no authority. */ } } };
  /** Uncertain Worker cleanup: refuse new work and tell the owner once, so it can replace the pool (spec 05 §6). */
  function poison(): void {
    if (poisoned) return;
    poisoned = true; pause();
    const report = ports.onPoison; if (report) { try { report.call(ports); } catch { /* Reporting grants no authority. */ } }
    if (unsafeNativeRetirement) terminationWent(false);
    for (const view of [...views]) { const told = view.ports.poisoned; if (told) { try { told.call(view.ports); } catch { /* Reporting grants no authority. */ } } }
  }
  const lanesFailure = (cause: unknown): void => { for (const view of [...views]) { view.negLane.failure(cause); view.factLane.failure(cause); } };
  const safe = (fn: () => void): Promise<void> => {
    try { return Promise.resolve(fn()).catch(lanesFailure); }
    catch(cause) { lanesFailure(cause); return Promise.resolve(); }
  };
  const unavailable = (view?: View): { kind: 'unavailable'; reason: 'closed' | 'cancelled' } => ({ kind: 'unavailable', reason: closed || poisoned || view?.closed ? 'closed' : 'cancelled' });
  const currentConfiguration = (view: View): Configuration | null => {
    try {
      const expected = generation, epoch = view.epoch;
      const stale = (): boolean => closed || poisoned || retiring || view.closed || generation !== expected || view.epoch !== epoch;
      if (stale()) return null;
      if (!view.ports.active() || stale()) return null;
      const value = view.ports.configuration();
      return stale() ? null : value;
    } catch { return null; }
  };
  function current(job: Job): boolean {
    const configuration = currentConfiguration(job.view);
    return jobs.get(job.request) === job && job.generation === generation && job.epoch === job.view.epoch && !job.done && configuration?.revision === job.configuration;
  }
  const live = (job: Job): boolean => {
    if (!current(job) || job.cancellation.signal.aborted) return false;
    if (job.kind === 'event') return true;
    return !job.cancelled && (job.kind === 'query' ? job.summary === null : job.outcome === null);
  };
  const liveWork = (view: View): boolean => [...jobs.values()].some((job) => job.view === view && live(job)) || view.factLane.active() || view.negLane.active()
    || [...calendarReads.values()].some((read) => read.view === view && !read.done);
  const anyLiveWork = (): boolean => [...views].some(liveWork);
  const eventCount = (): number => [...jobs.values()].filter((job) => job.kind === 'event').length + [...views].reduce((sum, view) => sum + view.factLane.count, 0);
  /** The same event on the same endpoint stays exclusive across views; anything else may share. */
  const eventBusy = (endpoint: string, eventId: string, except?: View): boolean => !!relayAuth.get(eventKey(endpoint, eventId))?.size
    || [...jobs.values()].some((job) => job.kind === 'event' && job.endpoint === endpoint && job.eventId === eventId)
    || [...views].some((view) => view !== except && view.factLane.hasEvent(endpoint, eventId));
  /** Union of the views' current configurations; a role with an invalid configuration contributes nothing. */
  function allowlist(): { relays: string[]; media: string[] } {
    const relays = new Set<string>(), media = new Set<string>();
    for (const view of [...views]) {
      const configuration = currentConfiguration(view);
      if (!configuration) continue;
      if (!configuration.invalid?.some((issue) => issue.role === 'relay')) for (const target of configuration.relays) relays.add(target.id);
      if (!configuration.invalid?.some((issue) => issue.role === 'media')) for (const target of configuration.media ?? []) if (browserEndpointCodec.mediaAuthHost!(target.id) !== null) media.add(target.id);
    }
    return { relays: [...relays].sort(), media: [...media].sort() };
  }
  /** Changes the running Worker's allowlists in place when the union changed. */
  function configure(worker: RunningWorker): void {
    if (worker !== running || worker.generation !== generation) return;
    const lists = allowlist(), key = JSON.stringify(lists);
    if (key === worker.allowed) return;
    const message: HostSyncMessage = { type: 'configure', scope: worker.scope, ...lists };
    // An oversized union keeps the previous allowlist; the Worker then refuses the extra endpoint.
    if (!parseHostSyncMessage(message)) return;
    worker.allowed = key; worker.endpoint.post(message);
  }
  /** Spec 09 B.4: the view's grants reach this Worker before the calendar work that relies on them (channel order), once per change and per Worker. */
  function sendGrants(view: View, worker: RunningWorker): void {
    if (worker !== running || worker.generation !== generation) return;
    const fresh = view.protect.filter((key) => !worker.protected.has(key));
    if (fresh.length) {
      const protect: HostSyncMessage = { type: 'calendar-protect', scope: worker.scope, keys: fresh };
      if (!parseHostSyncMessage(protect)) throw Error('Invalid calendar keys');
      for (const key of fresh) worker.protected.add(key);
      worker.endpoint.post(protect);
    }
    if ((worker.granted.get(view.grantsView) ?? NO_GRANTS) === view.grantsKey) return;
    const message: HostSyncMessage = { type: 'calendar-grants', scope: worker.scope, view: view.grantsView, grants: view.grants.map((grant) => ({ share: grant.share, pub: grant.pub, relays: [...grant.relays] })) };
    if (!parseHostSyncMessage(message)) throw Error('Invalid calendar grants');
    worker.granted.set(view.grantsView, view.grantsKey); worker.endpoint.post(message);
  }
  function post(worker: RunningWorker, message: HostSyncMessage, transfer?: readonly ArrayBuffer[]): void {
    if (worker !== running || worker.generation !== generation || !parseHostSyncMessage(message)) throw Error('Invalid or stale worker operation');
    if (message.type === 'publish' || message.type === 'publish-owned' || message.type === 'upload' || message.type === 'download' || message.type === 'query-start' || message.type === 'live-start' || message.type === 'identity-query-start' || message.type === 'neg-start' || message.type === 'identity-neg-start'
      || message.type === 'publish-calendar' || message.type === 'calendar-read-start') {
      // Channel order makes the allowlist current before the dispatch arrives.
      configure(worker);
    }
    worker.endpoint.post(message, transfer);
  }
  function revokeAuth(job: Job): AbortController | null {
    const controller = job.authCancellation; job.authCancellation = null;
    if (job.kind === 'blob') { job.authorizeUpload = null; job.authId = null; }
    else job.latestAuth = null;
    return controller;
  }
  function finish(job: Job, outcome: AttemptOutcome): void {
    if (job.kind === 'query') {
      queryTerminal(job, { stop: { kind: 'unavailable', reason: closed || job.view.closed ? 'closed' : 'cancelled' }, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
      job.retired = true; finishQuery(job); return;
    }
    if (job.done) return;
    job.done = true;
    if (jobs.get(job.request) === job) jobs.delete(job.request);
    const auth = revokeAuth(job);
    safe(job.removeAbort); safe(job.clearOverall);
    if (job.kind === 'blob') { if (job.clearGrace) safe(job.clearGrace); job.clearGrace = null; job.body = null; job.owner = null; }
    safe(() => job.cancellation.abort()); if (auth) safe(() => auth.abort());
    if (job.kind === 'blob' && outcome.kind === 'accepted') {
      const configuration = currentConfiguration(job.view);
      if (job.callerSignal.aborted || job.cancelled || generation !== job.generation || job.epoch !== job.view.epoch || configuration?.revision !== job.configuration) outcome = unavailable(job.view);
    }
    // Bytes a retrieval parked are released unless the job ends accepted.
    if (job.kind === 'blob' && job.sink && outcome.kind !== 'accepted') job.sink.body = null;
    job.resolve(outcome);
  }
  const querySummary = (stop: FiniteFactReceiveSummary['stop']): FiniteFactReceiveSummary => ({ stop, receivedEvents: 0, receivedBytes: 0, deliveredEvents: 0, relayComplete: 'unverified' });
  function finishQuery(job: QueryJob): void {
    // A batch being ingested and page AUTH still drain first, on a poisoned pool too: Worker termination does not settle Core work. A dropped pool's read then
    // settles (spec 05 §6): its Worker's settlement can no longer be heard, and a read has nothing to double-apply, so its owner does not wait on it.
    if (job.done || !job.retired || job.batch || job.starting || job.authPending.size) return;
    job.done = true;
    if (jobs.get(job.request) === job) jobs.delete(job.request);
    if (queryOutstanding === job) queryOutstanding = null;
    const auth = revokeAuth(job); job.callbacks = null; job.owner = null;
    safe(job.removeAbort); safe(job.clearOverall);
    if (job.clearGrace) safe(job.clearGrace); job.clearGrace = null;
    safe(() => job.cancellation.abort()); if (auth) safe(() => auth.abort());
    if (!job.summary) queryTerminal(job, querySummary({ kind: 'error', code: 'protocol' }));
    job.resolveSettled();
  }
  function queryTerminal(job: QueryJob, summary: FiniteFactReceiveSummary): void {
    if (job.summary) return;
    job.summary = summary;
    const auth = revokeAuth(job); if (auth) safe(() => auth.abort());
    job.resolveSummary(summary);
    if (!job.done && !job.clearGrace) {
      try {
        const clear = job.view.ports.timers.schedule(2000, () => abandonQuery(job));
        if (job.done) safe(clear); else job.clearGrace = clear;
      } catch { abandonQuery(job); }
    }
  }
  /** A query whose Worker settlement is late is abandoned alone: the Worker keeps retiring its socket (and refuses another
   * query as busy until then) while every other view's work in the shared Worker goes on. */
  function abandonQuery(job: QueryJob): void {
    if (job.done || job.retired) return;
    if (!job.summary) queryTerminal(job, querySummary({ kind: 'error', code: 'timeout' }));
    if (!job.cancelled) cancelQuery(job);
    // Local Core ingress and page AUTH still drain before the job settles.
    job.retired = true; finishQuery(job);
  }
  function cancelQuery(job: QueryJob, reason: 'cancelled' | 'closed' | 'stale-scope' = closed || job.view.closed ? 'closed' : 'cancelled'): void {
    if (job.done || job.cancelled) return;
    job.cancelled = true;
    const auth = revokeAuth(job); if (auth) safe(() => auth.abort());
    queryTerminal(job, querySummary({ kind: 'unavailable', reason }));
    safe(() => job.cancellation.abort());
    if (job.owner && job.owner === running) safe(() => post(job.owner!, { type: 'cancel', scope: job.owner!.scope, request: job.request }));
    // Undispatched: retire now, or let the startup continuation retire it without dispatch.
    else if (!job.starting) { job.retired = true; finishQuery(job); }
  }
  /** Ends one calendar read once; a read the Worker did not answer is cancelled there too. */
  function endRead(read: CalendarRead, value: CalendarReadResult, answered = false): void {
    if (read.done) return;
    read.done = true;
    if (calendarReads.get(read.request) === read) calendarReads.delete(read.request);
    safe(read.removeAbort); safe(read.clearOverall);
    const worker = read.worker; read.worker = null;
    if (!answered && worker && worker === running && worker.generation === generation) safe(() => post(worker, { type: 'cancel', scope: worker.scope, request: read.request }));
    read.resolve(value);
    idle();
  }
  function terminate(endpoint: SyncWorkerEndpoint): boolean {
    // Ordinary native termination (hide, offline, last view closed) is a clean retirement. A failed one poisons the pool: the owner drops it, and what it had out
    // ends with it (spec 05 §6), keeping no verdict and no hold; a publication stays unconfirmed. This Worker's sockets are not reclaimed.
    try { endpoint.terminate(); }
    catch { unsafeNativeRetirement = true; unsafeWorkers.add(endpoint); poison(); return false; }
    terminationWent(true); return true;
  }
  /** Pool-wide: terminate the Worker and finish every view's work. */
  function pause(outcome?: ReturnType<typeof unavailable> | { kind: 'error'; code: 'timeout' | 'connection' }, initiating?: BlobJob): void {
    if (retiring) return;
    const preserved = initiating && current(initiating) && !initiating.cancelled && initiating.outcome?.kind !== 'accepted' ? initiating.outcome : null;
    retiring = true; generation++;
    for (const view of [...views]) { view.epoch++; view.revision = null; }
    const pending = starting; starting = null;
    const worker = running; running = null;
    const old = [...jobs.values()]; jobs.clear();
    const auth = old.map(revokeAuth); // invalidate every auth capability before any abort callback
    for (const view of [...views]) view.factLane.revoke();
    if (pending) safe(() => pending.cancellation.abort());
    for (const job of old) safe(() => job.cancellation.abort());
    for (const controller of auth) if (controller) safe(() => controller.abort());
    if (worker) { safe(worker.readyReject); safe(worker.dispose); terminate(worker.endpoint); }
    for (const view of [...views]) view.factLane.paused();
    // A calendar read the Worker never answered: `failed` when the Worker failed or the pool is poisoned, else `cancelled` (spec 09 B.8).
    const readStop: CalendarReadStop = poisoned || outcome?.kind === 'error' ? 'failed' : 'cancelled';
    for (const read of [...calendarReads.values()]) endRead(read, { stop: readStop, events: [] }, true);
    for (const job of old) finish(job, poisoned ? unavailable(job.view) : job === initiating && preserved ? preserved : outcome ?? unavailable(job.view));
    for (const view of [...views]) view.negLane.paused(worker, !unsafeNativeRetirement, outcome?.kind === 'error' ? outcome : { kind: 'unavailable', reason: closed || view.closed ? 'closed' : 'cancelled' });
    retiring = false;
  }
  /** View-scoped: cancel this view's work inside the still-running shared Worker. */
  function cancelView(view: View): void {
    view.revision = null;
    safe(() => view.factLane.cancelAll());
    safe(() => view.negLane.cancelCurrent());
    for (const read of [...calendarReads.values()]) if (read.view === view) endRead(read, { stop: 'cancelled', events: [] });
    for (const job of [...jobs.values()]) {
      if (job.view !== view || job.done) continue;
      if (job.kind === 'event') finishEvent(job, unavailable(view));
      else if (job.kind === 'blob') logical(job, unavailable(view), true);
      else cancelQuery(job);
    }
    view.epoch++;
  }
  /** Terminate the Worker only when no other view has live work. */
  function pauseView(view: View): void {
    if (retiring || view.pausing) return;
    if (![...views].some((other) => other !== view && liveWork(other))) { pause(); return; }
    view.pausing = true;
    try { cancelView(view); } finally { view.pausing = false; }
  }
  /** A view whose configuration changed or lapsed pauses alone, as one transport did before. */
  function revalidate(): void {
    for (const view of [...views]) {
      if (view.revision !== null && currentConfiguration(view)?.revision !== view.revision) pauseView(view);
      safe(() => view.factLane.check()); safe(() => view.negLane.check());
    }
    if (running) configure(running);
  }
  function grace(job: BlobJob): void {
    if (job.clearGrace || job.done) return;
    try {
      const clear = job.view.ports.timers.schedule(BLOSSOM_SETTLE_GRACE_MS, () => abandonBlob(job));
      if (job.done) safe(clear); else job.clearGrace = clear;
    } catch { abandonBlob(job); }
  }
  /** An upload whose Worker settlement is late is abandoned alone, keeping its own failure; the shared Worker goes on. */
  function abandonBlob(job: BlobJob): void {
    if (jobs.get(job.request) !== job) return;
    finish(job, job.outcome && job.outcome.kind !== 'accepted' && !job.cancelled ? job.outcome : unavailable(job.view)); idle();
  }
  function idle(): void {
    if (jobs.size === 0 && calendarReads.size === 0 && starting && !running?.isReady && ![...views].some((view) => view.factLane.active() || view.negLane.active())) pause();
  }
  function logical(job: BlobJob, outcome: AttemptOutcome, cancelled = false): void {
    if (job.done) return;
    if (cancelled) job.cancelled = true;
    const first = job.outcome === null;
    if (first) job.outcome = outcome;
    const auth = revokeAuth(job); if (auth) safe(() => auth.abort());
    if (cancelled) {
      safe(() => job.cancellation.abort());
      if (job.owner && job.owner === running) safe(() => post(job.owner!, { type: 'cancel', scope: job.owner!.scope, request: job.request }));
    }
    if (!job.owner) { finish(job, cancelled ? unavailable(job.view) : outcome); idle(); }
    else if (first) grace(job);
  }
  function finishEvent(job: EventJob, outcome: AttemptOutcome): void {
    const worker = running;
    finish(job, outcome);
    if (worker && worker.generation === job.generation) safe(() => post(worker, { type: 'cancel', scope: worker.scope, request: job.request }));
    idle();
  }
  /** One shared socket: every view's driver learns it. Every live publication there rides that socket (the Worker names at most the first; the others, of any view, go
   * out on it too), so each view hears its own and does not supersede them (spec 05 §5). */
  function tellConnected(worker: RunningWorker, endpoint: string, connectionId: string): void {
    const riding = [...jobs.values()].filter((other): other is EventJob => other.kind === 'event' && other.endpoint === endpoint && live(other));
    for (const view of [...views]) {
      const eventIds = riding.filter((other) => other.view === view).map((other) => other.eventId);
      for (const fn of [...view.listeners]) safe(() => fn({ endpoint, connectionId: `${worker.scope.instance}-${connectionId}`, ...(eventIds.length > 0 ? { eventIds } : {}) }));
    }
  }
  function receive(worker: RunningWorker, value: unknown): void {
    if (worker !== running || worker.generation !== generation) return;
    const message = parseWorkerSyncMessage(value);
    if (!message || !sameWorkerScope(message.scope, worker.scope)) return;
    // Exact-incarnation lifetime evidence cannot restore current dispatch authority.
    if (worker.isReady && (message.type === 'publication-settled' || message.type === 'publication-retirement-failed')) {
      for (const view of [...views]) if (view.factLane.receive(worker, message)) break;
      revalidate();
      return;
    }
    revalidate();
    if (worker !== running) return;
    if (message.type === 'ready') { worker.isReady = true; configure(worker); worker.readyResolve(); return; }
    if (!worker.isReady) return;
    if (message.type === 'calendar-read-result') {
      const read = calendarReads.get(message.request);
      if (read && read.worker === worker) endRead(read, { stop: message.stop, events: [...message.events] }, true);
      return;
    }
    if (message.type === 'opened') { if (allowlist().relays.includes(message.endpoint)) tellConnected(worker, message.endpoint, message.connectionId); return; }
    for (const view of [...views]) if (view.factLane.receive(worker, message)) return;
    if(message.type==='neg-exchange'||message.type==='neg-authenticate'||message.type==='neg-result'||message.type==='neg-settled'||message.type==='neg-retirement-failed'){for(const view of [...views])view.negLane.receive(worker,message);return;}
    const job = jobs.get(message.request);
    if (!job) return;
    if (message.type === 'upload-settled' || message.type === 'download-settled') {
      if (job.kind !== 'blob' || job.download !== (message.type === 'download-settled') || job.owner !== worker || message.sha256 !== job.sha256 || message.declaredSize !== job.declaredSize) return;
      const result = job.outcome ?? { kind: 'error' as const, code: 'protocol' as const };
      finish(job, job.cancelled || !current(job) ? unavailable(job.view) : result);
      return;
    }
    if (job.kind === 'query') {
      if (job.owner !== worker) return;
      if (message.type === 'live-eose') {
        if (job.live && live(job) && job.callbacks?.eose) { const callbacks = job.callbacks; safe(() => callbacks.eose!()); }
        return;
      }
      if (message.type === 'query-settled') {
        if (!job.summary) queryTerminal(job, querySummary({ kind: 'error', code: 'protocol' }));
        job.retired = true; finishQuery(job); return;
      }
      if (!live(job)) return;
      if (message.type === 'query-result') { queryTerminal(job, message.result); return; }
      if (message.type === 'query-batch') {
        if (job.batch || message.sequence !== job.sequence || !job.callbacks) { cancelQuery(job); return; }
        const callbacks = job.callbacks;
        const batch = Promise.resolve().then(() => live(job) ? callbacks.batch(message.sequence, message.wires) : 'unavailable' as const)
          .catch(() => 'failed' as const);
        job.batch = batch;
        void batch.then((reply) => {
          if (!live(job) || job.owner !== running) return;
          const result = ['ack', 'unavailable', 'failed'].includes(reply) ? reply : 'failed';
          job.sequence++;
          try { post(worker, { type: 'query-batch-result', scope: worker.scope, request: job.request, sequence: message.sequence, result }); }
          catch { cancelQuery(job); }
        }).finally(() => { if (job.batch === batch) job.batch = null; finishQuery(job); });
        return;
      }
      if (message.type !== 'query-authenticate' || message.endpoint !== job.endpoint || !job.callbacks) return;
      // Spec 05 §6: an identity read never authenticates; a Worker that asks is broken, and the read ends as a protocol error.
      if (job.identity) { queryTerminal(job, querySummary({ kind: 'error', code: 'protocol' })); cancelQuery(job); return; }
      if (job.authIds.has(message.authId)) return;
      if (job.authIds.size >= 3) { cancelQuery(job); return; }
      job.authIds.add(message.authId);
      const previous = job.authCancellation, cancellation = new AbortController(), callbacks = job.callbacks;
      job.latestAuth = message.authId; job.authCancellation = cancellation;
      if (previous) safe(() => previous.abort());
      const authCurrent = (): boolean => live(job) && job.latestAuth === message.authId && job.authCancellation === cancellation && worker === running && !cancellation.signal.aborted;
      if (!authCurrent()) return;
      const authWork = Promise.resolve().then(() => authCurrent() ? callbacks.authenticate(message.challenge, cancellation.signal) : null).then((result) => {
        if (!authCurrent()) return;
        post(worker, { type: 'query-auth-result', scope: worker.scope, request: job.request, authId: message.authId,
          result: result?.kind === 'signed' ? { kind: 'signed', eventId: result.eventId, eventWire: result.eventWire } : { kind: 'unavailable' } });
      }).catch(() => {
        if (!authCurrent()) return;
        try { post(worker, { type: 'query-auth-result', scope: worker.scope, request: job.request, authId: message.authId, result: { kind: 'unavailable' } }); }
        catch { cancelQuery(job); }
      }).finally(() => { job.authPending.delete(authWork); finishQuery(job); });
      job.authPending.add(authWork);
      return;
    }
    if (message.type === 'connected') {
      // The event job attests the endpoint.
      if (job.kind === 'event' && message.endpoint === job.endpoint && live(job)) tellConnected(worker, message.endpoint, message.connectionId);
      return;
    }
    if (!live(job)) return;
    if (job.kind === 'blob') {
      if (message.type === 'download-result') {
        if (job.download && job.owner === worker && message.sha256 === job.sha256 && message.declaredSize === job.declaredSize) {
          // The checked ciphertext is parked in the sink; the job itself ends as an accepted attempt.
          if (message.outcome.kind === 'fetched') { if (job.sink) job.sink.body = message.outcome.body; logical(job, { kind: 'accepted' }); }
          else logical(job, message.outcome);
        }
        return;
      }
      if (message.type === 'upload-result') {
        if (!job.download && job.owner === worker && message.sha256 === job.sha256 && message.declaredSize === job.declaredSize) logical(job, message.outcome);
        return;
      }
      if (message.type !== 'authorize-upload') return;
      if (job.authId === message.authId) return;
      if (job.authId !== null || !job.authorizeUpload) { logical(job, { kind: 'error', code: 'protocol' }); return; }
      job.authId = message.authId;
      const authorize = job.authorizeUpload, cancellation = new AbortController(); job.authCancellation = cancellation;
      void Promise.resolve().then(() => live(job) ? authorize(cancellation.signal) : null).then((result) => {
        if (!live(job) || job.authId !== message.authId || worker !== running) return;
        post(worker, { type: 'upload-auth-result', scope: worker.scope, request: job.request, authId: message.authId,
          result: result?.kind === 'signed' ? { kind: 'signed', eventId: result.eventId, eventWire: result.eventWire, expiresAt: result.expiresAt } : { kind: 'unavailable' } });
      }).catch(() => {
        if (!live(job) || job.authId !== message.authId || worker !== running) return;
        try { post(worker, { type: 'upload-auth-result', scope: worker.scope, request: job.request, authId: message.authId, result: { kind: 'unavailable' } }); }
        catch { logical(job, { kind: 'error', code: 'connection' }); }
      });
      return;
    }
    if (message.type === 'result') { finishEvent(job, message.outcome); return; }
    if (message.type !== 'authenticate' || message.endpoint !== job.endpoint) return;
    if (job.authIds.has(message.authId)) return;
    if (job.authIds.size >= 3) { finishEvent(job, { kind: 'error', code: 'protocol' }); return; }
    job.authIds.add(message.authId);
    const previous = job.authCancellation, cancellation = new AbortController();
    job.latestAuth = message.authId; job.authCancellation = cancellation;
    if (previous) safe(() => previous.abort());
    const authCurrent = (): boolean => live(job) && job.latestAuth === message.authId && job.authCancellation === cancellation && worker === running && !cancellation.signal.aborted;
    if (!authCurrent()) return;
    const viewPorts = job.view.ports, key = eventKey(job.endpoint, job.eventId);
    const work = Promise.resolve().then(() => {
      if (!authCurrent()) return null;
      // AUTH reaches only the view that admitted this job.
      const method = viewPorts.authenticate;
      return authCurrent() ? method.call(viewPorts, { endpoint: job.endpoint, challenge: message.challenge }, cancellation.signal) : null;
    }).then((result) => {
      if (!authCurrent()) return;
      const kind = result?.kind; if (!authCurrent()) return;
      let reply: { kind: 'unavailable' } | { kind: 'signed'; eventId: string; eventWire: string } = { kind: 'unavailable' };
      if (kind === 'signed' && result) {
        const signed = result as Extract<RelayAuthResult, { kind: 'signed' }>;
        const eventId = signed.eventId; if (!authCurrent()) return;
        const eventWire = signed.eventWire; if (!authCurrent()) return;
        reply = { kind, eventId, eventWire };
      }
      post(worker, { type: 'auth-result', scope: worker.scope, request: job.request, authId: message.authId, result: reply });
    }).catch(() => {
      if (!authCurrent()) return;
      try { post(worker, { type: 'auth-result', scope: worker.scope, request: job.request, authId: message.authId, result: { kind: 'unavailable' } }); }
      catch { finishEvent(job, { kind: 'error', code: 'connection' }); }
    }).finally(() => {
      const pending = relayAuth.get(key); pending?.delete(work);
      if (pending?.size === 0) relayAuth.delete(key);
    });
    const pending = relayAuth.get(key) ?? new Set<Promise<unknown>>();
    pending.add(work); relayAuth.set(key, pending); void work.catch(() => {});
  }
  function getWorker(view: View): Promise<RunningWorker> {
    if (poisoned || retiring || closed) return Promise.reject(Error('Worker unavailable'));
    if (running) { const worker = running; return worker.ready.then(() => worker); }
    if (starting) return starting.promise;
    const expected = generation, cancellation = new AbortController();
    let resolve!: (worker: RunningWorker) => void, reject!: (cause: unknown) => void;
    const operation = { cancellation, promise: new Promise<RunningWorker>((yes, no) => { resolve = yes; reject = no; }) };
    // Publish the actual acquisition before nonce/configuration/timer callbacks can reenter.
    starting = operation;
    let scope!: WorkerScope, rawDeadline: (() => void) | null = null;
    const deadline = (): void => { const off = rawDeadline; rawDeadline = null; return off?.(); };
    const valid = (): boolean => generation === expected && !cancellation.signal.aborted && !closed && !poisoned && !retiring && anyLiveWork();
    const init = (): HostSyncMessage => ({ type: 'init', scope, ...allowlist() });
    const started = Promise.resolve().then(() => {
      if (!valid()) throw Error('Worker startup cancelled');
      const instance = ports.instance;
      if (!valid()) throw Error('Worker startup cancelled');
      scope = { protocol: 5, instance: instance.call(ports), revision: SYNC_POOL_REVISION, build: ports.build };
      if (!valid() || !parseHostSyncMessage(init())) throw Error('Invalid worker scope');
      rawDeadline = view.ports.timers.schedule(10_000, () => { if (starting === operation && generation === expected) pause({ kind: 'error', code: 'timeout' }); });
      if (!valid()) throw Error('Worker startup cancelled');
      let start: SyncWorkerPoolPorts['start'];
      try { start = ports.start; }
      catch (cause) { for (const each of [...views]) each.factLane.failure(cause); throw cause; }
      if (!valid()) throw Error('Worker startup cancelled');
      try { return start.call(ports, cancellation.signal); }
      catch (cause) {
        // A synchronous constructor throw supplies no late-handle proof.
        for (const each of [...views]) each.factLane.failure(cause); throw cause;
      }
    });
    const completed = started.then((endpoint) => {
      if (!valid()) {
        if (!terminate(endpoint)) pause();
        throw Error('Worker startup cancelled');
      }
      let readyResolve!: () => void, readyReject!: () => void;
      const ready = new Promise<void>((done, fail) => { readyResolve = done; readyReject = () => fail(Error('Worker stopped before ready')); });
      void ready.catch(() => {});
      const worker: RunningWorker = { endpoint, generation: expected, scope, ready, isReady: false, allowed: '', granted: new Map(), protected: new Set(), readyResolve, readyReject, dispose: () => {} };
      running = worker;
      const removals = new Set<() => void>([deadline]);
      worker.dispose = () => { for (const remove of [...removals]) { removals.delete(remove); void safe(remove); } };
      const attach = (off: () => void): void => { if (worker === running) removals.add(off); else void safe(off); };
      attach(endpoint.onMessage((value) => receive(worker, value)));
      if (worker !== running) throw Error('Worker stopped during listener registration');
      attach(endpoint.onFailure(() => { if (worker === running) pause({ kind: 'error', code: 'connection' }); }));
      const message = init();
      worker.allowed = JSON.stringify({ relays: message.type === 'init' ? message.relays : [], media: message.type === 'init' ? message.media : [] });
      post(worker, message);
      return worker.ready.then(async () => { await safe(deadline); return worker; });
    }).catch((error: unknown) => {
      if (error instanceof SyncWorkerRetirementError) { unsafeNativeRetirement = true; poison(); }
      else if (generation === expected) pause({ kind: 'error', code: 'connection' });
      throw error;
    }).finally(async () => { if (starting === operation) starting = null; await safe(deadline); });
    void completed.then(resolve, reject);
    return operation.promise;
  }
  function launchJob(admission: {
    request: string; endpoint: string; expected: number; view: View; epoch: number; configurationRevision: string;
    eventPayload: { eventId: string; wire: string } | null;
    /** Spec 05 §7: an authenticated Blossom delete, run as an event-shaped job answered by `result`. */
    deletePayload?: { sha256: string; authorization: string };
    sha256: string; declaredSize: number; body: ArrayBuffer | null;
    authorizeUpload: AuthorizeUpload | null; signal: AbortSignal;
    download?: { body: ArrayBuffer | null };
  }): Promise<AttemptOutcome> {
    const { request, endpoint, expected, view, epoch, configurationRevision, eventPayload, declaredSize, signal } = admission;
    return new Promise<AttemptOutcome>((resolve) => {
      const base: JobBase = { request, endpoint, generation: expected, configuration: configurationRevision, view, epoch, cancellation: new AbortController(), callerSignal: signal, done: false,
        clearOverall: () => {}, removeAbort: () => {}, resolve, authCancellation: null };
      const removal = admission.deletePayload ?? null;
      const job: Job = eventPayload === null && removal === null
        ? { ...base, kind: 'blob', sha256: admission.sha256, declaredSize, download: !!admission.download, sink: admission.download ?? null, body: admission.body, owner: null, outcome: null, cancelled: false, clearGrace: null, authorizeUpload: admission.authorizeUpload, authId: null }
        : { ...base, kind: 'event', eventId: eventPayload?.eventId ?? removal!.sha256, authIds: new Set(), latestAuth: null };
      admission.body = null; admission.authorizeUpload = null;
      jobs.set(request, job);
      const abort = (): void => { if (job.kind === 'blob') logical(job, unavailable(view), true); else finishEvent(job, unavailable(view)); };
      job.removeAbort = () => signal.removeEventListener('abort', abort);
      try {
        signal.addEventListener('abort', abort, { once: true });
        const clear = view.ports.timers.schedule(job.kind === 'blob' ? BLOSSOM_HOST_TIMEOUT_MS : 90_000, () => {
          if (jobs.get(request) !== job) return;
          if (job.kind === 'blob') {
            // The hard cap: cancel only this upload in the Worker and abandon it now; the shared Worker goes on.
            if (!job.outcome) job.outcome = { kind: 'error', code: 'timeout' };
            const auth = revokeAuth(job); if (auth) safe(() => auth.abort());
            if (job.owner && job.owner === running) safe(() => post(job.owner!, { type: 'cancel', scope: job.owner!.scope, request: job.request }));
            abandonBlob(job);
          }
          else finishEvent(job, { kind: 'error', code: 'timeout' });
        });
        if (job.done) safe(clear); else job.clearOverall = clear;
        if (signal.aborted || job.done) { abort(); return; }
        void getWorker(view).then((worker) => {
          if (!live(job)) { if (!job.done && job.kind === 'event') finishEvent(job, unavailable(view)); return; }
          if (job.kind === 'blob' && job.download) {
            job.owner = worker;
            try { post(worker, { type: 'download', scope: worker.scope, request, endpoint, sha256: job.sha256, declaredSize: job.declaredSize }); }
            catch { job.outcome = { kind: 'error', code: 'connection' }; pause(unavailable(view), job); }
          } else if (job.kind === 'blob') {
            const owned = job.body!; job.body = null; job.owner = worker;
            try { post(worker, { type: 'upload', scope: worker.scope, request, endpoint, sha256: job.sha256, declaredSize: job.declaredSize, body: owned }, [owned]); }
            catch { job.outcome = { kind: 'error', code: 'connection' }; pause(unavailable(view), job); }
          } else if (eventPayload) post(worker, { type: 'publish', scope: worker.scope, request, endpoint, eventId: eventPayload.eventId, wire: eventPayload.wire });
          else if (removal) post(worker, { type: 'blob-delete', scope: worker.scope, request, endpoint, sha256: removal.sha256, authorization: removal.authorization });
        }).catch(() => {
          if (job.done) return;
          if (job.kind === 'blob') logical(job, current(job) ? { kind: 'error', code: 'connection' } : unavailable(view));
          else finishEvent(job, live(job) ? { kind: 'error', code: 'connection' } : unavailable(view));
        });
      } catch { if (job.kind === 'blob') logical(job, { kind: 'error', code: 'connection' }); else finishEvent(job, { kind: 'error', code: 'connection' }); }
    });
  }
  /** Joins one operation's terminal promise into the view's close. */
  function track<T>(view: View, value: Promise<T>): Promise<T> {
    const settled = value.then(() => {}, () => {});
    view.work.add(settled); void settled.then(() => view.work.delete(settled));
    return value;
  }
  function attach(viewPorts: SyncWorkerViewPorts): SyncWorkerView {
    if (viewPorts.terminated) terminationWatchers.add(viewPorts.terminated);
    const view = { ports: viewPorts, closed: closed, closing: null, pausing: false, epoch: 0, revision: null, listeners: new Set(), work: new Set(), grants: [], grantsKey: NO_GRANTS, grantsView: `view-${++viewSerial}`, protect: [] } as unknown as View;
    view.factLane = createFactPublicationHost<RunningWorker>({
      closed: () => closed || poisoned || view.closed, generation: () => view.epoch, configuration: () => currentConfiguration(view),
      current(worker, expected, revision) { const config = currentConfiguration(view); return !closed && !poisoned && !retiring && view.epoch === expected && config?.revision === revision && (!worker || worker === running && worker.generation === generation && worker.isReady); },
      alive: worker => worker === running && worker.generation === generation && !retiring,
      canAdmit: (endpoint, eventId) => !admittingQuery && eventCount() <= 4 && !eventBusy(endpoint, eventId, view),
      start: () => getWorker(view), poison, request: () => `request-${++serial}`,
      post(worker, message) { if (message.type === 'publish-calendar') sendGrants(view, worker); post(worker, message); },
      idle() { if (starting && !running?.isReady && !anyLiveWork()) pause(); },
      get build() { return ports.build; }, get timers() { return view.ports.timers; },
      get authenticate() { const method = view.ports.authenticate; return (input: { endpoint: string; challenge: string }, signal: AbortSignal) => method.call(view.ports, input, signal); },
    });
    view.negLane=createNegentropyHostLane<RunningWorker>({
      closed:()=>closed||poisoned||view.closed,generation:()=>view.epoch,configuration:()=>currentConfiguration(view),
      canAdmit:()=>!admittingQuery&&!queryOutstanding&&![...views].some(other=>other!==view&&other.negLane.busy)&&![...jobs.values()].some(job=>job.kind==='query'&&!job.live),
      current(worker,expected,revision){const config=currentConfiguration(view);return !closed&&!poisoned&&!retiring&&view.epoch===expected&&config?.revision===revision&&(!worker||worker===running&&worker.generation===generation&&worker.isReady);},
      alive:worker=>worker===running&&worker.generation===generation&&!retiring,
      start:()=>getWorker(view),post,pause:()=>pause(),poison,nativeRetirementKnown:()=>!unsafeNativeRetirement,request:()=>`request-${++serial}`,
      get timers(){return view.ports.timers;},get authenticate(){const method=view.ports.authenticate;return(request:{endpoint:string;challenge:string},scope:AbortSignal)=>method.call(view.ports,request,scope);},
    });
    if (!closed) views.add(view);
    const viewClosed = (): boolean => closed || poisoned || view.closed;
  function startQuery(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal, standing: boolean, identity = false): FiniteFactReceiveTransportOperation {
      const type = identity ? 'identity-query-start' as const : standing ? 'live-start' as const : 'query-start' as const;
      let resolveSummary!: (value: FiniteFactReceiveSummary) => void, resolveSettled!: () => void;
      const result = new Promise<FiniteFactReceiveSummary>((resolve) => { resolveSummary = resolve; });
      const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
      const refused = (reason: 'cancelled' | 'closed' | 'busy' = viewClosed() ? 'closed' : 'cancelled'): FiniteFactReceiveTransportOperation => {
        resolveSummary(querySummary({ kind: 'unavailable', reason })); resolveSettled(); return { result, settled, cancel() {} };
      };
      if (viewClosed()) return refused('closed');
      // One finite query or NEG pool-wide; publications and live subscriptions on the same relay do not block it.
      if (!standing && (admittingQuery || queryOutstanding || [...views].some((each) => each.negLane.busy))) return refused('busy');
      if (standing && [...jobs.values()].filter((job) => job.kind === 'query' && job.live).length >= LIVE_SUBSCRIPTIONS_MAX) return refused('busy');
      const admitting = !standing; if (admitting) admittingQuery = true;
      try {
        const configuration = currentConfiguration(view);
        if (!configuration || signal.aborted) return refused();
        const expected = generation, request = `request-${++serial}`;
        const scope: WorkerScope = { protocol: 5, instance: '0'.repeat(32), revision: SYNC_POOL_REVISION, build: ports.build };
        // Copy before startup; later caller mutation cannot widen the query.
        const message = captureSyncQuery(query);
        if (!message || configuration.invalid?.some((issue) => issue.role === 'relay') || !configuration.relays.some((target) => target.id === message.endpoint && target.url === message.endpoint)
          || !parseHostSyncMessage({ type, scope, request, ...message })) return refused();
        if (view.revision !== null && view.revision !== configuration.revision) pauseView(view);
        const epoch = view.epoch;
        if (generation !== expected || signal.aborted || currentConfiguration(view)?.revision !== configuration.revision) return refused();
        view.revision = configuration.revision;
        const job: QueryJob = { kind: 'query', live: standing, ...(identity ? { identity } : {}), request, endpoint: message.endpoint, generation: expected, configuration: configuration.revision, view, epoch,
          cancellation: new AbortController(), callerSignal: signal, done: false, clearOverall: () => {}, removeAbort: () => {}, resolve: () => {}, authCancellation: null,
          authPending: new Set(), authIds: new Set(), latestAuth: null, callbacks, summary: null, resolveSummary, resolveSettled, sequence: 1, batch: null, starting: false, retired: false, cancelled: false, clearGrace: null, owner: null };
        if (!standing) queryOutstanding = job;
        jobs.set(request, job); track(view, settled);
        const abort = () => cancelQuery(job);
        job.removeAbort = () => signal.removeEventListener('abort', abort);
        try {
          signal.addEventListener('abort', abort, { once: true });
          // A live subscription stands until cancelled; a finite query has an overall deadline.
          if (!standing) {
            const clear = view.ports.timers.schedule(100000, () => { if (!job.done) { queryTerminal(job, querySummary({ kind: 'error', code: 'timeout' })); cancelQuery(job); } });
            if (job.done) safe(clear); else job.clearOverall = clear;
          }
          if (signal.aborted || !live(job)) cancelQuery(job);
          else { job.starting = true; void getWorker(view).then((worker) => {
            // Never dispatched: retired by this continuation.
            if (!live(job)) { job.retired = true; cancelQuery(job); return; }
            job.owner = worker;
            post(worker, { type, scope: worker.scope, request, ...message });
          }).catch(() => { if (!job.done) { queryTerminal(job, querySummary({ kind: 'error', code: 'connection' })); job.retired = true; finishQuery(job); } }).finally(() => { job.starting = false; finishQuery(job); }); }
        } catch { queryTerminal(job, querySummary({ kind: 'error', code: 'connection' })); job.retired = true; finishQuery(job); }
        return { result, settled, cancel: () => cancelQuery(job) };
      } catch { return refused(); }
      finally { if (admitting) admittingQuery = false; }
    }
    return {
      beginFactPublication(input, signal) { const publication = view.factLane.beginFactPublication(input, signal); track(view, publication.settled); return publication; },
      beginIdentityPublication(input, signal) { const publication = view.factLane.beginIdentityPublication(input, signal); track(view, publication.settled); return publication; },
      /** Spec 09 B.4: a private calendar event on the unauthenticated calendar connection (`publish-calendar`), only as this view's grants allow. */
      beginCalendarPublication(input, signal) { const publication = view.factLane.beginCalendarPublication(input, signal); track(view, publication.settled); return publication; },
      /** Spec 09 B.4: replaces this view's grants. Anything that is not a valid grant list grants nothing. A running Worker hears at once; any other gets them
       * before this view's next calendar work. */
      setCalendarGrants(grants) {
        let copy: CalendarGrant[] = [];
        try {
          const candidate = [...grants].map((grant) => ({ share: grant.share, pub: grant.pub, relays: [...grant.relays] }));
          // M6: a key this view declared as its device's or identity's is never granted.
          if (validCalendarGrants(candidate) && !candidate.some((grant) => view.protect.includes(grant.pub))) copy = candidate;
        } catch { copy = []; }
        view.grants = copy; view.grantsKey = JSON.stringify(copy);
        const worker = running;
        if (worker && worker.isReady && !viewClosed()) void safe(() => sendGrants(view, worker));
      },
      /** Spec 09 B.8: one of the reader's filters on the calendar connection (`calendar-read-start`), never authenticated. It never rejects: an abort is
       * `cancelled`, a Worker that fails or a refused read is `failed`. */
      /** Spec 09 B.4 (M6): this view's device and identity keys. Add-only; a running Worker hears at once, any other before this view's next calendar work. */
      protectCalendarKeys(keys) {
        try { for (const key of [...keys]) if (typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) && !view.protect.includes(key) && view.protect.length < 8) view.protect.push(key); }
        catch { return; }
        if (view.grants.some((grant) => view.protect.includes(grant.pub))) { view.grants = []; view.grantsKey = NO_GRANTS; }
        const worker = running;
        if (worker && worker.isReady && !viewClosed()) void safe(() => sendGrants(view, worker));
      },
      readCalendar(input, signal) {
        const ended = (stop: CalendarReadStop): Promise<CalendarReadResult> => Promise.resolve({ stop, events: [] });
        try {
          if (signal.aborted) return ended('cancelled');
          const configuration = viewClosed() ? null : currentConfiguration(view);
          if (!configuration) return ended('failed');
          const endpoint = input.endpoint, filter = captureCalendarReadFilter(input.filter);
          if (!filter || typeof endpoint !== 'string' || configuration.invalid?.some((issue) => issue.role === 'relay')
            || !configuration.relays.some((target) => target.id === endpoint && target.url === endpoint)) return ended('failed');
          const request = `request-${++serial}`, scope: WorkerScope = { protocol: 5, instance: '0'.repeat(32), revision: SYNC_POOL_REVISION, build: ports.build };
          if (!parseHostSyncMessage({ type: 'calendar-read-start', scope, request, endpoint, filter })) return ended('failed');
          if (view.revision !== null && view.revision !== configuration.revision) pauseView(view);
          const expected = generation, epoch = view.epoch;
          if (poisoned || signal.aborted || currentConfiguration(view)?.revision !== configuration.revision) return ended(signal.aborted ? 'cancelled' : 'failed');
          view.revision = configuration.revision;
          return track(view, new Promise<CalendarReadResult>((resolve) => {
            const read: CalendarRead = { request, view, epoch, generation: expected, worker: null, done: false, resolve, clearOverall: () => {}, removeAbort: () => {} };
            calendarReads.set(request, read);
            const abort = (): void => endRead(read, { stop: 'cancelled', events: [] });
            read.removeAbort = () => signal.removeEventListener('abort', abort);
            try {
              signal.addEventListener('abort', abort, { once: true });
              const clear = view.ports.timers.schedule(CALENDAR_READ_HOST_TIMEOUT_MS, () => endRead(read, { stop: 'timeout', events: [] }));
              if (read.done) void safe(clear); else read.clearOverall = clear;
              if (signal.aborted) { abort(); return; }
              void getWorker(view).then((worker) => {
                if (read.done) return;
                if (generation !== read.generation || view.epoch !== read.epoch || currentConfiguration(view)?.revision !== configuration.revision) { endRead(read, { stop: 'cancelled', events: [] }); return; }
                read.worker = worker;
                sendGrants(view, worker);
                post(worker, { type: 'calendar-read-start', scope: worker.scope, request, endpoint, filter });
              }).catch(() => endRead(read, { stop: 'failed', events: [] }));
            } catch { endRead(read, { stop: 'failed', events: [] }); }
          }));
        } catch { return ended('failed'); }
      },
      negentropy(scope, initial, callbacks, signal) { const operation = view.negLane.start(scope, initial, callbacks, signal); track(view, operation.settled); return operation; },
      /** Spec 05 §6: the identity's gift wraps compared on the unauthenticated identity connection (`identity-neg-start`); never authenticated. */
      identityNegentropy(scope, initial, callbacks, signal) { const operation = view.negLane.start(scope, initial, { exchange: callbacks.exchange }, signal, true); track(view, operation.settled); return operation; },
      receive(query: SyncQuery, callbacks: FiniteFactReceiveCallbacks, signal: AbortSignal) { return startQuery(query, callbacks, signal, false); },
      live(query, callbacks, signal) { return startQuery(query, callbacks, signal, true); },
      /** Spec 05 §6: identity-addressed wraps on the unauthenticated identity connection (`identity-query-start`); never authenticated. */
      receiveIdentity(query, callbacks, signal) {
        return startQuery(query, { batch: callbacks.batch, authenticate: async () => ({ kind: 'unavailable', reason: 'cancelled' }) }, signal, false, true);
      },
      send(input, signal) {
        let ownsAdmission = false;
        try {
          if ([...views].some((each) => each.factLane.admitting) && input.payload.kind !== 'blob') return Promise.resolve({ kind: 'error', code: 'protocol' });
          const configuration = currentConfiguration(view);
          if (!configuration || signal.aborted) return Promise.resolve(unavailable(view));
          const blob = input.payload.kind === 'blob', role = blob ? 'media' : 'relay';
          if (configuration.invalid?.some((issue) => issue.role === role)) return Promise.resolve({ kind: 'unavailable', reason: 'authorization-unavailable' });
          const targets = blob ? configuration.media ?? [] : configuration.relays;
          if (!targets.some((target) => target.id === input.endpoint.id && target.url === input.endpoint.url)) return Promise.resolve({ kind: 'error', code: 'protocol' });
          if (blob && (!input.authorizeUpload || !ports.takeUploadBody || !browserEndpointCodec.mediaAuthHost!(input.endpoint.id))) return Promise.resolve({ kind: 'unavailable', reason: 'authorization-unavailable' });
          const eventId = input.payload.kind === 'event' ? input.payload.eventId : '';
          // Two holders share the one upload slot (the publish lane and a repair): the one turned away is told so, as no server was asked.
          if (blob && (admittingBlob || [...jobs.values()].some((job) => job.kind === 'blob' && !job.download))) return Promise.resolve({ kind: 'error', code: 'upload-slot-busy' });
          if (!blob && (eventCount() >= 4 || eventBusy(input.endpoint.id, eventId))) return Promise.resolve({ kind: 'error', code: 'protocol' });
          if (blob) { admittingBlob = true; ownsAdmission = true; }
          if (view.revision !== null && view.revision !== configuration.revision) pauseView(view);
          if (poisoned) return Promise.resolve(unavailable(view));
          const request = `request-${++serial}`, expected = generation, epoch = view.epoch, endpoint = input.endpoint.id;
          const payload = input.payload;
          let body: ArrayBuffer | null = null, declaredSize = 0;
          if (payload.kind === 'blob') {
            if (!(payload.bytes instanceof Uint8Array) || !(payload.bytes.buffer instanceof ArrayBuffer) || Reflect.get(payload.bytes.buffer, 'resizable') === true
              || typeof payload.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(payload.sha256) || payload.bytes.byteLength === 0) return Promise.resolve({ kind: 'error', code: 'protocol' });
            declaredSize = payload.bytes.byteLength;
            // Validate the selected range before consuming caller ownership.
            if (declaredSize > MAX_UPLOAD_CIPHERTEXT_BYTES) return Promise.resolve({ kind: 'error', code: 'protocol' });
            body = ports.takeUploadBody!(payload.bytes);
            if (!validUploadBuffer(body) || body.byteLength !== declaredSize) return Promise.resolve({ kind: 'error', code: 'protocol' });
          } else {
            const scope: WorkerScope = { protocol: 5, instance: '0'.repeat(32), revision: SYNC_POOL_REVISION, build: ports.build };
            if (!parseHostSyncMessage({ type: 'publish', scope, request, endpoint, eventId: payload.eventId, wire: payload.wire })) return Promise.resolve({ kind: 'error', code: 'protocol' });
          }
          if (generation !== expected || view.epoch !== epoch || signal.aborted || currentConfiguration(view)?.revision !== configuration.revision) return Promise.resolve(unavailable(view));
          view.revision = configuration.revision;
          const eventPayload = payload.kind === 'event' ? { eventId: payload.eventId, wire: payload.wire } : null;
          const admission = { request, endpoint, expected, view, epoch, configurationRevision: configuration.revision, eventPayload,
            sha256: payload.kind === 'blob' ? payload.sha256 : '', declaredSize, body,
            authorizeUpload: input.authorizeUpload ?? null, signal };
          body = null; // Ownership moved; no pending startup closure retains the original send frame.
          if (!blob && (eventCount() >= 4 || eventBusy(endpoint, eventPayload!.eventId))) return Promise.resolve({ kind: 'error', code: 'protocol' });
          return track(view, launchJob(admission));
        } catch { return Promise.resolve({ kind: 'error', code: 'protocol' }); }
        finally { if (ownsAdmission) admittingBlob = false; }
      },
      fetchBlob(input, signal) {
        let owns = false;
        const gone = (): BlobFetchOutcome => ({ kind: 'unavailable', reason: closed || poisoned || view.closed ? 'closed' : 'cancelled' });
        try {
          const configuration = currentConfiguration(view);
          if (!configuration || signal.aborted) return Promise.resolve(gone());
          if (configuration.invalid?.some((issue) => issue.role === 'media')) return Promise.resolve({ kind: 'unavailable', reason: 'authorization-unavailable' });
          const target = (configuration.media ?? []).find((each) => each.id === input.endpoint.id && each.url === input.endpoint.url);
          const sha256 = input.sha256, declaredSize = input.declaredSize;
          if (!target || !browserEndpointCodec.mediaAuthHost!(target.id)) return Promise.resolve({ kind: 'error', code: 'protocol' });
          if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(declaredSize)
            || declaredSize < MIN_UPLOAD_CIPHERTEXT_BYTES || declaredSize > MAX_UPLOAD_CIPHERTEXT_BYTES) return Promise.resolve({ kind: 'error', code: 'protocol' });
          // One retrieval at a time pool-wide; uploads have their own slot.
          if (admittingDownload || [...jobs.values()].some((job) => job.kind === 'blob' && job.download)) return Promise.resolve({ kind: 'error', code: 'protocol' });
          admittingDownload = true; owns = true;
          if (view.revision !== null && view.revision !== configuration.revision) pauseView(view);
          if (poisoned) return Promise.resolve(gone());
          const request = `request-${++serial}`, expected = generation, epoch = view.epoch;
          if (generation !== expected || view.epoch !== epoch || signal.aborted || currentConfiguration(view)?.revision !== configuration.revision) return Promise.resolve(gone());
          view.revision = configuration.revision;
          const sink: { body: ArrayBuffer | null } = { body: null };
          const launched = launchJob({ request, endpoint: target.id, expected, view, epoch, configurationRevision: configuration.revision, eventPayload: null,
            sha256, declaredSize, body: null, authorizeUpload: null, signal, download: sink });
          return track(view, launched.then((outcome): BlobFetchOutcome => {
            const body = sink.body; sink.body = null;
            if (outcome.kind !== 'accepted') return outcome;
            return body && body.byteLength === declaredSize ? { kind: 'fetched', body } : { kind: 'error', code: 'protocol' };
          }));
        } catch { return Promise.resolve({ kind: 'error', code: 'protocol' }); }
        finally { if (owns) admittingDownload = false; }
      },
      /** Spec 05 §7: `DELETE /<sha256>` on a configured media server, authorized by the uploader's device key; best effort, one job like an event send. */
      deleteBlob(input, signal) {
        try {
          const configuration = currentConfiguration(view);
          if (!configuration || signal.aborted) return Promise.resolve(unavailable(view));
          if (configuration.invalid?.some((issue) => issue.role === 'media')) return Promise.resolve({ kind: 'unavailable', reason: 'authorization-unavailable' });
          if (!(configuration.media ?? []).some((target) => target.id === input.endpoint.id && target.url === input.endpoint.url) || !browserEndpointCodec.mediaAuthHost!(input.endpoint.id)) return Promise.resolve({ kind: 'error', code: 'protocol' });
          const request = `request-${++serial}`, expected = generation, epoch = view.epoch, endpoint = input.endpoint.id;
          const scope: WorkerScope = { protocol: 5, instance: '0'.repeat(32), revision: SYNC_POOL_REVISION, build: ports.build };
          if (!parseHostSyncMessage({ type: 'blob-delete', scope, request, endpoint, sha256: input.sha256, authorization: input.authorization })) return Promise.resolve({ kind: 'error', code: 'protocol' });
          if (eventCount() >= 4 || eventBusy(endpoint, input.sha256)) return Promise.resolve({ kind: 'error', code: 'protocol' });
          if (view.revision !== null && view.revision !== configuration.revision) pauseView(view);
          if (poisoned || generation !== expected || view.epoch !== epoch) return Promise.resolve(unavailable(view));
          view.revision = configuration.revision;
          return track(view, launchJob({ request, endpoint, expected, view, epoch, configurationRevision: configuration.revision, eventPayload: null,
            deletePayload: { sha256: input.sha256, authorization: input.authorization }, sha256: '', declaredSize: 0, body: null, authorizeUpload: null, signal }));
        } catch { return Promise.resolve({ kind: 'error', code: 'protocol' }); }
      },
      pause() { pauseView(view); },
      close() {
        if (view.closing) return view.closing;
        const last = ![...views].some((other) => other !== view && !other.closed);
        view.closed = true; view.listeners.clear();
        // m6: a closing view's grants leave the Worker; other views' stay.
        if (!last && view.grantsKey !== NO_GRANTS) { view.grants = []; view.grantsKey = NO_GRANTS; const worker = running; if (worker && worker.isReady) void safe(() => sendGrants(view, worker)); }
        if (last) {
          // Same physical guarantee as one transport: native Worker termination before close returns.
          pause(); views.delete(view);
          view.closing = Promise.resolve();
          return view.closing;
        }
        cancelView(view);
        view.closing = Promise.allSettled([...view.work]).then(() => {
          views.delete(view);
          if (![...views].some((other) => !other.closed)) pause();
          else if (running) configure(running);
        });
        return view.closing;
      },
      subscribeConnection(fn) { if (view.closed) return () => {}; view.listeners.add(fn); return () => { view.listeners.delete(fn); }; },
    };
  }
  return {
    attach,
    async close() {
      if (closed) return;
      closed = true; pause();
      for (const view of [...views]) { view.closed = true; view.listeners.clear(); view.closing ??= Promise.resolve(); }
      views.clear();
    },
  };
}
