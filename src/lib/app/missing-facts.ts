import type { FiniteFactReceiveProgress, FactReconciliationRefusal } from '../core/sync/finite-receive-types';
import type { FactComparisonCounts, FactComparisonSummary } from './fact-comparison';
import type { FiniteFactReceiveSummary } from './finite-receive';
import { HEX64 } from '../core/bytes';

/** Two explicit permissions for this one operation, including unpublished held
 * metadata and incoming fact ciphertext. This grants no media or publication. */
export interface MissingFactFetchOptions {
  readonly discloseHeldFactIdsAndTimes: true;
  readonly receiveMissingFactCiphertext: true;
}
interface Observations {
  readonly counts: FactComparisonCounts;
  /** Observed Core ingress; raw admission is distinct from model acceptance. */
  readonly progress: FiniteFactReceiveProgress;
}
export type ExplicitMissingFactFetchResult =
  | Observations & { readonly kind: 'finished'; readonly comparison: FactComparisonSummary; readonly receive: FiniteFactReceiveSummary | null; readonly agreement: 'peer-reported' }
  | Observations & { readonly kind: 'stopped'; readonly comparison: FactComparisonSummary }
  | Observations & { readonly kind: 'refused'; readonly reason: FactReconciliationRefusal | 'permission-required' };
export interface ExplicitMissingFactFetchOperation {
  readonly result: Promise<ExplicitMissingFactFetchResult>;
  /** Actual Core, query, ingress, callback, transport and origin settlement. */
  readonly settled: Promise<void>;
  cancel(): void;
}

/** Reserve physical admission before calling this. No provider lookup belongs
 * here; currentness brackets every reflection operation and permission getter. */
export function captureMissingFactFetchPermission(input: unknown, current: () => boolean): boolean {
  if (!current()) return false;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
    const names = Object.getOwnPropertyNames(input);
    if (!current() || names.length !== 2 || !names.includes('discloseHeldFactIdsAndTimes') || !names.includes('receiveMissingFactCiphertext')) return false;
    const symbols = Object.getOwnPropertySymbols(input);
    if (!current() || symbols.length !== 0) return false;
    const metadata = (input as Partial<MissingFactFetchOptions>).discloseHeldFactIdsAndTimes;
    if (!current() || metadata !== true) return false;
    const ciphertext = (input as Partial<MissingFactFetchOptions>).receiveMissingFactCiphertext;
    return current() && ciphertext === true;
  } catch { return false; }
}

/** Engine observations are per-turn deltas. Own the whole bounded union before
 * accepting this delta; overflow never authorizes a truncated prefix fetch. */
/** Spec 05 §6: what a comparison on the ingress lane (the missing-fact fetch, fact repair) may name, the capability's own ceiling: 4,096 readable facts is about six months of a family. */
export const FACT_COMPARISON_MAX_ITEMS = 16384;
export function captureMissingFactNeedDelta(input: unknown, previous: readonly string[], current: () => boolean):
  { kind: 'ready'; ids: readonly string[] } | { kind: 'refused'; reason: 'cancelled' | 'invalid-input' | 'scope-too-large' } {
  const refused = (reason: 'cancelled' | 'invalid-input' | 'scope-too-large') => ({ kind: 'refused' as const, reason });
  if (!current()) return refused('cancelled');
  const array = Array.isArray(input); if (!current()) return refused('cancelled');
  if (!array) return refused('invalid-input');
  const length = input.length; if (!current()) return refused('cancelled');
  if (!Number.isSafeInteger(length) || length < 0) return refused('invalid-input');
  if (length > 256) return refused('scope-too-large');
  const next = new Set(previous);
  for (let index = 0; index < length; index++) {
    if (!current()) return refused('cancelled');
    const own = Object.hasOwn(input, index); if (!current()) return refused('cancelled');
    if (!own) return refused('invalid-input');
    const id: unknown = input[index]; if (!current()) return refused('cancelled');
    if (typeof id !== 'string' || id.length !== 64 || !HEX64.test(id)) return refused('invalid-input');
    next.add(id); if (next.size > 256) return refused('scope-too-large');
  }
  return current() ? { kind: 'ready', ids: Object.freeze([...next].sort()) } : refused('cancelled');
}
