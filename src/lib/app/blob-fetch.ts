import type { AttemptOutcome } from '../core/sync/outbox';

// Spec 05 §6 (M4 task 8): reading a blob a received entry names from a configured media server. The transport (a view on the shared sync Worker) does the
// `GET /<sha256>` and checks the hash; the Runtime hands the bytes to the Core (`receiveBlobs`), which checks it again and applies the deletion barrier.

/** The exact ciphertext (its hash checked), or why not. A server that does not hold the blob answers with a refusal, not an error. */
export type BlobFetchOutcome = { kind: 'fetched'; body: ArrayBuffer } | Exclude<AttemptOutcome, { kind: 'accepted' }>;
export interface BlobFetchInput {
  endpoint: { id: string; url: string };
  sha256: string;
  /** The ciphertext's length from the entry's media reference (spec 06 §4). */
  declaredSize: number;
}
/** One retrieval at a time pool-wide, apart from uploads. */
export interface BlobFetchTransport {
  fetchBlob(input: BlobFetchInput, signal: AbortSignal): Promise<BlobFetchOutcome>;
}
