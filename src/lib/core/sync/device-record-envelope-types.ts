export interface AcceptDeviceRecordEnvelopeOptions { expectedRecord: string; signal?: AbortSignal }
export type DeviceRecordEnvelopeRefusal =
  | 'invalid-options' | 'invalid-envelope' | 'unsupported-inner' | 'not-addressed-to-device' | 'invalid-local-state'
  | 'no-family' | 'not-member' | 'not-writer' | 'closed' | 'busy' | 'cancelled' | 'stale-record' | 'barred' | 'scope-too-large' | 'storage-error';
export type AcceptDeviceRecordEnvelopeResult =
  | { kind: 'accepted'; change: 'advanced' | 'tie-replaced'; recordId: string }
  | { kind: 'unchanged' }
  | { kind: 'held'; reason: 'missing-record' | 'newer-format' | 'conflicting-history' }
  | { kind: 'refused'; reason: DeviceRecordEnvelopeRefusal };
