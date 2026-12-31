export interface AcceptDeviceEpochEnvelopeOptions {
  readonly expectedRecord: string;
  readonly signal?: AbortSignal;
}
export type DeviceEpochEnvelopeRefusal =
  | 'invalid-options' | 'invalid-envelope' | 'not-addressed-to-device' | 'unsupported-inner' | 'unsupported-scope'
  | 'recipient-not-bound' | 'sender-not-bound' | 'key-conflict' | 'invalid-local-state' | 'scope-too-large' | 'barred'
  /** This device's own store or key state is past what a proof takes in: no delivery can be judged here until it holds less. `scope-too-large` is about the delivery itself. */
  | 'store-too-large'
  | 'no-family' | 'not-member' | 'not-writer' | 'stale-record' | 'busy' | 'cancelled' | 'closed' | 'storage-error'
  /** This device is marked signer-only (02 §3): it keeps no tier key, so the delivery is discarded, never kept for a retry. */
  | 'signer-only';
export type AcceptDeviceEpochEnvelopeResult =
  | { kind: 'accepted'; added: number; refold: 'ready' | 'pending' }
  | { kind: 'held'; reason: 'missing-proof' | 'missing-record' | 'key-conflict' | 'sender-removed' }
  | { kind: 'uncertain'; reason: 'installation' }
  | { kind: 'refused'; reason: DeviceEpochEnvelopeRefusal };
