import type { FactReconciliationRefusal, FiniteFactScope } from '../core/sync/finite-receive-types';

/** One explicit operation may disclose metadata for its actual authorized held cut,
 * including unpublished facts and facts whose media is held. This is not media consent. */
export interface FactComparisonOptions { readonly discloseHeldFactIdsAndTimes: true }
export type FactComparisonExchangeReply =
  | { kind: 'continue'; frame: Uint8Array }
  | { kind: 'finished' } | { kind: 'bounded' } | { kind: 'invalid' } | { kind: 'unavailable' };
export type FactComparisonStop =
  | { kind: 'finished'; agreement: 'peer-reported' }
  | { kind: 'bounded'; reason: 'frame-limit' | 'byte-limit' | 'turn-limit' | 'control-limit' | 'local-budget' }
  | { kind: 'refused'; reason: 'blocked' | 'closed' | 'auth-required' | 'restricted' | 'rate-limited' | 'other' }
  | { kind: 'error'; code: 'timeout' | 'connection' | 'protocol' | 'local-exchange' }
  | { kind: 'unavailable'; reason: 'cancelled' | 'closed' | 'stale-scope' | 'auth-unavailable' | 'busy' };
export interface FactComparisonSummary {
  readonly stop: FactComparisonStop;
  readonly sentFrames: number;
  readonly receivedFrames: number;
  readonly binaryBytes: number;
}
export interface FactComparisonTransportOperation {
  readonly result: Promise<FactComparisonSummary>;
  readonly settled: Promise<void>;
  cancel(): void;
}
/** No points, Core, keys, Store, signer or caller-provided authority crosses this port. */
export interface FactComparisonTransport {
  negentropy(scope: FiniteFactScope, initial: Uint8Array,
    callbacks: { exchange(frame: Uint8Array, signal: AbortSignal): Promise<FactComparisonExchangeReply> },
    signal: AbortSignal): FactComparisonTransportOperation;
}
export interface FactComparisonCounts { readonly have: number; readonly need: number }
export type ExplicitFactComparisonResult =
  | { kind: 'compared'; summary: FactComparisonSummary; counts: FactComparisonCounts; agreement: 'peer-reported' }
  | { kind: 'stopped'; summary: FactComparisonSummary; counts: FactComparisonCounts }
  | { kind: 'refused'; reason: FactReconciliationRefusal | 'disclosure-required'; counts: FactComparisonCounts };
export interface ExplicitFactComparisonOperation {
  readonly result: Promise<ExplicitFactComparisonResult>;
  /** Actual Core factory, engine/callbacks, transport and origin release; never an abort race. */
  readonly settled: Promise<void>;
  cancel(): void;
}
/** Capture once, only after the caller owns admission. Currentness brackets all
 * reflection/getters; refusal does not consult Core, environment or transport. */
export function captureFactComparisonPermission(input: unknown, current: () => boolean): boolean {
  if (!current()) return false;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
    const names = Object.getOwnPropertyNames(input);
    if (!current() || names.length !== 1 || names[0] !== 'discloseHeldFactIdsAndTimes') return false;
    const symbols = Object.getOwnPropertySymbols(input);
    if (!current() || symbols.length) return false;
    const approved = (input as { discloseHeldFactIdsAndTimes?: unknown }).discloseHeldFactIdsAndTimes;
    return current() && approved === true;
  } catch { return false; }
}
