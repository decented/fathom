/** Explicit local staging only. Creation records never authorize publication.
 * Pass own selector properties; inherited optional selectors are absent.
 * Overlapping operations return busy before reflecting their caller options. */
export interface EnsureRecordFanoutOptions {
  expectedRecord: string;
  /** Newly created envelopes: default eight, hard maximum 32. */
  maxWraps?: number;
  signal?: AbortSignal;
}

export type RecordFanoutRefusal = 'invalid-options' | 'busy' | 'closed' | 'not-writer' | 'aborted' | 'no-family' | 'not-mode2'
  | 'stale-record' | 'not-managing' | 'sender-not-bound' | 'record-unavailable' | 'record-too-large'
  | 'envelope-too-large' | 'ambiguous-recipient-role' | 'invalid-local-state' | 'storage-error';

export type RecordFanoutResult =
  | { kind: 'committed' | 'unchanged'; recordId: string; created: number; existing: number; remaining: number; waitingForBindings: number; dispatch: 'blocked' }
  | { kind: 'refused'; reason: RecordFanoutRefusal };
