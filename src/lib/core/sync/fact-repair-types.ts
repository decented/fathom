import type { PreparedAttempt } from './outbox';

/** Local preparation only; comparison candidates grant no publication or media permission. */
export interface PrepareFactRepairOptions {
  expectedRecord: string;
  configurationRevision: string;
  endpoint: string;
  eventId: string;
  signal?: AbortSignal;
}
export type FactRepairRefusal =
  | 'closed' | 'not-writer' | 'not-member' | 'unbound-device' | 'no-family' | 'not-mode2'
  | 'invalid-options' | 'cancelled' | 'stale-record' | 'stale-configuration'
  | 'stale-scope' | 'invalid-configuration' | 'unconfigured-endpoint' | 'busy' | 'storage-error';
export type PrepareFactRepairResult =
  | { kind: 'ready'; attempt: PreparedAttempt }
  | { kind: 'refused'; reason: FactRepairRefusal }
  | { kind: 'blocked'; reason: string };
