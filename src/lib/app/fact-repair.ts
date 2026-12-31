import type { FactReconciliationRefusal } from '../core/sync/finite-receive-types';
import type { FactRepairRefusal } from '../core/sync/fact-repair-types';
import type { FactComparisonCounts, FactComparisonSummary } from './fact-comparison';

/** One operation may disclose held metadata and send eligible held fact ciphertext.
 * This grants no media bytes, history seeding or automatic retry. */
export interface FactRepairOptions {
  readonly discloseHeldFactIdsAndTimes: true;
  readonly publishMissingFactCiphertext: true;
}
export interface FactRepairProgress {
  readonly selected: number;
  readonly prepared: number;
  readonly blocked: number;
  readonly attempted: number;
  readonly attemptedBytes: number;
  readonly accepted: number;
  readonly refused: number;
  readonly errors: number;
  readonly unavailable: number;
  readonly applied: number;
  readonly ignored: number;
  readonly receiptErrors: number;
}
interface Observations { readonly counts: FactComparisonCounts; readonly progress: FactRepairProgress }
export type ExplicitFactRepairResult =
  | Observations & { readonly kind: 'finished'; readonly comparison: FactComparisonSummary; readonly agreement: 'peer-reported'; readonly remotePossession: 'unverified' }
  | Observations & { readonly kind: 'stopped'; readonly comparison: FactComparisonSummary }
  | Observations & { readonly kind: 'bounded'; readonly reason: 'payload-byte-limit'; readonly comparison: FactComparisonSummary }
  | Observations & { readonly kind: 'refused'; readonly reason: FactReconciliationRefusal | FactRepairRefusal | 'permission-required' };
const NEVER_RAN: ReadonlySet<string> = new Set(['busy', 'cancelled', 'closed', 'stale-scope', 'stale-record', 'stale-configuration']);
/**
 * Whether a repair got as far as the relay (spec 05 §6, the weekly repair). It did not when this device refused it or stopped it itself: no free connection, hidden,
 * offline, closed, or a record or scope that moved. The relay's own answer counts, whatever it was, and so does a connection that failed: a relay that is down
 * would otherwise be tried, with all the others, every round.
 */
export function factRepairRan(result: ExplicitFactRepairResult): boolean {
  if (result.kind === 'refused') return !NEVER_RAN.has(result.reason);
  return !(result.kind === 'stopped' && result.comparison.stop.kind === 'unavailable' && NEVER_RAN.has(result.comparison.stop.reason));
}
export interface ExplicitFactRepairOperation {
  readonly result: Promise<ExplicitFactRepairResult>;
  /** Actual Core preparation, AUTH, sends, receipts, transport and origin work. */
  readonly settled: Promise<void>;
  cancel(): void;
}

/** Runtime-local bounds, with no consensus or remote-completeness claim. */
export const FACT_REPAIR_MAX_BYTES = 16 * 1024 * 1024;
export function captureFactRepairPermission(input: unknown, current: () => boolean): boolean {
  if (!current()) return false;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
    const names = Object.getOwnPropertyNames(input);
    if (!current() || names.length !== 2 || !names.includes('discloseHeldFactIdsAndTimes') || !names.includes('publishMissingFactCiphertext')) return false;
    const symbols = Object.getOwnPropertySymbols(input); if (!current() || symbols.length) return false;
    for (const key of ['discloseHeldFactIdsAndTimes', 'publishMissingFactCiphertext'] as const) {
      const own = Object.hasOwn(input, key); if (!current() || !own) return false;
      const value = (input as Partial<FactRepairOptions>)[key]; if (!current() || value !== true) return false;
    }
    return true;
  } catch { return false; }
}
