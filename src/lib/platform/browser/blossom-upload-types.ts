import type { BlobUploadAuthResult } from '../../core/sync/blob-upload-auth-types';
import type { AttemptOutcome } from '../../core/sync/outbox';

/** Exact owned ciphertext range; no completion token, person, signer, key or store crosses this boundary. */
export interface BlossomUploadInput {
  endpoint: string;
  sha256: string;
  declaredSize: number;
  body: ArrayBuffer;
}

/** The host's request-bound capability supplies fixed signed wire, never a worker-selected template. */
export type BlossomUploadAuthReply = Extract<BlobUploadAuthResult, { kind: 'signed' }> | { kind: 'unavailable' };

export interface BlossomUploadPorts {
  fetch(input: string, init: RequestInit): Promise<Response>;
  /** Integer milliseconds from Date.now; separate from elapsed time. */
  wallNowMs(): number;
  /** Monotonic elapsed milliseconds, e.g. performance.now. */
  monotonicNowMs(): number;
  timers: { schedule(ms: number, fn: () => void): () => void };
  /** Must yield a real task, not only a resolved Promise. Raw work is tracked even if abort is ignored. */
  yieldTask(signal: AbortSignal): Promise<void>;
  /** Current upload job only: no replacement hash, endpoint or template argument. */
  authorize(signal: AbortSignal): Promise<BlossomUploadAuthReply>;
}

/** Logical completion and physical resource retirement are distinct; neither promise rejects. */
export interface UploadOperation {
  readonly result: Promise<AttemptOutcome>;
  readonly settled: Promise<void>;
  cancel(reason?: 'cancelled' | 'closed'): void;
}
