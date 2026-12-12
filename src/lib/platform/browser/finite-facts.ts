import type { SyncQuery } from '../../core/sync/finite-receive-types';
import type { FiniteFactBatchReply, FiniteFactReceiveSummary, FiniteFactReceiveStop } from '../../app/finite-receive';
import { FINITE_RECEIVE_MAX_BYTES, isDeviceWrapFilter } from '../../core/sync/finite-receive-types';
import { verifySignedEvent } from '../../core/events/event';
import { parseWire, wireJson } from '../../core/events/wire';
import { parseRelayFrame, type DeviceAuthResult, type RelayTimers } from '../../core/sync/relay-protocol';
import { captureSyncQuery, parseFactsFrame, wireBytes } from './finite-facts-parser';
export interface FiniteFactsPorts {
  sendWire(frame: string, signal: AbortSignal): void|Promise<void>;
  batch(sequence: number, wires: readonly string[]): Promise<FiniteFactBatchReply>;
  authenticate(request: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<DeviceAuthResult>;
  nextSubscription(): string;
  monotonicNowMs(): number;
  nowSeconds(): number;
  timers: RelayTimers;
  deadlineMs?: number;
  yieldTask(signal: AbortSignal): Promise<void>;
  /** Spec 05 §6 live: keep the REQ open after EOSE (no deadline, no REQ-limit stop); a stop is bounded at 256 events or the byte/queue caps. */
  live?: boolean;
  /** Live only: the relay sent EOSE for this subscription (stored events delivered; never a completeness claim). */
  eose?(): void;
  /** Spec 05 §6 identity-addressed reads: an unauthenticated connection that never answers AUTH. A relay that demands it ends the query at once as
   * `unavailable: auth-unavailable` (not read; retried later), never waiting for a challenge it would not answer. */
  identity?: boolean;
}
export interface FiniteFactsOperation {
  readonly result: Promise<FiniteFactReceiveSummary>;
  readonly settled: Promise<void>;
  readonly requiresRetirement: boolean;
  receive(raw: unknown): void;
  cancel(reason?: 'cancelled'|'closed'): void;
  fail(code: 'connection'|'timeout'|'protocol'): void;
}
const BATCH_BYTES = 4 * 1024 * 1024, QUEUE_BYTES = 8 * 1024 * 1024;
/** One finite subscription on an already usable connection; binding owns opening and native retirement. */
export function startFiniteFactsQuery(source: SyncQuery, ports: FiniteFactsPorts, signal: AbortSignal): FiniteFactsOperation {
  const query = captureSyncQuery(source), live_ = ports.live === true;
  let resolve!: (value: FiniteFactReceiveSummary) => void, retire!: () => void;
  const result = new Promise<FiniteFactReceiveSummary>((done) => { resolve = done; }), settled = new Promise<void>((done) => { retire = done; });
  const cancellation = new AbortController(), cleanupSignal = new AbortController();
  let stop: FiniteFactReceiveStop | null = null, normal: FiniteFactReceiveStop | null = null, started = false, pending = 0, poisoned = false, retirement = false;
  let removeTimer: (() => void) | null = null, authTimer: (() => void) | null = null, offSignal: (() => void) | null = null;
  let subscription = '', accepting = false, closedSubscription = false, sequence = 0, inflight = false, yielding = false;
  let receivedEvents = 0, receivedBytes = 0, deliveredEvents = 0, queuedEvents = 0, queuedBytes = 0, controls = 0, controlBytes = 0, actions = 0;
  let queue: { wire: string; bytes: number }[] = [];
  let deadline = Infinity, previousMono = -Infinity;
  let authNeeded = false, retried = false, challenge: string | null = null, authId: string | null = null, authRevision = 0;
  let authCancellation: AbortController | null = null;
  const challenges = new Set<string>(), attempted = new Set<string>(), subscriptions = new Set<string>();
  const safe = (fn: () => void): void => { try { fn(); } catch { poisoned = true; retirement = true; } };
  function maybeSettled(): void { if (stop && started && pending === 0 && !poisoned) retire(); }
  function maybeNormal(): void { if (!stop && normal && !inflight && !queue.length && !yielding && pending === 0) finish(normal); maybeSettled(); }
  function raw<T>(fn: () => T|PromiseLike<T>): Promise<T> {
    pending++; let promise: Promise<T>;
    try { promise = Promise.resolve(fn()); } catch (error) { promise = Promise.reject(error); }
    return promise;
  }
  function doneRaw(): void { pending--; maybeNormal();
  }
  function mono(): number {
    const now = ports.monotonicNowMs();
    if (!Number.isFinite(now) || now < 0 || now < previousMono || now > Number.MAX_SAFE_INTEGER - 90000) throw new Error('Invalid clock');
    previousMono = now; return now;
  }
  function live(): boolean {
    if (stop) return false;
    try { if (mono() >= deadline) { finish({ kind: 'error', code: 'timeout' }); return false; } } catch { finish({ kind: 'error', code: 'protocol' }); return false; }
    return !stop;
  }
  function send(frame: string, cleanup = false, ownedSignal = cancellation.signal, valid = (): boolean => !stop): void {
    if (!cleanup && !live()) return;
    void raw(() => { if (!cleanup && (!valid() || ownedSignal.aborted)) return; return ports.sendWire(frame, cleanup ? cleanupSignal.signal : ownedSignal); }).catch(() => {
      retirement = true; if (!stop) finish({ kind: 'error', code: 'connection' });
    }).finally(doneRaw);
  }
  function closeSubscription(): void {
    accepting = false;
    if (!subscription || closedSubscription) return;
    closedSubscription = true; send(JSON.stringify(['CLOSE', subscription]), true);
  }
  function clearAuth(clearTimer = true): void {
    authRevision++; authId = null;
    if (clearTimer) { const timer = authTimer; authTimer = null; if (timer) safe(timer); }
    const controller = authCancellation; authCancellation = null; if (controller) safe(() => controller.abort());
  }
  function finish(value: FiniteFactReceiveStop): void {
    if (stop) return;
    stop = value; accepting = false; normal = null; authNeeded = false;
    queuedEvents -= queue.length; queuedBytes -= queue.reduce((sum, row) => sum + row.bytes, 0); queue = [];
    closeSubscription(); clearAuth();
    const timer = removeTimer; removeTimer = null; if (timer) safe(timer);
    const off = offSignal; offSignal = null; if (off) safe(off);
    safe(() => cancellation.abort());
    resolve({ stop: value, receivedEvents, receivedBytes, deliveredEvents, relayComplete: 'unverified' }); maybeSettled();
  }
  function taskYield(): void {
    if (stop || yielding) return;
    yielding = true;
    void raw(() => ports.yieldTask(cancellation.signal)).then(() => { yielding = false; if (!stop) pump(); maybeNormal(); }, () => { yielding = false; if (!stop) finish({ kind: 'error', code: 'protocol' }); }).finally(doneRaw);
  }
  function pump(): void {
    if (!live() || inflight || yielding || !queue.length) { maybeNormal(); return; }
    const rows: { wire: string; bytes: number }[] = []; let bytes = 0;
    while (queue.length && rows.length < 32 && bytes + queue[0]!.bytes <= BATCH_BYTES) { const row = queue.shift()!; rows.push(row); bytes += row.bytes; }
    inflight = true;
    void raw(() => ports.batch(++sequence, rows.map((row) => row.wire))).then((reply) => {
      inflight = false; queuedEvents -= rows.length; queuedBytes -= bytes;
      if (stop) return;
      if (reply !== 'ack') { finish(reply === 'unavailable' ? { kind: 'unavailable', reason: 'stale-scope' } : { kind: 'error', code: 'local-ingress' }); return; }
      deliveredEvents += rows.length;
      if (++actions % 16 === 0) taskYield(); else pump(); maybeNormal();
    }, () => { inflight = false; queuedEvents -= rows.length; queuedBytes -= bytes; if (!stop) finish({ kind: 'error', code: 'local-ingress' }); }).finally(doneRaw);
  }
  function request(): void {
    if (!query || !live()) return;
    const next = ports.nextSubscription();
    if (stop) return;
    if (typeof next !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(next) || subscriptions.has(next)) { finish({ kind: 'error', code: 'protocol' }); return; }
    subscriptions.add(next); subscription = next; closedSubscription = false; accepting = true;
    send(JSON.stringify(['REQ', subscription, query.filter]));
  }
  function authenticate(): void {
    if (!query || !live() || challenge === null || !authNeeded) return;
    if (attempted.has(challenge)) { finish({ kind: 'refused', reason: 'auth-required' }); return; }
    const selected = challenge; attempted.add(selected); clearAuth(false);
    if (stop || challenge !== selected || !authNeeded) return;
    const revision = authRevision;
    const controller = new AbortController(); authCancellation = controller;
    void raw(() => ports.authenticate({ endpoint: query.endpoint, challenge: selected }, controller.signal)).then((reply) => {
      if (stop || revision !== authRevision || controller.signal.aborted) return;
      if (reply.kind !== 'signed') { finish({ kind: 'unavailable', reason: 'auth-unavailable' }); return; }
      const event = reply.eventWire.length <= 8192 && verifySignedEvent(parseWire(reply.eventWire));
      const now = ports.nowSeconds();
      if (!event || event.id !== reply.eventId || wireJson(event) !== reply.eventWire || event.kind !== 22242 || event.content !== '' || !Number.isSafeInteger(event.created_at)
        || !Number.isFinite(now) || Math.abs(event.created_at - now) > 60 || JSON.stringify(event.tags) !== JSON.stringify([['relay', query.endpoint], ['challenge', selected]])) { finish({ kind: 'error', code: 'protocol' }); return; }
      if (!live() || revision !== authRevision || controller.signal.aborted) return;
      authId = event.id; send('["AUTH",' + reply.eventWire + ']', false, controller.signal, () => !stop && revision === authRevision && challenge === selected);
    }, () => { if (!stop && revision === authRevision) finish({ kind: 'unavailable', reason: 'auth-unavailable' }); }).catch(() => { if (!stop) finish({ kind: 'error', code: 'protocol' }); }).finally(doneRaw);
  }
  function requireAuth(hint: boolean): void {
    closeSubscription();
    if (stop) return;
    if (ports.identity === true) { finish({ kind: 'unavailable', reason: 'auth-unavailable' }); return; }
    if (retried) { finish({ kind: 'refused', reason: 'auth-required' }); return; }
    if (hint && challenge === null) { finish({ kind: 'error', code: 'protocol' }); return; }
    retried = true; authNeeded = true;
    try { const delay = Math.min(15000, Math.max(0, deadline - mono())); if (stop) return; const remove = ports.timers.schedule(delay, () => { if (!stop && authNeeded) finish({ kind: 'error', code: 'timeout' }); }); if (stop) safe(remove); else authTimer = remove; }
    catch { finish({ kind: 'error', code: 'protocol' }); return; }
    if (challenge !== null) authenticate();
  }
  const operation: FiniteFactsOperation = {
    result, settled, get requiresRetirement() { return retirement || poisoned; },
    receive(rawFrame) {
      if (!query || !started || !live()) return;
      try {
        const frame = parseFactsFrame(rawFrame, query.filter, accepting ? subscription : null, { live: live_, skipJunk: isDeviceWrapFilter(query.filter), identity: ports.identity === true });
        if (frame.kind === 'invalid') { finish(frame.reason === 'frame-limit' ? { kind: 'bounded', reason: 'frame-limit' } : { kind: 'error', code: 'protocol' }); return; }
        if (++actions % 16 === 0) taskYield();
        if (frame.kind === 'event') {
          if (!accepting || frame.subscription !== subscription) { if (++controls > 1024 || (controlBytes += frame.bytes) > 1048576) finish({ kind: 'bounded', reason: 'control-limit' }); return; }
          if (!live_ && receivedEvents >= query.filter.limit || receivedEvents >= 256) { finish({ kind: 'bounded', reason: 'event-limit' }); return; }
          if (receivedBytes + frame.bytes > FINITE_RECEIVE_MAX_BYTES) { finish({ kind: 'bounded', reason: 'byte-limit' }); return; }
          receivedEvents++; receivedBytes += frame.bytes;
          const bytes = wireBytes(frame.wire);
          if (queuedEvents >= 64 || queuedBytes + bytes > QUEUE_BYTES) { finish({ kind: 'bounded', reason: 'queue-limit' }); return; }
          queue.push({ wire: frame.wire, bytes }); queuedEvents++; queuedBytes += bytes;
          if (!live_ && receivedEvents === query.filter.limit) { closeSubscription(); normal = { kind: 'bounded', reason: 'event-limit' }; }
          void Promise.resolve().then(pump); return;
        }
        if (++controls > 1024 || (controlBytes += typeof rawFrame === 'string' ? wireBytes(rawFrame) : 0) > 1048576) { finish({ kind: 'bounded', reason: 'control-limit' }); return; }
        const control = parseRelayFrame(rawFrame);
        if (control?.kind === 'challenge') {
          if (wireBytes(control.challenge, 1024) > 1024) { finish({ kind: 'error', code: 'protocol' }); return; }
          if (control.challenge === challenge) return;
          if (challenges.has(control.challenge) || challenges.size >= 3) { finish({ kind: 'error', code: 'protocol' }); return; }
          challenges.add(control.challenge); challenge = control.challenge;
          if (authNeeded) authenticate(); return;
        }
        if (control?.kind === 'ack' && authNeeded && authId === control.eventId) {
          if (!control.accepted) { finish({ kind: 'refused', reason: 'auth-required' }); return; }
          authNeeded = false; clearAuth(); request(); return;
        }
        if (frame.kind === 'eose' && accepting && frame.subscription === subscription) {
          if (frame.hints.auth) { requireAuth(true); return; }
          if (live_) { try { ports.eose?.(); } catch { /* An observer grants nothing. */ } return; }
          closeSubscription(); normal = { kind: 'eose', hints: frame.hints }; pump(); maybeNormal();
        } else if (frame.kind === 'closed' && accepting && frame.subscription === subscription) {
          if (frame.reason === 'auth-required') requireAuth(false); else { closeSubscription(); finish({ kind: 'refused', reason: frame.reason }); }
        }
      } catch { finish({ kind: 'error', code: 'protocol' }); }
    },
    cancel(reason = 'cancelled') { finish({ kind: 'unavailable', reason }); },
    fail(code) { finish({ kind: 'error', code }); },
  };
  void Promise.resolve().then(() => {
    started = true;
    if (stop) { maybeSettled(); return; }
    try {
      if (!query) { finish({ kind: 'error', code: 'protocol' }); return; }
      const abort = (): void => operation.cancel(); offSignal = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) { abort(); return; }
      deadline = live_ ? Infinity : Math.min(mono() + 90000, ports.deadlineMs ?? Infinity);
      if (!live_) {
        const delay = Math.max(0, deadline - mono()); if (stop) return;
        const remove = ports.timers.schedule(delay, () => finish({ kind: 'error', code: 'timeout' }));
        if (stop) safe(remove); else removeTimer = remove;
      }
      if (live()) request();
    } catch { finish({ kind: 'error', code: 'protocol' }); }
  });
  return operation;
}
