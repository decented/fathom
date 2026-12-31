import type { Clock } from '../core';
import { attemptKeyOf, planOutbox, type AttemptOutcome, type AttemptToken, type DispatchCandidate, type FairCursors, type OutboxPayload, type OutboxPlan, type OutboxSessionPort, type PreparedAttempt, type QueueOrder, type ReservedAttempt } from '../core/sync/outbox';
import type { Environment, Timers } from './runtime-ports';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { BlobUploadAuthResult } from '../core/sync/blob-upload-auth-types';
import type { OutboxConfiguration } from '../core/sync/outbox';
import type { MediaHoldReason, MediaQueueHold } from '../views/sync-queue';

/** Key-free inputs for a lazily loaded foreground transport implementation. */
export interface OutboxTransportAttachment {
  clock: Clock;
  timers: Timers;
  active(): boolean;
  configuration(): OutboxConfiguration | null;
  authenticate(input: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<RelayAuthResult>;
  /** Told when the shared sync pool behind this view fails for good (uncertain Worker cleanup); the owner replaces the pool. */
  poisoned?(): void;
  /** Told how each native termination of the pool's Worker went, also once this view has closed (false: it failed). The same function for every view of one owner. */
  terminated?: (clean: boolean) => void;
  /** The lane that loads this view, when it is the standing live subscription (diagnostics and test fixtures only; grants nothing). */
  role?: 'live';
}

export interface OutboxCancellation { readonly signal: AbortSignal; abort(): void }
export type AuthorizeUpload = (signal: AbortSignal) => Promise<BlobUploadAuthResult>;
/** Admitted blob sends consume the exact payload byte range; callers must not reuse it afterward. */
export type OutboxSendInput =
  | { endpoint: PreparedAttempt['endpoint']; payload: Extract<OutboxPayload, { kind: 'event' }>; authorizeUpload?: never }
  | { endpoint: PreparedAttempt['endpoint']; payload: Extract<OutboxPayload, { kind: 'blob' }>; authorizeUpload?: AuthorizeUpload };
export interface OutboxTransport {
  /** Exact payload and optional fixed upload capability; no session completion authority. Must bound network timeouts. */
  send(input: OutboxSendInput, signal: AbortSignal): Promise<AttemptOutcome>;
  /** Close this profile's pool references; next send uses a fresh foreground connection. */
  pause(): void;
  close(): Promise<void>;
  /** A fresh socket to `endpoint`; `eventIds` name this profile's publications that ride it (in flight there when it opened), when there are any. */
  subscribeConnection(fn: (event: { endpoint: string; connectionId: string; eventIds?: readonly string[] }) => void): () => void;
}
/** What one session's drivers hand on to the next: every return to the app and every new family record makes a new driver over the same session. */
export interface OutboxCarry {
  /** The last foreground number given to the session, which ignores one it has seen (`OutboxSessionPort.reset`). */
  foreground: number;
  /** Where the round of blob uploads got to. An upload cut short leaves no receipt, so a new driver starting from the front would give the one upload slot to the
   * same photo and media server each time, and a server that stalls would keep the photos from the others. */
  blob: QueueOrder | null;
}
export interface OutboxDriverPorts {
  session: OutboxSessionPort; clock: Clock; timers: Timers; env: Environment;
  cancellation(): OutboxCancellation;
  transport: OutboxTransport;
  /** Actual token stays inside the driver; no runtime composition is implied. */
  authenticateBlobUpload?(token: AttemptToken, signal: AbortSignal): Promise<BlobUploadAuthResult>;
  active(): boolean;
  /** Kept by the owner of the session for its next driver; omitted, this driver is the session's only one. */
  carry?: OutboxCarry;
  onError?(error: unknown): void;
}
export interface OutboxDriver {
  trigger(reason: 'open' | 'change' | 'foreground' | 'online' | 'manual'): void;
  stop(): void;
  settled(): Promise<void>;
  /** Resolves once the plan under way when it is asked (and the triggers that reached it) has been made and the event sends then in flight have ended, whatever
   * is due after them; `settled` waits for those too, and for uploads. A send is bounded by the transport's timeouts, a queue is not; an upload has a slot of its own and may take
   * a quarter of an hour, so it holds nothing back here (spec 05 §5). */
  idle(): Promise<void>;
  /** The attempts this driver holds back under queue revision `revision` (not ready, ignored or unavailable): it does not send them until the queue changes. */
  deferred?(revision: string): readonly ReservedAttempt[];
  mediaHolds?(revision: string): readonly MediaQueueHold[];
}
interface Reservation extends ReservedAttempt {
  cancellation: OutboxCancellation;
  prepared?: PreparedAttempt;
}

/**
 * How long an attempt the transport had no socket for waits before it is tried again. The pool is shared and a socket frees without any write or trigger
 * reaching this driver, so without a timer the copy to that relay would wait for the next write, a return to the app or Sync now (spec 05 §6). The gift-wrap
 * half retries the same way, at the same first step (wrap-publisher.ts).
 */
const POOL_RETRY_MS = 30_000;

/** A bounded network lane independent of identity-signing rounds. Generation checks survive adapters ignoring abort. */
export function createOutboxDriver(ports: OutboxDriverPorts): OutboxDriver {
  let generation = 0, stopped = false, queued = false, foreground = false, manual = false;
  const carry: OutboxCarry = ports.carry ?? { foreground: 0, blob: null };
  let pumping: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let storageWaitUntil = 0;
  let configRevision: string | null = null;
  let suppressedRevision: string | null = null;
  const suppressed = new Map<string, ReservedAttempt>();
  const mediaHolds = new Map<string, MediaQueueHold>();
  /** The one upload slot is another operation's (a repair): no upload is tried until the queue changes, a trigger releases the holds, or the pool timer fires. */
  let uploadHeld = false;
  /** Relays (for events) and media servers (for uploads) another attempt had: nothing of that kind is tried there on the same terms, as each try reads the whole queue. */
  const taken = new Set<string>();
  const laneOf = (type: 'event' | 'blob', endpoint: string): string => `${type}\0${endpoint}`;
  function clearSuppression(): void { suppressed.clear(); mediaHolds.clear(); uploadHeld = false; taken.clear(); }
  function suppress(candidate: DispatchCandidate, revision: string, reason?: MediaHoldReason): void {
    if (suppressedRevision !== revision) { suppressedRevision = revision; clearSuppression(); }
    const key = attemptKeyOf(candidate);
    suppressed.set(key, candidate);
    mediaHolds.delete(key);
    if (candidate.key.type !== 'blob' || reason === undefined) return;
    if (mediaHolds.size >= 64) mediaHolds.delete(mediaHolds.keys().next().value!);
    mediaHolds.set(key, { ref: candidate.key.ref, endpoint: candidate.endpoint, reason });
  }
  // The suppressed attempts whose refusal was for want of a socket (`unavailable: cancelled` while the attempt was still wanted) or of the upload slot, or because a
  // repair had that relay or server: the only ones retried on a timer.
  // Every other reason (signer unreachable, authorization unavailable, closed, offline, ignored) stays held until the queue revision changes, a fresh socket
  // to that relay opens, or a foreground, online or manual trigger, so a relay that refused for a real reason is not hammered.
  const poolHeld = new Set<string>();
  let cancelPoolTimer: (() => void) | null = null;
  let cursors: FairCursors = { event: null, blob: carry.blob };
  const reservations = new Map<string, Reservation>();
  const jobs = new Set<Promise<void>>();
  /** Those of `jobs` that send an event: what `idle` waits for. */
  const eventJobs = new Set<Promise<void>>();
  const connections = new Map<string, string>();
  const resets = new Map<string, { endpoint: string; connectionId: string; keep?: AttemptToken }>();
  const active = (): boolean => !stopped && ports.active() && ports.env.visible() && ports.env.online();
  const live = (expected: number): boolean => expected === generation && active();
  const report = (error: unknown): void => { try { ports.onError?.(error); } catch { /* Reporting never changes transport authority. */ } };
  const cleanup = (action: () => void): void => { try { action(); } catch (error) { report(error); } };
  const clearTimer = (): void => { const cancel = cancelTimer; cancelTimer = null; if (cancel) cleanup(cancel); };
  const clearPoolTimer = (): void => { const stop = cancelPoolTimer; cancelPoolTimer = null; if (stop) cleanup(stop); };
  const cancel = (reservation: Reservation): void => {
    cleanup(() => reservation.cancellation.abort());
    if (reservation.prepared) cleanup(() => ports.session.release(reservation.prepared!.token));
  };
  function pause(): void {
    generation++;
    mediaHolds.clear();
    cleanup(() => ports.session.invalidate());
    clearTimer(); clearPoolTimer();
    for (const reservation of [...reservations.values()]) cancel(reservation);
    resets.clear();
    cleanup(() => ports.transport.pause());
  }
  function arm(at: number): void {
    clearTimer();
    const expected = generation;
    // Clock.nowSeconds is observed at whole-second boundaries. Legacy fractional
    // deadlines wait for the next observable second rather than polling sub-ms.
    cancelTimer = ports.timers.schedule(Math.max(0, (Math.ceil(at) - ports.clock.nowSeconds()) * 1000), () => {
      cancelTimer = null;
      if (live(expected)) trigger('change');
    });
  }
  /** One timer while any suppressed attempt was refused for want of a socket; it ends when none is (sent, released by a queue change or trigger) and on every pause. */
  function armPoolRetry(): void {
    for (const key of poolHeld) if (!suppressed.has(key)) poolHeld.delete(key);
    if (poolHeld.size === 0 || cancelPoolTimer !== null || !active()) return;
    const expected = generation;
    cancelPoolTimer = ports.timers.schedule(POOL_RETRY_MS, () => {
      cancelPoolTimer = null;
      if (!live(expected)) return;
      for (const key of poolHeld) suppressed.delete(key);
      poolHeld.clear(); uploadHeld = false; taken.clear();
      trigger('change');
    });
  }
  function launch(candidate: DispatchCandidate, revision: string, snapshotRevision: string, expected: number): void {
    const key = attemptKeyOf(candidate);
    const reservation: Reservation = { key: candidate.key, endpoint: candidate.endpoint, cancellation: ports.cancellation() };
    reservations.set(key, reservation);
    const valid = (): boolean => live(expected) && !reservation.cancellation.signal.aborted;
    const job = (async () => {
      try {
        const prepared = await ports.session.prepare(candidate, revision);
        if (prepared.kind !== 'ready') {
          if (valid()) {
            // Another attempt (a repair's) has that relay or server. Its end need not change the queue, so this one is tried again on the timer.
            const inFlight = prepared.kind === 'blocked' && prepared.reason === 'attempt-in-flight';
            const reason = prepared.kind === 'blocked' && (prepared.reason === 'invalid-blob' || prepared.reason === 'invalid-blob-size')
              ? prepared.reason : 'preparation';
            suppress(candidate, snapshotRevision, inFlight ? undefined : reason);
            if (inFlight) { taken.add(laneOf(candidate.key.type, candidate.endpoint)); poolHeld.add(key); armPoolRetry(); } else poolHeld.delete(key);
          }
          return;
        }
        reservation.prepared = prepared.attempt;
        if (!valid()) return;
        let outcome: AttemptOutcome, sending = true;
        const authenticate = ports.authenticateBlobUpload;
        const token = prepared.attempt.token;
        const authLive = (): boolean => sending && valid() && reservations.get(key) === reservation && reservation.prepared?.token === token;
        const authorizeUpload: AuthorizeUpload | undefined = prepared.attempt.payload.kind === 'blob' && authenticate ? async (signal) => {
          try {
            if (signal.aborted || !authLive()) return { kind: 'unavailable', reason: 'cancelled' };
            const result = await authenticate(token, signal);
            if (signal.aborted || !authLive()) return { kind: 'unavailable', reason: 'cancelled' };
            return result;
          } catch {
            let reason: 'auth-unavailable' | 'cancelled' = 'auth-unavailable';
            try { if (signal.aborted || !authLive()) reason = 'cancelled'; } catch { /* malformed private ports still produce a bounded refusal */ }
            return { kind: 'unavailable', reason };
          }
        } : undefined;
        const payload = prepared.attempt.payload;
        const input: OutboxSendInput = payload.kind === 'event' ? { endpoint: prepared.attempt.endpoint, payload }
          : { endpoint: prepared.attempt.endpoint, payload, ...(authorizeUpload ? { authorizeUpload } : {}) };
        try { outcome = await ports.transport.send(input, reservation.cancellation.signal); }
        catch { outcome = valid() ? { kind: 'error', code: 'connection' } : { kind: 'unavailable', reason: ports.env.online() ? 'cancelled' : 'offline' }; }
        finally { sending = false; }
        if (!valid()) return;
        const completed = await ports.session.complete(prepared.attempt.token, outcome);
        if (!valid()) return;
        if (completed.kind === 'storage-error') { storageWaitUntil = ports.clock.nowSeconds() + 5; report(new Error('Outbox receipt could not be stored')); }
        else if (completed.kind === 'ignored' || completed.kind === 'closed' || outcome.kind === 'unavailable') {
          suppress(candidate, snapshotRevision, outcome.kind === 'unavailable' && outcome.reason === 'authorization-unavailable' ? 'authorization' : undefined);
          const slotBusy = outcome.kind === 'error' && outcome.code === 'upload-slot-busy';
          if (slotBusy) uploadHeld = true;
          // The session answers an unavailable attempt `ignored` (no receipt), so that is not a reason to hold it for good.
          if (completed.kind !== 'closed' && (slotBusy || outcome.kind === 'unavailable' && outcome.reason === 'cancelled')) { poolHeld.add(key); armPoolRetry(); } else poolHeld.delete(key);
        }
      } catch (error) {
        if (valid()) { storageWaitUntil = ports.clock.nowSeconds() + 5; report(error); }
      } finally {
        if (reservation.prepared) cleanup(() => ports.session.release(reservation.prepared!.token));
        reservations.delete(key);
      }
    })();
    jobs.add(job); if (candidate.key.type === 'event') eventJobs.add(job);
    void job.finally(() => {
      jobs.delete(job); eventJobs.delete(job);
      // Late cleanup only releases a quarantined slot and wakes the current generation.
      if (active()) trigger('change');
    });
  }
  async function pump(expected: number): Promise<void> {
    clearTimer();
    if (!live(expected)) return;
    const now = ports.clock.nowSeconds();
    if (storageWaitUntil > now) { arm(storageWaitUntil); return; }
    if (foreground) {
      foreground = false;
      await ports.session.reset({ kind: 'foreground', generation: ++carry.foreground });
      if (!live(expected)) return;
    }
    if (manual) {
      manual = false;
      await ports.session.reset({ kind: 'manual' });
      if (!live(expected)) return;
    }
    const connected = [...resets.values()]; resets.clear();
    for (const reset of connected) { await ports.session.reset({ kind: 'connected', ...reset }); if (!live(expected)) return; }
    const snapshot = await ports.session.read();
    if (!live(expected)) return;
    if (configRevision !== null && configRevision !== snapshot.configuration.revision) {
      configRevision = snapshot.configuration.revision; pause(); trigger('change'); return;
    }
    configRevision = snapshot.configuration.revision;
    if (suppressedRevision !== snapshot.revision) { suppressedRevision = snapshot.revision; clearSuppression(); }
    const occupied = [...reservations.values()];
    const elsewhere = taken.size === 0 ? [] : snapshot.rows.flatMap(({ row }) => (row.type === 'event' ? snapshot.configuration.relays : snapshot.configuration.media)
      .filter((target) => taken.has(laneOf(row.type, target.id))).map((target) => ({ key: { type: row.type, ref: row.ref }, endpoint: target.id })));
    const plan: OutboxPlan = planOutbox({ nowSec: ports.clock.nowSeconds(), snapshot, active: true, reserved: occupied, deferred: [...suppressed.values(), ...elsewhere],
      cursors, limits: { eventSlots: Math.max(0, 4 - occupied.filter((r) => r.key.type === 'event').length), blobSlots: uploadHeld ? 0 : Math.max(0, 1 - occupied.filter((r) => r.key.type === 'blob').length), maxDispatch: 5 } });
    const eligible = new Set(plan.rows.filter((row) => row.blocked === undefined).map((row) => JSON.stringify([row.key.type, row.key.ref])));
    for (const reservation of occupied) if (!eligible.has(JSON.stringify([reservation.key.type, reservation.key.ref]))) cancel(reservation);
    cursors = plan.cursors; carry.blob = cursors.blob;
    for (const candidate of plan.dispatch) if (!suppressed.has(attemptKeyOf(candidate))) launch(candidate, snapshot.configuration.revision, snapshot.revision, expected);
    if (plan.nextAt !== null) arm(plan.nextAt);
    armPoolRetry();
  }
  function trigger(reason: 'open' | 'change' | 'foreground' | 'online' | 'manual'): void {
    if (stopped) return;
    if (!active()) { pause(); return; }
    if (reason === 'open' || reason === 'foreground') foreground = true;
    if (reason === 'manual') manual = true;
    if (reason === 'manual' || reason === 'online' || reason === 'foreground') { clearSuppression(); suppressedRevision = null; }
    if (pumping) { queued = true; return; }
    const expected = generation;
    pumping = Promise.resolve().then(() => pump(expected)).catch((error) => {
      if (live(expected)) { storageWaitUntil = ports.clock.nowSeconds() + 5; report(error); arm(storageWaitUntil); }
    }).finally(() => {
      pumping = null;
      if (queued) { queued = false; trigger('change'); }
    });
  }
  const offEnv = ports.env.subscribe((event) => {
    if (event === 'hidden' || event === 'offline') pause();
    else if (event === 'visible') trigger('foreground');
    else if (event === 'online') trigger('online');
    else if (event === 'focus') trigger('change');
  });
  const offSession = ports.session.subscribe(() => trigger('change'));
  const offConnection = ports.transport.subscribeConnection((event) => {
    if (!active() || connections.get(event.endpoint) === event.connectionId) return;
    connections.set(event.endpoint, event.connectionId);
    // A fresh socket supersedes this endpoint's old work even if resetting its
    // receipts makes no durable change. Old ignored results cannot re-suppress it.
    for (const [key, attempt] of suppressed) if (attempt.endpoint === event.endpoint) suppressed.delete(key);
    taken.delete(laneOf('event', event.endpoint)); taken.delete(laneOf('blob', event.endpoint));
    // Spec 05 §5: a publication that rides the socket is not old work. Cancelling it would discard its answer after its frame went out: a relay that
    // closes on an oversized event would be sent it again on every fresh socket, and the close would never be confirmed. The session holds one event
    // attempt per relay, so at most one is kept; any other is cancelled.
    const rides = (reservation: Reservation): boolean => Array.isArray(event.eventIds) && reservation.key.type === 'event' && event.eventIds.includes(reservation.key.ref);
    let keep: AttemptToken | undefined;
    for (const reservation of [...reservations.values()]) if (reservation.endpoint === event.endpoint) {
      if (keep === undefined && rides(reservation) && reservation.prepared) keep = reservation.prepared.token; else cancel(reservation);
    }
    resets.set(event.endpoint, { endpoint: event.endpoint, connectionId: event.connectionId, ...(keep ? { keep } : {}) }); trigger('change');
  });
  return {
    trigger,
    stop() {
      if (stopped) return;
      stopped = true; queued = false;
      cleanup(offEnv); cleanup(offSession); cleanup(offConnection); pause();
      // An adapter may throw before returning its Promise; track that cleanup too.
      const closing = Promise.resolve().then(() => ports.transport.close()).catch(report);
      jobs.add(closing); void closing.finally(() => jobs.delete(closing));
    },
    async settled() { while (pumping || jobs.size > 0) { if (pumping) await pumping; if (jobs.size > 0) await Promise.allSettled([...jobs]); } },
    async idle() {
      // The second is the round a trigger queued behind the first: with it, what was written or reset before this was asked has been seen.
      if (pumping) await pumping;
      if (pumping) await pumping;
      await Promise.allSettled([...eventJobs]);
    },
    deferred: revision => suppressedRevision === revision ? [...suppressed.values()].map(({ key, endpoint }) => ({ key, endpoint })) : [],
    mediaHolds: revision => active() && suppressedRevision === revision
      ? [...mediaHolds].filter(([key]) => suppressed.has(key)).map(([, value]) => ({ ...value })) : [],
  };
}
