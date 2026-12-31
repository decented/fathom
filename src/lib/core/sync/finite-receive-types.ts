import type { KIND_REMOVAL_NOTICE } from '../events/notice-shape';
import type { ClientOptions,Step,Progress,Refusal } from './negentropy/client';
/** Local finite receive bounds; no remote completeness or consensus-size claim. */
export const FINITE_RECEIVE_MAX_AUTHORS = 2048;
export const FINITE_RECEIVE_MAX_TIERS = 512;
export const FINITE_RECEIVE_MAX_QUERY_BYTES = 262_144;
export const FINITE_RECEIVE_DEFAULT_LIMIT = 128;
export const FINITE_RECEIVE_MAX_ATTEMPTS = 256;
export const FINITE_RECEIVE_MAX_BYTES = 16 * 1024 * 1024;
export const FINITE_RECEIVE_MAX_WIRE_BYTES = 2 * 1024 * 1024;
/** The most counters one question names: no more than a page holds, so its answer is never cut short. */
export const FINITE_RECEIVE_MAX_COUNTERS = 32;
/** A counter as its tag spells it (06 §2). */
export const FINITE_RECEIVE_COUNTER = /^[1-9][0-9]{0,15}$/;
/** Standing subscriptions one pool keeps open: three (facts, this device's wraps, notices of removals) on each of up to four sockets. */
export const LIVE_SUBSCRIPTIONS_MAX = 12;

export interface OpenFiniteFactReceiveOptions {
  relayIndex?: number;
  limit?: number;
  since?: number;
  until?: number;
  ids?: readonly string[];
  /** Only these of the devices this device may ask for (spec 04 §5): it narrows the read, and one that isn't among them refuses it. */
  authors?: readonly string[];
  /** Only the facts with these counters (`#c`, 06 §2): what one device wrote in a second that holds more than a page (spec 05 §6). */
  counters?: readonly number[];
  signal?: AbortSignal;
  /** Explicit fact repair only: relay indices past the configured relays then name the relays a storage change left, in repair for 30 days (spec 05 §1). */
  repair?: true;
}
export interface FiniteFactQuery {
  readonly endpoint: string;
  readonly filter: {
    readonly kinds: readonly [4460];
    readonly authors: readonly string[];
    readonly '#v': readonly string[];
    readonly '#c'?: readonly string[];
    readonly ids?: readonly string[];
    readonly limit: number;
    readonly since?: number;
    readonly until?: number;
  };
}
/** Spec 05 §6: gift wraps addressed to this device, read on its device-authenticated connection. Identity-addressed wraps
 * (`#p:[person]` on separate unauthenticated connections) and opening wraps are task 5's; this filter is device-only. */
export interface DeviceWrapFilter {
  readonly kinds: readonly [1059];
  readonly '#p': readonly [string];
  readonly limit: number;
  readonly since?: number;
  readonly until?: number;
}
/** Spec 05 §6 identity inbox: gift wraps addressed to a person's identity, read only on the unauthenticated identity connection. The same shape as a device-wrap
 * filter, plus the ids a windowless Negentropy comparison found missing (at most `IDENTITY_WRAP_MAX_IDS` a request); `ids` is accepted on the identity read only. */
export interface IdentityWrapFilter extends DeviceWrapFilter { readonly ids?: readonly string[] }
export const IDENTITY_WRAP_MAX_IDS = 128;
/** Spec 02 §3 (M4 task 6): a new device in camera set-up reads the facts its install needs by id alone, the ids its setup data names, on its device-authenticated
 * connection. 1 to `FACT_IDS_MAX` distinct ids a request, `limit` no more than the ids named. */
export interface FactIdsFilter { readonly kinds: readonly [4460]; readonly ids: readonly string[]; readonly limit: number; readonly since?: undefined; readonly until?: undefined }
export const FACT_IDS_MAX = 256;
/** Spec 05 §6: the notices of removals (4470, 02 §4) of the devices named, on the device-authenticated connection. By author alone, since a notice has no tags. */
export interface NoticeFilter { readonly kinds: readonly [typeof KIND_REMOVAL_NOTICE]; readonly authors: readonly string[]; readonly limit: number; readonly since?: number; readonly until?: number }
/** The closed sync filters (spec 05 §6): family facts by author and tier, notices of removals by author, gift wraps (this device's, or the person's identity's on the identity connection), or a
 * set-up's facts by id. */
export type SyncFilter = FiniteFactQuery['filter'] | IdentityWrapFilter | FactIdsFilter | NoticeFilter;
export interface SyncQuery { readonly endpoint: string; readonly filter: SyncFilter }
export const isDeviceWrapFilter = (filter: SyncFilter): filter is IdentityWrapFilter => filter.kinds[0] === 1059;
export const isNoticeFilter = (filter: SyncFilter): filter is NoticeFilter => filter.kinds[0] === 4470;
export const isFactIdsFilter = (filter: SyncFilter): filter is FactIdsFilter => filter.kinds[0] === 4460 && !Object.hasOwn(filter, 'authors');
export interface FiniteFactReceiveProgress {
  readonly attempted: number;
  readonly attemptedBytes: number;
  /** Ordinary pipeline admission; not confirmed fold or a remote receipt. */
  readonly admitted: number;
  readonly dropped: number;
}
export type FiniteFactReceiveRefusal =
  | 'invalid-options' | 'closed' | 'not-writer' | 'no-family' | 'not-member'
  | 'not-mode2' | 'invalid-relay-config' | 'no-relays' | 'ambiguous-policy'
  | 'scope-too-large' | 'nothing-to-query' | 'busy' | 'cancelled' | 'stale-scope' | 'budget-exhausted'
  | 'invalid-input' | 'storage-error';
export type FiniteFactIngressResult =
  | { kind: 'processed'; admitted: 0 | 1; dropped: 0 | 1; scope: 'live' | 'changed' | 'exhausted'; progress: FiniteFactReceiveProgress }
  | { kind: 'refused'; reason: FiniteFactReceiveRefusal; progress: FiniteFactReceiveProgress };
export interface FiniteFactReceive {
  readonly query: FiniteFactQuery;
  /** Owned native signal; revoked before external callbacks, with a fixed FiniteFactReceiveRefusal reason. */
  readonly signal: AbortSignal;
  ingest(wire: string): Promise<FiniteFactIngressResult>;
  /** An authorized local cut with an erasure fence; later networking still needs disclosure policy. */
  inventory(options?: FactInventoryOptions): Promise<FactInventoryResult>;
  /** Local engine only; actual outbound metadata disclosure needs a separate grant. */
  reconcile(options?: FactReconciliationOptions): Promise<FactReconciliationResult>;
  /** Local candidate-ID conjunction bound to an already captured private cut.
   * This adds no transport, metadata disclosure or payload-fetch permission. */
  select(ids: readonly string[]): Promise<FactCandidateSelectionResult>;
  /** Spec 05 §6 (M4 task 12c): give up the Core's one finite receive while this operation waits on the network, keeping its policy and inventory
   * fence (a reconciliation engine, or a selection, stays usable; nothing ingests). False when it cannot park (stopped, mid-ingest, or another is
   * parked): it then keeps the admission. */
  park(): boolean;
  /** Take the admission back before ingesting again: 'busy' while another holder has it (wait and retry), the stop reason once stopped. */
  resume(): Promise<FiniteFactResumeResult>;
  cancel(): void;
}
export type FiniteFactResumeResult = { kind: 'ready' } | { kind: 'refused'; reason: FiniteFactReceiveRefusal };
export interface FactCandidateSelectionOperation {
  readonly query: FiniteFactQuery;
  readonly signal: AbortSignal;
  /** Actual startup and admitted Core ingress, including queued native work. */
  readonly settled: Promise<void>;
  ingest(wire: string): Promise<FiniteFactIngressResult>;
  cancel(): void;
}
export type FactCandidateSelectionResult =
  | { kind: 'ready'; operation: FactCandidateSelectionOperation }
  | { kind: 'refused'; reason: FiniteFactReceiveRefusal };
export interface FactInventoryOptions { maxItems?: number }
export interface FactInventoryPoint { readonly createdAt: number; readonly id: string }
export interface FiniteFactScope {
  readonly endpoint: string;
  readonly filter: Omit<FiniteFactQuery['filter'], 'limit'>;
}
/** Spec 05 §6 identity inbox: a windowless Negentropy comparison of the gift wraps addressed to a person's identity (no `since`, `until` or `limit`), run only on the
 * unauthenticated identity connection, never with AUTH. */
export interface IdentityWrapScope {
  readonly endpoint: string;
  readonly filter: { readonly kinds: readonly [1059]; readonly '#p': readonly [string] };
}
export interface FactInventorySnapshot {
  /** Retires on operation retirement or Core event-erasure dispatch; grants no disclosure permission. */
  readonly signal: AbortSignal;
  readonly scope: FiniteFactScope;
  readonly points: readonly FactInventoryPoint[];
  readonly revision: number;
}
export type FactInventoryResult =
  | { kind: 'ready'; inventory: FactInventorySnapshot }
  | { kind: 'refused'; reason: FiniteFactReceiveRefusal };
export type OpenFiniteFactReceiveResult =
  | { kind: 'ready'; operation: FiniteFactReceive }
  | { kind: 'refused'; reason: FiniteFactReceiveRefusal };

export type FactReconciliationOptions=ClientOptions;
export type FactReconciliationRefusal=FiniteFactReceiveRefusal|Refusal;
export type FactReconciliationStep=Exclude<Step,{kind:'refused'}>|Readonly<{kind:'refused';reason:FactReconciliationRefusal;progress:Progress}>;
export interface FactReconciliationOperation {
  readonly scope:FiniteFactScope;
  readonly revision:number;
  /** Owned local initial bytes, not an outbound disclosure grant. */
  readonly initial:Uint8Array;
  readonly signal:AbortSignal;
  /** Joins actual capture and surrounding invocations; cancellation alone is not settlement. */
  readonly settled:Promise<void>;
  exchange(frame:Uint8Array):FactReconciliationStep;
  cancel():void;
}
export type FactReconciliationResult={kind:'ready';operation:FactReconciliationOperation}|{kind:'refused';reason:FactReconciliationRefusal}|Extract<Step,{kind:'bounded'}>;
