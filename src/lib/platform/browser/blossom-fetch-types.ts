import type { BlobFetchOutcome } from '../../app/blob-fetch';

export type { BlobFetchOutcome };

/** What one Blossom retrieval needs: no key, person, signer or store crosses this boundary (retrieval needs no credential, BUD-01). */
export interface BlossomFetchInput {
  /** A canonical HTTPS media origin from the family record. */
  endpoint: string;
  sha256: string;
  /** The ciphertext's length from the entry's media reference (spec 06 §4). */
  declaredSize: number;
}

export interface BlossomFetchPorts {
  fetch(input: string, init: RequestInit): Promise<Response>;
  /** Monotonic elapsed milliseconds, e.g. performance.now. */
  monotonicNowMs(): number;
  timers: { schedule(ms: number, fn: () => void): () => void };
  /** Must yield a real task, not only a resolved Promise. */
  yieldTask(signal: AbortSignal): Promise<void>;
}
/** Logical completion and physical resource retirement are distinct; neither promise rejects. */
export interface FetchOperation {
  readonly result: Promise<BlobFetchOutcome>;
  readonly settled: Promise<void>;
  cancel(reason?: 'cancelled' | 'closed'): void;
}
