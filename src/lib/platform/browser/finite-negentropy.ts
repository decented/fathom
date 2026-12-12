import { verifySignedEvent } from '../../core/events/event';
import { parseWire, wireJson } from '../../core/events/wire';
import { parseRelayFrame, type DeviceAuthResult } from '../../core/sync/relay-protocol';
import { wireBytes } from './finite-facts-parser';
import { captureNegentropyFrame, captureNegentropyScope, NEG_FIRST_REPLY_MS, NEG_MAX_TURNS, NEG_TOTAL_BYTES, negentropyHex, negentropyRefusalNotice, parseNegentropyFrame } from './finite-negentropy-parser';
import type { FiniteNegentropyOperation, FiniteNegentropyPorts, NegentropyExchangeReply, NegentropyQueryScope, NegentropyQueryStop, NegentropyQuerySummary } from './finite-negentropy-types';
export type { FiniteNegentropyOperation, FiniteNegentropyPorts } from './finite-negentropy-types';
const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
const addListener = EventTarget.prototype.addEventListener, removeListener = EventTarget.prototype.removeEventListener;
/** An inert, keyless query on one already usable connection. The caller still owns
 * actual Core/disclosure authority and surrounding physical admission. */
export function startFiniteNegentropy(source: NegentropyQueryScope, initial: Uint8Array, ports: FiniteNegentropyPorts, signal: AbortSignal): FiniteNegentropyOperation {
  let query = captureNegentropyScope(source), first = captureNegentropyFrame(initial);
  let resolve!: (value: NegentropyQuerySummary) => void, done!: () => void, reject!: (cause: unknown) => void;
  const result = new Promise<NegentropyQuerySummary>(yes => { resolve = yes; });
  const settled = new Promise<void>((yes,no) => { done = yes; reject = no; }); void settled.catch(() => {});
  const cancellation = new AbortController(), cleanupSignal = new AbortController();
  let started = false, stop: NegentropyQueryStop | null = null, cleanupDone = false, terminal = false, pending = 0, invoking = 0;
  let failed = false, failure: unknown, retirement = false, retiring = false;
  let removeTimer: (() => void) | null = null, removeAuthTimer: (() => void) | null = null, removeFirstTimer: (() => void) | null = null, signalAttached = false;
  let previousMono = -Infinity, deadline = Infinity, subscription = '', opened = false, waiting = false, exchanging = false;
  let sentFrames = 0, receivedFrames = 0, binaryBytes = 0, controls = 0, controlBytes = 0;
  let retried = false, authNeeded = false, challenge: string | null = null, authId: string | null = null, authRevision = 0;
  let authController: AbortController | null = null;
  const subscriptions = new Set<string>(), challenges = new Set<string>(), attempted = new Set<string>();
  const aborted = (): boolean => nativeAborted.call(signal) as boolean;
  function invoke(run: () => void): void {
    invoking++;
    try { run(); } finally { invoking--; complete(); }
  }
  function complete(): void {
    if (!terminal && stop && started && cleanupDone && pending === 0 && invoking === 0 && (!retirement || retiring)) {
      terminal = true; if (failed) reject(failure); else done();
    }
  }
  function raw<T>(start: () => T|PromiseLike<T>, yes: (value: T) => void, no: (error: unknown) => void): void {
    pending++;
    let promise: Promise<T>; try { promise = Promise.resolve(start()); } catch (error) { remember(error); promise = Promise.reject(error); }
    void promise.then(yes,no).catch(error => { remember(error); finish({ kind: 'error', code: 'protocol' }); }).finally(() => { pending--; complete(); });
  }
  function retire(): void {
    retirement = true;
    if (!stop || retiring) return;
    retiring = true;
    raw(() => { const method = ports.retire; const actual = method.call(undefined);
      if (!actual || typeof actual.then !== 'function') throw Error('Missing actual native retirement');
      return actual; }, () => {}, error => { remember(error); });
  }
  function remember(error: unknown): void { if (!failed) { failed = true; failure = error; } retire(); }
  function cleanup(run: () => void): void { try { run(); } catch (error) { remember(error); } }
  function clearAuth(): void {
    authRevision++; authId = null;
    const current = authController; authController = null; if (current) cleanup(() => current.abort());
  }
  function removeAuthDeadline(): void { const off = removeAuthTimer; removeAuthTimer = null; if (off) cleanup(off); }
  function removeFirstDeadline(): void { const off = removeFirstTimer; removeFirstTimer = null; if (off) cleanup(off); }
  function closeSubscription(): void {
    if (!opened) return;
    opened = false; waiting = false;
    const frame = JSON.stringify(['NEG-CLOSE',subscription]);
    raw(() => { const method = ports.sendWire; return method.call(undefined,frame,cleanupSignal.signal); }, () => {}, error => { remember(error); });
  }
  function finish(reason: NegentropyQueryStop): void {
    if (stop) return;
    stop = reason; waiting = false;
    resolve(Object.freeze({ stop: Object.freeze(reason), sentFrames, receivedFrames, binaryBytes }));
    cleanup(() => cancellation.abort()); clearAuth();
    const off = removeTimer; removeTimer = null; if (off) cleanup(off); removeAuthDeadline(); removeFirstDeadline();
    if (signalAttached) { signalAttached = false; cleanup(() => removeListener.call(signal,'abort',abort)); }
    closeSubscription(); if (retirement) retire();
    query = null; first = null; subscriptions.clear(); challenges.clear(); attempted.clear();
    cleanupDone = true; complete();
  }
  function abort(): void { invoke(() => finish({ kind: 'unavailable', reason: 'cancelled' })); }
  function mono(): number | null {
    const method = ports.monotonicNowMs; if (stop) return null;
    const now = method.call(undefined); if (stop) return null;
    if (!Number.isFinite(now) || now < 0 || now < previousMono || now > Number.MAX_SAFE_INTEGER - 90000) throw Error('Invalid monotonic clock');
    previousMono = now; return now;
  }
  function live(): boolean {
    if (stop) return false;
    try {
      if (aborted()) { abort(); return false; }
      const active = ports.active; if (stop) return false;
      const current = active.call(undefined); if (stop) return false;
      if (aborted()) { abort(); return false; }
      if (!current) { finish({ kind: 'unavailable', reason: 'stale-scope' }); return false; }
      const now = mono(); if (now === null) return false;
      if (now >= deadline) { finish({ kind: 'error', code: 'timeout' }); return false; }
      return !stop;
    } catch { if (!stop) finish({ kind: 'error', code: 'protocol' }); return false; }
  }
  function schedule(until: number, callback: () => void, slot: 'overall'|'auth'|'first'): void {
    try {
      const timers = ports.timers; if (!live()) return;
      const method = timers.schedule; if (!live()) return;
      const now = mono(); if (now === null) return;
      if (now >= until) { callback(); return; }
      const off = method.call(timers,until-now,() => invoke(callback));
      if (typeof off !== 'function') throw Error('Invalid timer cleanup');
      if (stop) cleanup(off); else if (slot === 'auth') removeAuthTimer = off; else if (slot === 'first') removeFirstTimer = off; else removeTimer = off;
    } catch (error) { remember(error); finish({ kind: 'error', code: 'protocol' }); }
  }
  function send(frame: string, auth?: AbortController, revision?: number, dataBytes = 0): void {
    if (!live()) return;
    raw(() => {
      const method = ports.sendWire;
      if (!live() || auth && (authRevision !== revision || authController !== auth)) return;
      if (dataBytes) {
        if (dataBytes > NEG_TOTAL_BYTES - binaryBytes) { finish({ kind: 'bounded', reason: 'byte-limit' }); return; }
        binaryBytes += dataBytes; sentFrames++; waiting = true;
      }
      return method.call(undefined,frame,auth?.signal ?? cancellation.signal);
    }, () => {}, () => { retire(); if (!stop) finish({ kind: 'error', code: 'connection' }); });
  }
  function request(frame: Uint8Array, opening: boolean): void {
    if (!query || !live()) return;
    if (frame.byteLength > NEG_TOTAL_BYTES - binaryBytes) { finish({ kind: 'bounded', reason: 'byte-limit' }); return; }
    if (opening) {
      const next = ports.nextSubscription; if (!live()) return;
      const id = next.call(undefined); if (!live()) return;
      if (typeof id !== 'string' || id.length < 1 || id.length > 64 || !/^[a-zA-Z0-9-]+$/.test(id) || subscriptions.has(id)) { finish({ kind: 'error', code: 'protocol' }); return; }
      subscriptions.add(id); subscription = id; opened = true;
    }
    const wire = JSON.stringify(opening ? ['NEG-OPEN',subscription,query.filter,negentropyHex(frame)] : ['NEG-MSG',subscription,negentropyHex(frame)]);
    if (wireBytes(wire,262144) > 262144) { finish({ kind: 'bounded', reason: 'frame-limit' }); return; }
    send(wire,undefined,undefined,frame.byteLength);
    // Spec 05 §6 (task 12c): a NEG-OPEN with no reply at all within NEG_FIRST_REPLY_MS ends as a timeout with no frame received (the relay is then paged).
    if (opening && !stop) {
      const id = subscription, now = mono(); if (now === null) return;
      removeFirstDeadline();
      schedule(Math.min(deadline,now+NEG_FIRST_REPLY_MS),() => { if (opened && subscription === id && receivedFrames === 0) finish({ kind: 'error', code: 'timeout' }); },'first');
    }
  }
  function authenticate(): void {
    if (!query || !authNeeded || challenge === null || !live()) return;
    const selected = challenge, endpoint = query.endpoint;
    if (attempted.has(selected)) { finish({ kind: 'refused', reason: 'auth-required' }); return; }
    attempted.add(selected); clearAuth(); if (!live() || challenge !== selected || !authNeeded) return;
    const revision = authRevision, current = new AbortController(); authController = current;
    raw(() => {
      const method = ports.authenticate;
      if (!live() || authRevision !== revision || authController !== current) return { kind: 'unavailable', reason: 'cancelled' } as DeviceAuthResult;
      return method.call(undefined,{ endpoint, challenge: selected },current.signal);
    }, reply => {
      if (!live() || authRevision !== revision || authController !== current) return;
      const kind = reply?.kind; if (!live() || authRevision !== revision) return;
      if (kind !== 'signed') { finish({ kind: 'unavailable', reason: 'auth-unavailable' }); return; }
      const signed = reply as Extract<DeviceAuthResult,{ kind: 'signed' }>;
      const id = signed.eventId; if (!live() || authRevision !== revision) return;
      const wire = signed.eventWire; if (!live() || authRevision !== revision) return;
      const event = typeof wire === 'string' && wire.length <= 8192 && verifySignedEvent(parseWire(wire));
      const clock = ports.nowSeconds; if (!live()) return;
      const now = clock.call(undefined); if (!live() || authRevision !== revision) return;
      if (!event || event.id !== id || wireJson(event) !== wire || event.kind !== 22242 || event.content !== '' || !Number.isSafeInteger(event.created_at)
        || event.created_at < 0 || !Number.isFinite(now) || now < 0 || Math.abs(event.created_at-now) > 60 || JSON.stringify(event.tags) !== JSON.stringify([['relay',endpoint],['challenge',selected]])) { finish({ kind: 'error', code: 'protocol' }); return; }
      authId = event.id; send('["AUTH",'+wire+']',current,revision);
    }, error => { remember(error); if (!stop) finish({ kind: 'unavailable', reason: 'auth-unavailable' }); });
  }
  function requireAuth(): void {
    opened = false; waiting = false;
    // Spec 05 §6: the identity connection never answers AUTH; the comparison ends unread, tried again on a later pass.
    if (ports.identity === true) { finish({ kind: 'unavailable', reason: 'auth-unavailable' }); return; }
    if (retried || receivedFrames > 0) { finish({ kind: 'refused', reason: 'auth-required' }); return; }
    retried = true; authNeeded = true;
    const now = mono(); if (now === null || !live()) return;
    schedule(Math.min(deadline,now+15000),() => { if (authNeeded) finish({ kind: 'error', code: 'timeout' }); },'auth');
    if (challenge !== null) authenticate();
  }
  function exchange(frame: Uint8Array): void {
    if (exchanging || !waiting || !live()) { if (!stop) finish({ kind: 'error', code: 'protocol' }); return; }
    if (receivedFrames >= NEG_MAX_TURNS) { finish({ kind: 'bounded', reason: 'turn-limit' }); return; }
    if (frame.byteLength > NEG_TOTAL_BYTES - binaryBytes) { finish({ kind: 'bounded', reason: 'byte-limit' }); return; }
    receivedFrames++; binaryBytes += frame.byteLength; waiting = false; exchanging = true; removeFirstDeadline();
    raw(() => {
      const method = ports.exchange;
      if (!live()) return { kind: 'unavailable' } as NegentropyExchangeReply;
      return method.call(undefined,frame,cancellation.signal);
    }, reply => {
      exchanging = false; if (!live()) return;
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) { finish({ kind: 'error', code: 'protocol' }); return; }
      const kind = reply.kind; if (!live()) return;
      if (Object.keys(reply).length !== (kind === 'continue' ? 2 : 1) || !Object.hasOwn(reply,'kind') || kind === 'continue' && !Object.hasOwn(reply,'frame')) { finish({ kind: 'error', code: 'protocol' }); return; }
      if (!live()) return;
      if (kind === 'finished') { finish({ kind: 'finished', agreement: 'peer-reported' }); return; }
      if (kind === 'bounded') { finish({ kind: 'bounded', reason: 'local-budget' }); return; }
      if (kind === 'invalid') { retire(); finish({ kind: 'error', code: 'protocol' }); return; }
      if (kind === 'unavailable') { finish({ kind: 'unavailable', reason: 'stale-scope' }); return; }
      if (kind !== 'continue') { finish({ kind: 'error', code: 'protocol' }); return; }
      if (receivedFrames === NEG_MAX_TURNS) { finish({ kind: 'bounded', reason: 'turn-limit' }); return; }
      const owned = captureNegentropyFrame(reply.frame); if (!live()) return;
      if (!owned) { finish({ kind: 'error', code: 'protocol' }); return; }
      request(owned,false);
    }, error => { exchanging = false; remember(error); if (!stop) finish({ kind: 'error', code: 'local-exchange' }); });
  }
  const operation: FiniteNegentropyOperation = {
    result, settled, get requiresRetirement() { return retirement; },
    receive(input) { return invoke(() => {
      if (!started || !live()) return;
      try {
        const frame = parseNegentropyFrame(input,opened ? subscription : null);
        if (frame.kind === 'invalid') { if (frame.reason === 'protocol') retire(); finish(frame.reason === 'frame-limit' ? { kind: 'bounded', reason: 'frame-limit' } : { kind: 'error', code: 'protocol' }); return; }
        if (frame.kind === 'message') { exchange(frame.frame); return; }
        if (++controls > 1024 || (controlBytes += frame.kind === 'other' ? frame.bytes : typeof input === 'string' ? wireBytes(input) : 0) > 1048576) { finish({ kind: 'bounded', reason: 'control-limit' }); return; }
        // Spec 05 §6 (task 12c): a relay without NIP-77 that answers the NEG-OPEN with a NOTICE naming it, before any NEG reply, has refused it.
        if (opened && waiting && receivedFrames === 0 && negentropyRefusalNotice(input)) { opened = false; waiting = false; finish({ kind: 'refused', reason: 'blocked' }); return; }
        if (frame.kind === 'refused') {
          opened = false; waiting = false;
          if (frame.reason === 'auth-required') requireAuth(); else finish({ kind: 'refused', reason: frame.reason });
          return;
        }
        const control = parseRelayFrame(input);
        if (control?.kind === 'challenge') {
          if (wireBytes(control.challenge,1024) > 1024) { finish({ kind: 'error', code: 'protocol' }); return; }
          if (challenge === control.challenge) return;
          if (challenges.has(control.challenge) || challenges.size >= 3) { finish({ kind: 'error', code: 'protocol' }); return; }
          challenges.add(control.challenge); challenge = control.challenge;
          if (authNeeded) authenticate();
        } else if (control?.kind === 'ack' && authNeeded && authId === control.eventId) {
          if (!control.accepted) { finish({ kind: 'refused', reason: 'auth-required' }); return; }
          authNeeded = false; clearAuth(); removeAuthDeadline();
          if (first && live()) request(first,true);
        }
      } catch { if (!stop) { retire(); finish({ kind: 'error', code: 'protocol' }); } }
      });
    },
    cancel(reason = 'cancelled') { invoke(() => finish({ kind: 'unavailable', reason: reason === 'closed' ? 'closed' : 'cancelled' })); },
    fail(code) { if (terminal) return; invoke(() => { retire(); finish({ kind: 'error', code: code === 'connection' || code === 'timeout' ? code : 'protocol' }); }); },
  };
  void Promise.resolve().then(() => invoke(() => {
    started = true;
    if (stop) { complete(); return; }
    try {
      if (!query || !first) { finish({ kind: 'error', code: 'protocol' }); return; }
      if (aborted()) { abort(); return; }
      addListener.call(signal,'abort',abort,{ once: true }); signalAttached = true; if (!live()) return;
      const start = mono(); if (start === null) return; deadline = start + 90000;
      schedule(deadline,() => finish({ kind: 'error', code: 'timeout' }),'overall');
      if (live()) request(first,true);
    } catch (error) { remember(error); finish({ kind: 'error', code: 'protocol' }); }
  }));
  return operation;
}
