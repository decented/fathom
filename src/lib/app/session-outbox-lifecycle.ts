import type { KeysWaiting } from './keys-waiting';
import type { Clock, Fathom } from '../core';
import type { Held } from '../core/ports';
import type { BlobUploadAuthResult } from '../core/sync/blob-upload-auth-types';
import type { AttemptToken } from '../core/sync/outbox';
import type { RelayAuthResult } from '../core/sync/device-auth';
import type { AttemptOutcome, OutboxConfiguration, OutboxSessionPort } from '../core/sync/outbox';
import type { OutboxCarry, OutboxDriver, OutboxTransport, OutboxTransportAttachment } from './outbox-driver';
import { loadOutboxDriver } from './outbox-driver-loader';
import type { Environment, Timers } from './runtime-ports';
import type { WrapPublisher, WrapTransport } from './wrap-publisher';
import type { CalendarPublisher } from './calendar-publisher';
import type { CalendarTransport } from './calendar-transport';
import type { RemovalPublisher, RemovalTransport } from './removal-publisher';
import type { MediaQueueHold } from '../views/sync-queue';

export interface SessionOutboxLifecyclePorts {
  /** One actual Core. A replacement Core needs a separate owner after retirement. */
  core: Fathom;
  current(): Fathom | null;
  clock: Clock;
  timers: Timers;
  env: Environment;
  load(attachment: OutboxTransportAttachment): Promise<OutboxTransport>;
  /** Private Runtime binding. Inert standalone facilities have no origin claim. */
  acquireNetwork?(): Promise<Held>;
  onError?(error: unknown): void;
  /** Spec 05 §5: the gift-wrap half could not stage the family record (its envelope is over the publish limit), or can again (null). */
  wrapBlocked?(reason: 'record-too-large' | null): void;
  keysWaiting?(why: KeysWaiting | null): void;
  /** Whether the family's facts have been read since this device opened or was cut off (wrap-publisher.ts). */
  factsRead?(): boolean;
  readingStill?(device: string): boolean;
  ownKeysWait?(waits: boolean): void;
  keysLeftOut?(some: boolean): void;
  wrapsUnsent?(some: boolean): void;
  /** Spec 05 §5–6: every configured relay asks for AUTH before it takes an identity-addressed wrap (true), or one took one again (false). */
  identityRefused?(refused: boolean): void;
  /** spec 05 §1 (2 -> 1, M4 task 11b): the accepted record has just switched back to mode 1 here and its farewell to the relays it left is still owed. The lane
   * then runs for that alone: only rows marked for those relays go. */
  farewell?(): boolean;
  /** The farewell is complete (every marked row answered by each old relay): the lane stops. */
  farewellDone?(done: boolean): void;
}
export interface SessionOutboxLifecycle {
  /** Explicit local attachment only. Construction, observation and ordinary open do not call this. */
  start(): void;
  /** The composition owner calls this when current Core or writer ownership changes. */
  changed(): void;
  mediaHolds(revision: string): readonly MediaQueueHold[];
  /** Weekly repair's part here (`WrapPublisher.repairLocks`); false too while the gift-wrap half is not running. */
  repairLocks(answered: Set<string>): Promise<boolean>;
  /** Actual admitted reads, factory, sends, authentication and retirement; excludes future retry timers. */
  settled(): Promise<void>;
  /** Permanent, shared physical completion, including a late transport from a revoked factory. */
  close(): Promise<void>;
}
interface Generation {
  live: boolean;
  abort: AbortController;
  opening: Promise<void>;
  retiring: Promise<void> | null;
  transport: OutboxTransport | null;
  transportClose: Promise<void> | null;
  driver: OutboxDriver | null;
  /** Spec 05 §5–6 gift wraps: staged record and epoch envelopes, published through the role-aware capability (M4 task 5). */
  wraps: WrapPublisher | null;
  /** Spec 05 §7: the NIP-09 deletions and Blossom deletes this device owes for what it erased. */
  removals: RemovalPublisher | null;
  /** Spec 09 B.4: private shared calendars, drained on the pool's unauthenticated calendar socket. */
  calendars: CalendarPublisher | null;
  auth: Set<Promise<unknown>>;
  configuration: OutboxConfiguration | null;
  record: string | null;
  network: Held | null;
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const owners = new WeakMap<Fathom, object>();
/** One queue session per Core, over many drivers and owners. */
const carries = new WeakMap<Fathom, OutboxCarry>();
function carryOf(core: Fathom): OutboxCarry {
  let carry = carries.get(core);
  if (!carry) { carry = { foreground: 0, blob: null }; carries.set(core, carry); }
  return carry;
}

/** The Cores whose next driver opens with nobody having come back to the app since the last one opened. Any other starts every wait again (spec 05 §5). */
const seen = new WeakSet<Fathom>();
/** The app went off the screen: its return counts for this Core, also when nothing was sending meanwhile. */
export function appHidden(core: Fathom): void { seen.delete(core); }

/**
 * The publish lane's transport pause (spec 05 §6). The outbox driver pauses on hide, offline or a configuration change; while a gift wrap is in flight (an owned
 * publication) the pool pause waits until the wrap half has settled. A send the driver starts meanwhile (a configuration change pauses and at once triggers a
 * new round) is a resume: the late pause is then dropped, so it never cancels facts dispatched after it.
 */
export function deferredTransportPause(ports: { wraps(): WrapPublisher | null; pause(): void; closing(): boolean; report(error: unknown): void }): { pause(): void; resumed(): void } {
  let resumes = 0;
  return {
    resumed() { resumes++; },
    pause() {
      const wraps = ports.wraps();
      if (!wraps?.inFlight()) { void wraps?.pause(); ports.pause(); return; }
      const requested = resumes;
      void wraps.pause().then(() => { if (!ports.closing() && resumes === requested) ports.pause(); }).catch(ports.report);
    },
  };
}

/** Inert owner used by explicit Runtime/settings attachment. It owns
 * real fact/blob sends across environment changes; it grants no signed-mode/media policy. */
/** The publish lane's transport scope: the configured relays plus the relays a storage change left, still in repair (spec 05 §1). */
export function withPreviousRelays(configuration: OutboxConfiguration | null): OutboxConfiguration | null {
  if (!configuration?.previous?.length) return configuration;
  // A farewell (2 -> 1) is a mode-1 configuration whose only relays are the old ones: the pool sees them as the mode-2 relays they were.
  return { ...configuration, ...(configuration.farewell ? { mode: 2 as const } : {}),
    relays: [...configuration.relays, ...configuration.previous.filter(target => !configuration.relays.some(value => value.id === target.id))] };
}

export function createSessionOutboxLifecycle(ports: SessionOutboxLifecyclePorts): SessionOutboxLifecycle {
  const core = ports.core, current = ports.current, clock = ports.clock, timers = ports.timers, env = ports.env, load = ports.load, onError = ports.onError;
  const ownership = {};
  let claimed = false;
  let enabled = false, closed = false, restart = false, occupied: Generation | null = null;
  /** What the next driver is opened for, unless the app was away (`seen`), which starts every wait again (spec 05 §5). After Sync now, a start or a lost connection the
   * ordinary back-off starts again, but not a wait the relay asked for; when only the family record moved, neither does. */
  let opening: 'manual' | 'change' = 'change';
  let held = false, failure: unknown, closing: Promise<void> | null = null;
  let offCore = () => {}, offEnv = () => {};
  const report = (error: unknown): void => { try { onError?.call(undefined, error); } catch { /* Reporting grants no authority. */ } };
  const hold = (error: unknown): void => { if (!held) { held = true; failure = error; } report(error); };
  const record = (): string | null => core.snapshot()?.ledger.record.eventId ?? null;
  const eligible = (): boolean => {
    if (!enabled || closed || held) return false;
    try {
      const selected = current.call(undefined), writable = core.writable;
      const mode = core.snapshot()?.ledger.record.storage.mode;
      const visible = env.visible(), online = env.online();
      const farewell = mode === 1 && ports.farewell?.() === true;
      return enabled && !closed && !held && selected === core && current.call(undefined) === core && writable && (mode === 2 || farewell) && visible && online;
    } catch (error) { report(error); return false; }
  };
  const onScreen = (): boolean => { try { return env.visible(); } catch (error) { report(error); return true; } };
  const live = (g: Generation): boolean => {
    if (!g.live || occupied !== g || !eligible()) return false;
    const actualRecord = record();
    return g.live && occupied === g && (g.record === null || g.record === actualRecord);
  };
  const safe = (fn: () => void): void => { try { fn(); } catch (error) { hold(error); } };
  function closeTransport(g: Generation): Promise<void> {
    if (g.transportClose) return g.transportClose;
    if (!g.transport) return Promise.resolve();
    const done = deferred<void>(); g.transportClose = done.promise;
    // Publish before the adapter can reenter close, start or environment handlers. A gift wrap in flight is an owned publication: it settles
    // before the pool terminates its Worker, so a publication is not cancelled mid-send for a close (a termination would retire it unconfirmed, spec 05 §6, so the wait is the better order).
    void Promise.resolve().then(() => { g.wraps?.stop(); g.removals?.stop(); g.calendars?.stop(); return Promise.all([g.wraps?.settled(), g.removals?.settled(), g.calendars?.settled()]); }).then(() => g.transport!.close()).then(done.resolve, error => { hold(error); done.reject(error); });
    return done.promise;
  }
  function revoke(g: Generation): void {
    if (g.retiring) return;
    g.live = false;
    const done = deferred<void>(); g.retiring = done.promise;
    safe(() => g.abort.abort());
    safe(() => g.wraps?.stop());
    safe(() => g.removals?.stop());
    safe(() => g.calendars?.stop());
    safe(() => g.driver?.stop());
    void (async () => {
      try {
        await g.opening;
        safe(() => g.driver?.stop());
        safe(() => g.wraps?.stop());
        safe(() => g.removals?.stop());
        safe(() => g.calendars?.stop());
        await g.driver?.settled();
        await g.wraps?.settled();
        await g.removals?.settled();
        await g.calendars?.settled();
        try { await closeTransport(g); } catch { /* The exact failure is sticky. Continue draining auth. */ }
        while (g.auth.size) await Promise.allSettled([...g.auth]);
        // Never release an origin lease after uncertain transport/Core cleanup.
        // Native Held.release joins the browser's actual lock retirement.
        if (!held && g.network) { const network = g.network; await network.release(); g.network = null; }
      } catch (error) { hold(error); }
      finally {
        g.configuration = null; g.record = null;
        if (occupied === g) occupied = null;
        done.resolve();
        if (restart && eligible()) { restart = false; request('change'); }
      }
    })();
  }
  function observeAuth<T>(g: Generation, signal: AbortSignal, unavailable: () => T, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    // Reserve the actual body before any provider lookup or callback execution.
    const work = Promise.resolve().then(async () => {
      if (signal.aborted || !live(g)) return unavailable();
      const cancellation = AbortSignal.any([signal, g.abort.signal]);
      const result = await run(cancellation);
      return cancellation.aborted || !live(g) ? unavailable() : result;
    });
    g.auth.add(work);
    void work.then(() => g.auth.delete(work), () => g.auth.delete(work));
    return work;
  }
  function observeUpload(g: Generation, token: AttemptToken, signal: AbortSignal): Promise<BlobUploadAuthResult> {
    const result = deferred<BlobUploadAuthResult>();
    const unavailable = (): BlobUploadAuthResult => ({ kind: 'unavailable', reason: 'cancelled' });
    // Register the surrounding actual body before any provider lookup. The
    // public result may cancel promptly while this body still owns retirement.
    const work = Promise.resolve().then(async () => {
      try {
        if (signal.aborted || !live(g)) { result.resolve(unavailable()); return; }
        const cancellation = AbortSignal.any([signal, g.abort.signal]);
        const method = core.beginBlobUploadAuthentication;
        if (cancellation.aborted || !live(g)) { result.resolve(unavailable()); return; }
        const operation = method.call(core, token, cancellation);
        try {
          const value = await operation.result;
          result.resolve(cancellation.aborted || !live(g) ? unavailable() : value);
        } catch (error) {
          report(error); result.resolve({ kind: 'unavailable', reason: 'auth-unavailable' });
        }
        // Never release this generation on the logical result alone. This is
        // the actual Core operation, including queued writers and raw reads.
        await operation.settled;
      } catch (error) {
        // A failed/uncertain physical cleanup cannot establish a reusable owner.
        hold(error); result.resolve(unavailable());
      }
    });
    g.auth.add(work);
    void work.then(() => g.auth.delete(work), error => { hold(error); g.auth.delete(work); result.resolve(unavailable()); });
    return result.promise;
  }
  function begin(): void {
    restart = false;
    const g: Generation = { live: true, abort: new AbortController(), opening: Promise.resolve(), retiring: null, transport: null,
      transportClose: null, driver: null, wraps: null, removals: null, calendars: null, auth: new Set(), configuration: null, record: null, network: null };
    occupied = g;
    g.opening = Promise.resolve().then(async () => {
      let constructingDriver = false, acquiringNetwork = false;
      try {
        if (!live(g)) { revoke(g); return; }
        const outbox = core.outbox();
        if (!live(g)) { revoke(g); return; }
        const read = async () => {
          if (!live(g)) throw Object.assign(new Error('outbox attachment retired'), { name: 'AbortError' });
          const method = outbox.read;
          if (!live(g)) throw Object.assign(new Error('outbox attachment retired'), { name: 'AbortError' });
          const before = record(), value = await method.call(outbox);
          if (live(g) && before !== null && record() === before) { g.configuration = value.configuration; g.record = before; }
          return value;
        };
        await read();
        // The record moved during the read: the notifications of that change came while there was no driver to nudge, so the lane opens again for the new record.
        if (live(g) && g.record !== record()) restart = true;
        if (!live(g) || (g.configuration?.mode !== 2 && !g.configuration?.farewell) || g.record !== record()) { revoke(g); return; }
        const attachment: OutboxTransportAttachment = Object.freeze({ clock, timers, active: () => live(g),
          // spec 05 §1: the relays a storage change left are part of this lane's transport scope (the record version that changed storage goes to them too);
          // the queue decides what goes where, and the live view never sees them.
          configuration: () => live(g) && g.record === record() ? withPreviousRelays(g.configuration) : null,
          authenticate: (input: { endpoint: string; challenge: string }, signal: AbortSignal) => observeAuth<RelayAuthResult>(g, signal,
            () => ({ kind: 'unavailable', reason: 'cancelled' }), actual => {
              const method = core.authenticateRelay;
              return live(g) && !actual.aborted ? method.call(core, input, actual) : Promise.resolve({ kind: 'unavailable', reason: 'cancelled' });
            }),
        });
        if (!live(g)) { revoke(g); return; }
        acquiringNetwork = true;
        const acquire = ports.acquireNetwork;
        if (!live(g)) { revoke(g); return; }
        if (acquire) {
          g.network = await acquire.call(undefined);
          acquiringNetwork = false;
          if (!live(g)) { revoke(g); return; }
        }
        acquiringNetwork = false;
        if (!live(g)) { revoke(g); return; }
        // The same opening owns the raw import and a reentrant factory getter.
        // Unknown loading/constructor failures cannot release physical capacity.
        constructingDriver = true;
        const module = await loadOutboxDriver();
        if (!live(g)) { revoke(g); return; }
        const createOutboxDriver = module.createOutboxDriver;
        if (!live(g)) { revoke(g); return; }
        constructingDriver = false;
        // Adopt before inspecting generation: a late value always has an owner.
        g.transport = await load.call(undefined, attachment);
        if (!live(g)) { revoke(g); return; }
        const pausing = deferredTransportPause({ wraps: () => g.wraps, pause: () => g.transport!.pause(), closing: () => g.transportClose !== null, report });
        const transport: OutboxTransport = {
          async send(input, signal) {
            pausing.resumed();
            if (signal.aborted || !live(g)) return { kind: 'unavailable', reason: 'cancelled' };
            const method = g.transport!.send;
            if (signal.aborted || !live(g)) return { kind: 'unavailable', reason: 'cancelled' };
            return method.call(g.transport, input, signal);
          },
          // The driver pauses on hide/offline or a configuration change: a gift wrap in flight settles first, then the pool pauses (unless a send resumed it meanwhile).
          pause: () => pausing.pause(),
          close: () => closeTransport(g), subscribeConnection: fn => g.transport!.subscribeConnection(fn),
        };
        const session: OutboxSessionPort = { read,
          async prepare(candidate, revision) {
            if (!live(g)) return { kind: 'closed' }; const method = outbox.prepare;
            return live(g) ? method.call(outbox, candidate, revision) : { kind: 'closed' };
          },
          async complete(token, outcome) {
            if (!live(g)) return { kind: 'closed' }; const method = outbox.complete;
            return live(g) ? method.call(outbox, token, outcome) : { kind: 'closed' };
          },
          async reset(input) { if (!live(g)) return; const method = outbox.reset; if (live(g)) await method.call(outbox, input); },
          release: token => outbox.release(token), invalidate: () => outbox.invalidate(), subscribe: fn => outbox.subscribe(fn) };
        constructingDriver = true;
        g.driver = createOutboxDriver({ session, clock, timers, env, transport, active: () => live(g), cancellation: () => new AbortController(),
          authenticateBlobUpload: (token, signal) => observeUpload(g, token, signal), onError: report, carry: carryOf(core) });
        constructingDriver = false;
        if (!live(g)) { revoke(g); return; }
        const reason = seen.has(core) ? opening : 'open'; opening = 'change'; seen.add(core);
        g.driver.trigger(reason);
        // The gift-wrap half of the lane needs the pool's owned publication channel; it loads on first use, so it stays out of the initial chunk.
        const wrapTransport = g.transport as OutboxTransport & Partial<WrapTransport>;
        if (typeof wrapTransport.beginFactPublication === 'function') {
          const { createWrapPublisher } = await import('./wrap-publisher');
          if (!live(g)) { revoke(g); return; }
          g.wraps = createWrapPublisher({ core, live: () => live(g), transport: wrapTransport as WrapTransport, clock, timers, onError: report,
            idle: () => g.driver?.idle() ?? Promise.resolve(), deferred: revision => g.driver?.deferred?.(revision) ?? [],
            ...(ports.wrapBlocked ? { blocked: ports.wrapBlocked } : {}), ...(ports.keysWaiting ? { keysWaiting: ports.keysWaiting } : {}), ...(ports.factsRead ? { factsRead: ports.factsRead } : {}), ...(ports.readingStill ? { readingStill: ports.readingStill } : {}), ...(ports.ownKeysWait ? { ownKeysWait: ports.ownKeysWait } : {}), ...(ports.keysLeftOut ? { keysLeftOut: ports.keysLeftOut } : {}), ...(ports.wrapsUnsent ? { unsent: ports.wrapsUnsent } : {}), ...(ports.identityRefused ? { identityRefused: ports.identityRefused } : {}),
            ...(ports.farewellDone ? { farewellDone: ports.farewellDone } : {}) });
          g.wraps.trigger();
        }
        // Spec 05 §7: the removal half, loaded on first use like the wrap half.
        const { createRemovalPublisher } = await import('./removal-publisher');
        if (!live(g)) { revoke(g); return; }
        const pool = g.transport as OutboxTransport & Partial<Pick<RemovalTransport, 'deleteBlob'>>;
        g.removals = createRemovalPublisher({ core, live: () => live(g), clock, timers, onError: report,
          transport: { send: (input, signal) => transport.send(input, signal),
            ...(typeof pool.deleteBlob === 'function' ? { deleteBlob: (input: Parameters<NonNullable<RemovalTransport['deleteBlob']>>[0], signal: AbortSignal) => {
              if (signal.aborted || !live(g)) return Promise.resolve<AttemptOutcome>({ kind: 'unavailable', reason: 'cancelled' });
              return pool.deleteBlob!.call(pool, input, signal);
            } } : {}) } });
        g.removals.trigger();
        // Spec 09 B.4: the calendar half, loaded on first use. It sends only what the private-calendar-publish task enqueued, on the calendar socket.
        const calendarTransport = g.transport as OutboxTransport & Partial<CalendarTransport>;
        if (typeof calendarTransport.beginCalendarPublication === 'function' && typeof calendarTransport.readCalendar === 'function' && typeof calendarTransport.setCalendarGrants === 'function'
          && typeof calendarTransport.protectCalendarKeys === 'function') {
          const { attachCalendarTransport } = await import('./calendar-publisher');
          if (!live(g)) { revoke(g); return; }
          g.calendars = attachCalendarTransport(core, { transport: calendarTransport as CalendarTransport, live: () => live(g), timers, nowSec: () => clock.nowSeconds(), onError: report });
          g.calendars.kick();
        }
      } catch (error) {
        const revokedAbort = acquiringNetwork && !live(g) && error instanceof Error && error.name === 'AbortError';
        if (!revokedAbort) { if (constructingDriver || acquiringNetwork) hold(error); else report(error); }
        revoke(g);
      }
    });
  }
  function request(reason: Parameters<OutboxDriver['trigger']>[0]): void {
    if (!eligible()) { opening = 'manual'; if (!onScreen()) appHidden(core); if (occupied) revoke(occupied); return; }
    // Sync now with no driver to take it: the one that opens next does.
    if (reason === 'manual' && opening === 'change' && !(occupied?.live && occupied.driver)) opening = 'manual';
    if (occupied) {
      if (!occupied.live) restart = true;
      else if (occupied.record !== null && occupied.record !== record()) { restart = true; revoke(occupied); }
      else { occupied.driver?.trigger(reason); occupied.wraps?.trigger(); occupied.removals?.trigger(); occupied.calendars?.kick(); }
      return;
    }
    begin();
  }
  async function settled(): Promise<void> {
    for (;;) {
      const g = occupied;
      if (!g) return;
      await g.opening;
      if (g.retiring) await g.retiring;
      else { await g.driver?.settled(); await g.wraps?.settled(); await g.removals?.settled(); await g.calendars?.settled(); while (g.auth.size) await Promise.allSettled([...g.auth]); }
      if ((occupied === g && !g.retiring) || occupied === null) return;
    }
  }
  return {
    start() {
      if (closed || held) return;
      if (!enabled) {
        if (owners.has(core) && owners.get(core) !== ownership) return;
        owners.set(core, ownership); claimed = true;
        enabled = true;
        try {
          offCore = core.subscribe(() => request('change'));
          if (closed || !enabled) { safe(offCore); return; }
          offEnv = env.subscribe(event => request(event === 'visible' ? 'foreground' : event === 'online' ? 'online' : 'change'));
          if (closed || !enabled) { safe(offEnv); safe(offCore); return; }
        } catch (error) { hold(error); if (occupied) revoke(occupied); return; }
      }
      request('manual');
    },
    changed: () => request('change'), settled,
    mediaHolds(revision) { return occupied && live(occupied) ? occupied.driver?.mediaHolds?.(revision) ?? [] : []; },
    repairLocks(answered) { return occupied && live(occupied) && occupied.wraps ? occupied.wraps.repairLocks(answered) : Promise.resolve(false); },
    close() {
      if (closing) return closing;
      const done = deferred<void>(); closing = done.promise;
      closed = true; enabled = false; restart = false;
      safe(offCore); safe(offEnv);
      if (occupied) revoke(occupied);
      void settled().then(() => {
        if (claimed && !held && owners.get(core) === ownership) { owners.delete(core); claimed = false; }
        if (held) done.reject(failure); else done.resolve();
      }, done.reject);
      return done.promise;
    },
  };
}
