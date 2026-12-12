export type BlobUploadAuthUnavailable =
  | 'cancelled' | 'closed' | 'not-writer' | 'invalid-signal'
  | 'invalid-token' | 'not-blob-attempt' | 'stale-attempt'
  | 'auth-unavailable' | 'unbound-device' | 'not-uploadable' | 'unsupported-server'
  | 'invalid-clock' | 'clock-rollback' | 'authorization-expired'
  | 'signing-failed' | 'storage-error';

/** Device-only, short-lived credential for one actual prepared blob attempt. Never persist or log it. */
export type BlobUploadAuthResult =
  | { kind: 'signed'; eventId: string; eventWire: string; expiresAt: number }
  | { kind: 'unavailable'; reason: BlobUploadAuthUnavailable };

/** Owned local authentication: result may cancel promptly; settled joins the
 * actual writer/read body and signal cleanup. Neither is a publication grant. */
export interface BlobUploadAuthOperation {
  readonly result: Promise<BlobUploadAuthResult>;
  readonly settled: Promise<void>;
}
