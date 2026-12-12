import type { PreparedAttempt } from './outbox';
import type { FactRepairRefusal } from './fact-repair-types';

/** One deliberate local preparation; actual consent and upload AUTH stay independent. */
export interface PrepareMediaRepairOptions {
  expectedRecord: string;
  configurationRevision: string;
  endpoint: string;
  sha256: string;
  signal?: AbortSignal;
}
export type MediaRepairRefusal = FactRepairRefusal;
export type PrepareMediaRepairResult =
  | { kind: 'ready'; attempt: PreparedAttempt }
  | { kind: 'refused'; reason: MediaRepairRefusal }
  | { kind: 'blocked'; reason: string };
