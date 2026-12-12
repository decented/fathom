import { RelayPhysicalWork } from './relay-physical';

/** Inbound limits apply before JSON.parse. Raw frames must already be websocket text. */
export const MAX_RELAY_FRAME_CHARS = 16_384;
export const MAX_RELAY_MESSAGE_CHARS = 4_096;
export const MAX_RELAY_CHALLENGE_CHARS = 1_024;
export const MAX_AUTH_EVENT_CHARS = 8_192;
export const RELAY_ACK_TIMEOUT_MS = 15_000;
export const MAX_AUTH_CHALLENGES = 3;
/** Host and worker share the device clock; tolerate scheduling/skew without trusting a worker timestamp to sign. */
export const AUTH_CLOCK_SKEW_SEC = 60;

const EVENT_ID = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

export type RelayFrame =
  | { kind: 'ack'; eventId: string; accepted: boolean; message: string }
  | { kind: 'challenge'; challenge: string };

/** Total on arbitrary input; never accepts library-coerced ACK booleans or generic notices. */
export function parseRelayFrame(raw: unknown): RelayFrame | null {
  if (typeof raw !== 'string' || raw.length > MAX_RELAY_FRAME_CHARS) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    if (value[0] === 'OK' && value.length === 4 && typeof value[1] === 'string' && EVENT_ID.test(value[1])
      && typeof value[2] === 'boolean' && typeof value[3] === 'string' && value[3].length <= MAX_RELAY_MESSAGE_CHARS) {
      return { kind: 'ack', eventId: value[1], accepted: value[2], message: value[3] };
    }
    // NIP-42 defines an arbitrary string, so an empty challenge is permitted; no entropy claim is made.
    if (value[0] === 'AUTH' && value.length === 2 && typeof value[1] === 'string' && value[1].length <= MAX_RELAY_CHALLENGE_CHARS) {
      return { kind: 'challenge', challenge: value[1] };
    }
  } catch {
    // Malformed/unrecognized input never becomes an acknowledgement.
  }
  return null;
}

export type RelayPublicationOutcome =
  | { kind: 'accepted' }
  | { kind: 'refused'; note: string }
  | { kind: 'error'; code: 'timeout' | 'connection' | 'protocol' }
  | { kind: 'unavailable'; reason: 'offline' | 'cancelled' | 'closed' | 'signer-unreachable' };

export interface RelayCancellation { readonly signal: AbortSignal; abort(): void }
export interface RelayClock { nowSeconds(): number }
export interface RelayTimers { schedule(ms: number, fn: () => void): () => void }
export interface DeviceAuthRequest { readonly endpoint: string; readonly challenge: string }
export type DeviceAuthResult =
  | { kind: 'signed'; eventId: string; eventWire: string }
  | { kind: 'unavailable'; reason: string };
export interface RelayPublicationPorts {
  /** Enqueue these exact text bytes. Resolving means sent/queued, never accepted. Must honor cancellation. */
  sendWire(frame: string, signal: AbortSignal): void | Promise<void>;
  /** Bound to THIS endpoint and the actual unlocked device; never an arbitrary identity-signing function. */
  authenticate?(request: DeviceAuthRequest, signal: AbortSignal): Promise<DeviceAuthResult>;
  clock: RelayClock;
  timers: RelayTimers;
  cancellation(): RelayCancellation;
}
export interface RelayPublication {
  readonly result: Promise<RelayPublicationOutcome>;
  /** Actual dispatched send/AUTH bodies and cleanup, separately from logical reply. */
  readonly settled: Promise<void>;
  receive(raw: unknown): void;
  cancel(reason?: 'offline' | 'cancelled' | 'closed'): void;
}

/** Structural correlation of trusted host-produced AUTH. Crypto verification stays in the signing capability. */
function validAuth(result: DeviceAuthResult, request: DeviceAuthRequest, publishedId: string, nowSec: number): result is Extract<DeviceAuthResult, { kind: 'signed' }> {
  if (result.kind !== 'signed' || typeof result.eventId !== 'string' || !EVENT_ID.test(result.eventId) || result.eventId === publishedId
    || typeof result.eventWire !== 'string' || result.eventWire.length > MAX_AUTH_EVENT_CHARS) return false;
  try {
    const event: unknown = JSON.parse(result.eventWire);
    if (typeof event !== 'object' || event === null || Array.isArray(event)) return false;
    const value = event as Record<string, unknown>;
    const keys = Object.keys(value);
    return keys.length === 7 && keys.every((key) => ['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig'].includes(key))
      && value.id === result.eventId && typeof value.pubkey === 'string' && EVENT_ID.test(value.pubkey)
      && typeof value.sig === 'string' && SIGNATURE.test(value.sig) && value.kind === 22242 && value.content === ''
      && typeof value.created_at === 'number' && Number.isSafeInteger(value.created_at) && value.created_at >= 0
      && Number.isFinite(nowSec) && Math.abs(value.created_at - nowSec) <= AUTH_CLOCK_SKEW_SEC
      && Array.isArray(value.tags) && value.tags.length === 2
      && Array.isArray(value.tags[0]) && value.tags[0].length === 2 && value.tags[0][0] === 'relay' && value.tags[0][1] === request.endpoint
      && Array.isArray(value.tags[1]) && value.tags[1].length === 2 && value.tags[1][0] === 'challenge' && value.tags[1][1] === request.challenge;
  } catch { return false; }
}

/** One EVENT publication on ONE connection. The wrapper must discard this operation on connection replacement.
 * The caller supplies a positively verified stored event wire. It is never parsed, reserialized or re-signed here.
 */
export function beginRelayPublication(input: {
  endpoint: string; eventId: string; eventWire: string; signal?: AbortSignal;
}, ports: RelayPublicationPorts): RelayPublication {
  const { endpoint, eventId, eventWire, signal } = input;
  let resolve!: (outcome: RelayPublicationOutcome) => void;
  const result = new Promise<RelayPublicationOutcome>((done) => { resolve = done; });
  const physical = new RelayPhysicalWork();
  let done = false;
  let phase: 'event' | 'challenge' | 'signing-auth' | 'auth' = 'event';
  let stage = 0;
  let authRevision = 0;
  let challenge: string | null = null;
  let authId: string | null = null;
  let authNeeded = false;
  const seen = new Set<string>();
  const attempted = new Set<string>();
  let cancelTimer: (() => void) | null = null;
  let eventCancellation: RelayCancellation | null = null;
  let authCancellation: RelayCancellation | null = null;

  const clean = (action: (() => void) | null): void => {
    if (!action) return;
    try { void physical.observe(action, true); } catch (reason) { physical.fail(reason); }
  };
  const clearTimer = (): void => { const cancel = cancelTimer; cancelTimer = null; clean(cancel); };
  const abortEvent = (): void => { const cancellation = eventCancellation; eventCancellation = null; clean(cancellation ? () => cancellation.abort() : null); };
  const abortAuth = (): void => { const cancellation = authCancellation; authCancellation = null; clean(cancellation ? () => cancellation.abort() : null); };
  const externalAbort = (): void => finish({ kind: 'unavailable', reason: 'cancelled' });
  function finish(outcome: RelayPublicationOutcome): void {
    if (done) return;
    done = true; stage++; authRevision++;
    clean(signal ? () => signal.removeEventListener('abort', externalAbort) : null);
    clearTimer(); abortEvent(); abortAuth();
    authId = null;
    seen.clear(); attempted.clear();
    physical.finish(); resolve(outcome);
  }
  function deadline(): void {
    clearTimer();
    if (done) return;
    const expected = ++stage;
    try {
      physical.call(() => {
        const cancel = ports.timers.schedule(RELAY_ACK_TIMEOUT_MS, () => {
          if (!done && stage === expected) finish({ kind: 'error', code: 'timeout' });
        });
        if (done) clean(cancel); else cancelTimer = cancel;
      });
    } catch { finish({ kind: 'error', code: 'protocol' }); }
  }
  function dispatch(frame: string, cancellation: RelayCancellation): void {
    const expected = stage;
    if (done) return;
    try {
      physical.observe(() => ports.sendWire(frame, cancellation.signal)).catch(() => {
        if (!done && expected === stage && !cancellation.signal.aborted) finish({ kind: 'error', code: 'connection' });
      });
    } catch {
      if (!done && expected === stage && !cancellation.signal.aborted) finish({ kind: 'error', code: 'connection' });
    }
  }
  function sendEvent(): void {
    if (done) return;
    phase = 'event';
    abortEvent();
    if (done) return;
    try {
      physical.call(() => {
        const next = ports.cancellation();
        if (done) clean(() => next.abort()); else eventCancellation = next;
      });
    }
    catch { finish({ kind: 'error', code: 'protocol' }); return; }
    deadline();
    if (!done) dispatch('["EVENT",' + eventWire + ']', eventCancellation!);
  }
  function authenticate(): void {
    if (done || challenge === null) return;
    if (attempted.has(challenge)) { finish({ kind: 'refused', note: 'auth-required: challenge already attempted' }); return; }
    const currentChallenge = challenge;
    const expected = ++authRevision;
    attempted.add(currentChallenge);
    abortEvent(); abortAuth(); authId = null;
    phase = 'signing-auth';
    try {
      physical.call(() => {
        const next = ports.cancellation();
        if (done) clean(() => next.abort()); else authCancellation = next;
      });
    }
    catch { finish({ kind: 'error', code: 'protocol' }); return; }
    if (done) return;
    const cancellation = authCancellation!;
    const request: DeviceAuthRequest = Object.freeze({ endpoint, challenge: currentChallenge });
    deadline(); // Signing and AUTH ACK share one 15-second budget.
    if (done) return;
    const valid = (): boolean => !done && authRevision === expected && !cancellation.signal.aborted;
    void physical.observe(() => Promise.resolve().then(() => {
      if (!valid()) return null;
      const authenticate = ports.authenticate;
      if (!valid()) return null;
      return authenticate ? authenticate.call(undefined, request, cancellation.signal) : { kind: 'unavailable' as const, reason: 'signer-unreachable' };
    }).then((signed) => {
      if (!valid() || signed === null) return;
      if (signed.kind === 'unavailable') {
        const reason = signed.reason === 'cancelled' ? 'cancelled' : signed.reason === 'closed' || signed.reason === 'not-writer' || signed.reason === 'unbound-device' ? 'closed' : 'signer-unreachable';
        finish({ kind: 'unavailable', reason }); return;
      }
      let nowSec: number;
      try { nowSec = physical.call(() => ports.clock.nowSeconds(), false); }
      catch { finish({ kind: 'error', code: 'protocol' }); return; }
      if (!validAuth(signed, request, eventId, nowSec)) { finish({ kind: 'error', code: 'protocol' }); return; }
      authId = signed.eventId;
      phase = 'auth';
      dispatch('["AUTH",' + signed.eventWire + ']', cancellation);
    }).catch(() => {
      if (valid()) finish({ kind: 'unavailable', reason: 'signer-unreachable' });
    }));
  }
  const operation: RelayPublication = {
    result, settled: physical.settled,
    receive(raw) {
      if (done) return;
      const frame = parseRelayFrame(raw);
      if (!frame) return;
      if (frame.kind === 'challenge') {
        if (frame.challenge === challenge) return;
        // A retired value supersedes the current challenge too, but cannot be
        // signed twice. Fail closed rather than leave the now-stale AUTH alive.
        if (seen.has(frame.challenge)) { finish({ kind: 'error', code: 'protocol' }); return; }
        if (seen.size >= MAX_AUTH_CHALLENGES) { finish({ kind: 'error', code: 'protocol' }); return; }
        seen.add(frame.challenge);
        challenge = frame.challenge;
        if (authNeeded && phase !== 'event') authenticate();
        return;
      }
      if (frame.eventId === eventId) {
        // A real EVENT acknowledgement may arrive during authentication too; AUTH IDs never enter this branch.
        if (frame.accepted || frame.message.startsWith('duplicate:')) { finish({ kind: 'accepted' }); return; }
        if (!frame.message.startsWith('auth-required:')) { finish({ kind: 'refused', note: frame.message }); return; }
        if (phase !== 'event') return; // Repeated auth-required cannot restart a pending deadline.
        authNeeded = true;
        abortEvent();
        if (challenge !== null) authenticate();
        else { phase = 'challenge'; deadline(); }
      } else if (phase === 'auth' && frame.eventId === authId) {
        if (!frame.accepted) { finish({ kind: 'refused', note: frame.message }); return; }
        authRevision++;
        authNeeded = false;
        authId = null;
        abortAuth();
        sendEvent(); // Only a separate matching AUTH true ACK permits this retry.
      }
    },
    cancel(reason = 'cancelled') { finish({ kind: 'unavailable', reason }); },
  };
  if (signal?.aborted) finish({ kind: 'unavailable', reason: 'cancelled' });
  else if (typeof endpoint !== 'string' || endpoint.length === 0 || !EVENT_ID.test(eventId) || typeof eventWire !== 'string' || eventWire.length === 0) finish({ kind: 'error', code: 'protocol' });
  else {
    try {
      physical.call(() => {
        signal?.addEventListener('abort', externalAbort, { once: true });
        if (done && signal) clean(() => signal.removeEventListener('abort', externalAbort));
      });
      if (!done) sendEvent();
    }
    catch { finish({ kind: 'error', code: 'protocol' }); }
  }
  return operation;
}
