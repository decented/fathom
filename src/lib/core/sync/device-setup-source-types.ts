import type { DeviceSetupCeremonyHandle } from './device-setup-source-leases';
export type { DeviceSetupCeremonyHandle, DeviceSetupCandidateHandle } from './device-setup-source-leases';

export interface IssueDeviceSetupSourceOptions { readonly signal?: AbortSignal }
export type DeviceSetupSourceRefusal = 'busy' | 'closed' | 'not-writer' | 'no-family' | 'cancelled' | 'stale-scope'
  | 'invalid-options' | 'invalid-local-state' | 'clock-rollback' | 'scope-too-large' | 'capacity' | 'state-not-ready'
  | 'sender-not-bound' | 'not-member' | 'no-root' | 'key-conflict' | 'storage-error' | 'invalid-message' | 'competing-hello' | 'known-device'
  /** A device removal (a re-root) is still being sent to the relays; set-up waits for it (02 §3, 05 §5). */
  | 'removal-pending'
  /** This device holds an erasure barrier (05 §7), and the deletion history can't be sent to a new device yet: it refuses to issue and to confirm until it can (02 §3). */
  | 'unsupported-history'
  /** A wrap from a device of the family, or a record from a guardian, has not been read here and may carry knowledge the new device needs (02 §3). */
  | 'unread-wrap'
  /** The desktop app's keychain did not answer while the key proofs ran (02 §3, 14 §5): unlocking it and trying again can help. */
  | 'keychain';
export interface IssuedDeviceSetupSource {
  readonly kind: 'issued'; readonly ceremony: DeviceSetupCeremonyHandle; readonly qr: string;
  readonly expiresAt: number; readonly signal: AbortSignal;
}
export type IssueDeviceSetupSourceResult = IssuedDeviceSetupSource | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };
export interface DeviceSetupSourceCandidateView {
  readonly kind: 'candidate'; readonly ceremony: DeviceSetupCeremonyHandle;
  readonly candidate: import('./device-setup-source-leases').DeviceSetupCandidateHandle;
  readonly words: readonly [string, string, string, string]; readonly expiresAt: number; readonly signal: AbortSignal;
}
export type AcceptDeviceSetupSourceHelloOptions = IssueDeviceSetupSourceOptions;
export type AcceptDeviceSetupSourceHelloResult = DeviceSetupSourceCandidateView | { readonly kind: 'ignored' }
  | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };
export type DeviceSetupSourceExposed = IssuedDeviceSetupSource | DeviceSetupSourceCandidateView;
/** Whether a code would be refused, found out before one is asked for. `unproved`: the vaults whose settings this device has to write once more first. `leavesOut`: the new device won't get everything at once. */
export type CheckDeviceSetupSourceResult = { readonly kind: 'checked'; readonly unproved: readonly string[]; readonly leavesOut: boolean }
  /** `removed`: the device whose removal the new one couldn't know of, where that is the reason. */ | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal; readonly removed?: string };
export type DeviceSetupSourceResult = CheckDeviceSetupSourceResult | IssueDeviceSetupSourceResult | AcceptDeviceSetupSourceHelloResult | CancelDeviceSetupSourceResult | ConfirmDeviceSetupSourceResult | StageDeviceSetupSourceResult | InspectDeviceSetupSourcePreparationsResult | ReadDeviceSetupSourcePacketResult;

export type CancelDeviceSetupSourceOptions = IssueDeviceSetupSourceOptions;
export type CancelDeviceSetupSourceResult = { readonly kind: 'cancelled' } | { readonly kind: 'ignored' }
  | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };

export type ConfirmDeviceSetupSourceOptions = IssueDeviceSetupSourceOptions;
export type KnownDeviceSetupSourceBound = import('./device-setup-source-confirm').KnownDeviceSetupSourceBound;
export type ConfirmDeviceSetupSourceResult = KnownDeviceSetupSourceBound | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };

export interface StageDeviceSetupSourceOptions extends IssueDeviceSetupSourceOptions { readonly maxWraps?: number }
export type KnownDeviceSetupSourceStaged = import('./device-setup-source-stage').KnownDeviceSetupSourceStaged;
export type KnownDeviceSetupSourceDurable = KnownDeviceSetupSourceBound | KnownDeviceSetupSourceStaged;
export type StageDeviceSetupSourceResult = KnownDeviceSetupSourceStaged | { readonly kind: 'ignored' }
  | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };

/** Selection data only. A displayed reference is never a staging or writer grant. */
export interface DeviceSetupSourcePreparation { readonly fact: string; readonly device: string }
export type InspectDeviceSetupSourcePreparationsResult = { readonly kind: 'preparations'; readonly items: readonly DeviceSetupSourcePreparation[] }
  | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };

/** Bounded ciphertext data only; no delivery/readiness or durable staging credit. */
export type DeviceSetupSourcePacket = import('./device-setup-source-packet').DeviceSetupSourcePacket;
export type ReadDeviceSetupSourcePacketResult = DeviceSetupSourcePacket | { readonly kind: 'ignored' }
  | { readonly kind: 'refused'; readonly reason: DeviceSetupSourceRefusal };
