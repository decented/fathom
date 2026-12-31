import type { RelayPublicationOutcome } from './relay-protocol';
import type { RecordPublicationRefusal } from './record-publication-types';

declare const recordPublicationToken: unique symbol;
/** Identity in one actual owner; neither a string nor object shape is authority. */
export interface RecordPublicationToken { readonly [recordPublicationToken]: true }
export type RecordRelayOutcome = RelayPublicationOutcome | { kind: 'unavailable'; reason: 'authentication-required' };
export interface RecordRelayInput { readonly endpoint: string; readonly eventId: string; readonly eventWire: string }
/** Trusted host owns the real provider terminal, separately from logical result. */
export interface OwnedRecordRelayPublication { readonly result: Promise<RecordRelayOutcome>; readonly settled: Promise<void> }
export interface RecordPublicationRelay {
  send(input: RecordRelayInput, signal: AbortSignal): OwnedRecordRelayPublication;
  publishIdentity(input: RecordRelayInput, signal: AbortSignal): OwnedRecordRelayPublication;
}
export type RecordCapabilityRefusal = RecordPublicationRefusal | 'invalid-token' | 'stale-capability' | 'attempt-limit' | 'attempt-in-flight'
  | 'retry-not-due' | 'already-accepted' | 'invalid-clock' | 'transport-unavailable' | 'retirement-failed';
export type PrepareRecordPublicationResult = { kind: 'ready'; token: RecordPublicationToken; /** The key it is addressed to, as proved. */ recipient: string } | { kind: 'refused'; reason: RecordCapabilityRefusal };
export type RecordPublicationResult = { kind: 'completed'; outcome: RecordRelayOutcome; receipt: 'applied' | 'ignored' | 'storage-error' }
  | { kind: 'unavailable'; reason: RecordCapabilityRefusal };
export interface RecordPublicationOperation { readonly result: Promise<RecordPublicationResult>; readonly settled: Promise<void> }
