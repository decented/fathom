import type { FiniteFactScope, IdentityWrapScope } from '../../core/sync/finite-receive-types';
import type { DeviceAuthResult, RelayTimers } from '../../core/sync/relay-protocol';
/** Family facts on the device connection, or (spec 05 §6) the identity's gift wraps on the identity connection only. */
export type NegentropyQueryScope = FiniteFactScope | IdentityWrapScope;
export const isIdentityWrapScope = (scope: NegentropyQueryScope): scope is IdentityWrapScope => scope.filter.kinds[0] === 1059;
export type NegentropyExchangeReply =
  | { kind: 'continue'; frame: Uint8Array }
  | { kind: 'finished' }
  | { kind: 'bounded' }
  | { kind: 'invalid' }
  | { kind: 'unavailable' };
export type NegentropyQueryStop =
  | { kind: 'finished'; agreement: 'peer-reported' }
  | { kind: 'bounded'; reason: 'frame-limit'|'byte-limit'|'turn-limit'|'control-limit'|'local-budget' }
  | { kind: 'refused'; reason: 'blocked'|'closed'|'auth-required'|'restricted'|'rate-limited'|'other' }
  | { kind: 'error'; code: 'timeout'|'connection'|'protocol'|'local-exchange' }
  | { kind: 'unavailable'; reason: 'cancelled'|'closed'|'stale-scope'|'auth-unavailable' };
export interface NegentropyQuerySummary {
  readonly stop: NegentropyQueryStop;
  /** Local raw dispatch/observations, never remote receipt or inventory completeness. */
  readonly sentFrames: number;
  readonly receivedFrames: number;
  readonly binaryBytes: number;
}
export interface FiniteNegentropyPorts {
  /** Bound to one already usable connection; no endpoint discovery or opening here. */
  sendWire(frame: string, signal: AbortSignal): void|Promise<void>;
  /** Owns actual host work through retirement; known cancellation/refusal resolves a fixed reply. Rejection poisons physical retirement. */
  exchange(frame: Uint8Array, signal: AbortSignal): Promise<NegentropyExchangeReply>;
  /** Known cancellation resolves unavailable; rejection is an owned callback failure. */
  authenticate(request: { endpoint: string; challenge: string }, signal: AbortSignal): Promise<DeviceAuthResult>;
  /** Actual current bound-connection retirement, not a fabricated local cancellation acknowledgement. */
  retire(): Promise<void>;
  active(): boolean;
  nextSubscription(): string;
  monotonicNowMs(): number;
  nowSeconds(): number;
  timers: RelayTimers;
  /** Spec 05 §6 identity connection: it never answers AUTH, so a relay that demands it ends the comparison at once as `unavailable: auth-unavailable`. */
  identity?: boolean;
}
export interface FiniteNegentropyOperation {
  readonly result: Promise<NegentropyQuerySummary>;
  /** Rejects exact first cleanup/native retirement failure after actual raw drainage. Hold outer admission on failure. */
  readonly settled: Promise<void>;
  readonly requiresRetirement: boolean;
  receive(raw: unknown): void;
  cancel(reason?: 'cancelled'|'closed'): void;
  fail(code: 'connection'|'timeout'|'protocol'): void;
}
