import type { RecordFanoutRefusal } from './record-fanout-types';

/** Private proof prerequisite. No result is a publication capability. */
export interface InspectRecordPublicationOptions {
  expectedRecord: string;
  wrapId: string;
  /** Exact normalized configured relay identity; aliases are not selectors. */
  endpoint: string;
  signal?: AbortSignal;
}

export type RecordPublicationRefusal = RecordFanoutRefusal
  | 'authority-unavailable' | 'unsupported-purpose' | 'recipient-not-ready' | 'invalid-configuration'
  /** An epoch wrap's proof is held by what this device has not caught up with (04 §6, 02 §3): nothing is wrong with the wrap. */
  | 'state-not-ready'
  /** This device holds more than an epoch wrap's proof takes in: no epoch wrap can be proved here until it holds less. */
  | 'scope-too-large'
  /** Never this wrap's to publish again: staged for an older record version, a re-root's root a later one replaced, or a re-root wrap whose recipient is gone for
   * good. `retireSuperseded` drops its queue row. */
  | 'superseded';

export type InspectRecordPublicationResult =
  | { kind: 'current-record-evidence'; dispatch: 'blocked'; purpose: 'family-record'; recordId: string;
      wrapId: string; wire: string; endpoint: string; configurationRevision: string; keyAccessRevision: string;
      transportRole: 'identity' | 'device'; recipient: string; senderBinding: string; recipientBinding: string | null }
  | { kind: 'refused'; reason: RecordPublicationRefusal };

/** Independent owner-family proof; the caller cannot select a role or inventory. */
export type InspectEpochPublicationOptions = InspectRecordPublicationOptions;
export type InspectEpochPublicationResult =
  | Omit<Extract<InspectRecordPublicationResult, { kind: 'current-record-evidence' }>, 'kind' | 'purpose' | 'transportRole' | 'recipientBinding'>
    & { kind: 'current-epoch-evidence'; purpose: 'owner-family-epochs'; transportRole: 'device'; recipientBinding: string;
        inventoryDigest: string; chunkIndex: number; epochs: readonly string[]; vaultId: string; tierId: string;
        /** Complete physical trial inputs, rechecked as typed barriers before receipt commit. */
        sourceEvents: readonly string[] }
  | { kind: 'refused'; reason: RecordPublicationRefusal };
/** A re-root wrap this device stored (identity root lock, device root delivery or root hello, spec 04 §6, 06 §5 (c)); its sealed local origin names the role. */
export type InspectRerootPublicationResult =
  | Omit<Extract<InspectRecordPublicationResult, { kind: 'current-record-evidence' }>, 'kind' | 'purpose'> & { kind: 'current-reroot-evidence'; purpose: 're-root' }
  | { kind: 'refused'; reason: RecordPublicationRefusal };
/** A `devices` hello this device stored (spec 06 §5 (d), M4 task 11b), to the managing guardian's identity; its sealed local origin names the added device. */
export type InspectHelloPublicationResult =
  | Omit<Extract<InspectRecordPublicationResult, { kind: 'current-record-evidence' }>, 'kind' | 'purpose' | 'transportRole' | 'recipientBinding'>
    & { kind: 'current-hello-evidence'; purpose: 'devices-hello'; transportRole: 'identity'; recipientBinding: null }
  | { kind: 'refused'; reason: RecordPublicationRefusal };
/** Bounded farewell proof copies of accepted signed settings, on the recipient's actual channel. */
export type InspectHistoryPublicationResult =
  | Omit<Extract<InspectRecordPublicationResult, { kind: 'current-record-evidence' }>, 'kind' | 'purpose'>
    & { kind: 'current-history-evidence'; purpose: 'record-history'; sourceEvents: readonly string[] }
  | { kind: 'refused'; reason: RecordPublicationRefusal };
export type CurrentPublicationEvidence = Exclude<InspectRecordPublicationResult | InspectEpochPublicationResult | InspectRerootPublicationResult | InspectHelloPublicationResult | InspectHistoryPublicationResult, { kind: 'refused' }>;
export type PublicationPurpose = CurrentPublicationEvidence['purpose'];

/** `wrapPublication().retireSuperseded` (M4 task 5): drops the queue rows and sealed origins of this device's staged wraps proven superseded. */
export interface RetireSupersededOptions { expectedRecord: string }
export type RetireSupersededResult = { kind: 'retired'; count: number }
  | { kind: 'refused'; reason: 'invalid-options' | 'not-writer' | 'stale-record' | 'storage-error' };
