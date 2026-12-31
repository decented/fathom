import type { Storage } from '../family/record';
import { outboxKeyOf, type OutboxRow } from '../store/store';

export type QueueKey = Pick<OutboxRow, 'type' | 'ref'>;
export type EndpointReceipt = OutboxRow['relays'][string];
export interface EndpointTarget { id: string; url: string; aliases: readonly string[] }
export interface EndpointProblem { role: 'relay' | 'media'; raw: string; reason: string }
export interface NormalizedEndpoints {
  mode: 1 | 2 | 3;
  relays: readonly EndpointTarget[];
  media: readonly EndpointTarget[];
  invalid: readonly EndpointProblem[];
}
/** Browser composition injects WHATWG URL handling; no URL globals in core. */
export interface EndpointCodec {
  normalize(storage: Storage): NormalizedEndpoints;
  /** Optional BUD11 scope for an exact canonical HTTPS origin; unsupported hosts return null. */
  mediaAuthHost?(canonicalOrigin: string): string | null;
}
/** A record version that changed `storage`, and the relays it left (ids into `OutboxConfiguration.previous`); spec 05 §1. */
export interface StorageTransitionTargets { record: string; relays: readonly string[] }
export interface OutboxConfiguration extends NormalizedEndpoints {
  revision: string;
  /**
   * Relays a storage change left in the last 30 days and the family no longer uses (spec 05 §1: "the old ones stay in repair for 30 days"). They are never live,
   * catch-up or ordinary publication targets: only the record version that made the change (and its envelopes) is published to them, and fact repair visits them.
   */
  previous?: readonly EndpointTarget[];
  /** Which record versions left which of `previous` (spec 05 §1: "A record version that changes `storage` is published to the old and the new relays"). */
  transitions?: readonly StorageTransitionTargets[];
  /**
   * spec 05 §1, 2 -> 1 (M4 task 11b): the accepted record has just switched back to mode 1 and this device switched it. Only that record version (its `family` fact
   * and its envelopes) is published, to the relays it left (`previous`, `transitions`); nothing else is sent, and `relays`/`media` stay empty.
   */
  farewell?: true;
}

export { farewellRecord } from '../family/record';

/** Whether `endpoint` is one of the relays a storage change left, still in repair (spec 05 §1). */
export function previousRelay(configuration: Pick<OutboxConfiguration, 'previous'>, endpoint: string): EndpointTarget | null {
  return configuration.previous?.find((target) => target.id === endpoint && target.url === endpoint) ?? null;
}

/** The previous relays the record version `record` is also published to (spec 05 §1); empty for any other record. */
export function transitionTargets(configuration: Pick<OutboxConfiguration, 'previous' | 'transitions'>, record: string): EndpointTarget[] {
  const ids = new Set(configuration.transitions?.filter((value) => value.record === record).flatMap((value) => value.relays) ?? []);
  return (configuration.previous ?? []).filter((target) => ids.has(target.id));
}

/** The previous relays a copy of the record version `record` is also published to (spec 05 §1): those that version or a later one left. A phone that lacks the version still reads there, and takes a later one only after it. */
export function recordTransitionTargets(configuration: Pick<OutboxConfiguration, 'previous' | 'transitions'>, records: readonly { eventId: string }[], record: string): EndpointTarget[] {
  const at = records.findIndex((value) => value.eventId === record), from = new Set(at < 0 ? [record] : records.slice(at).map((value) => value.eventId));
  const ids = new Set(configuration.transitions?.filter((value) => from.has(value.record)).flatMap((value) => value.relays) ?? []);
  return (configuration.previous ?? []).filter((target) => ids.has(target.id));
}
export type SourceEligibility =
  | { kind: 'fact'; proof: 'folded' | 'valid-pending' }
  /** This device's own notice of a removal (02 §4). It names no media, and waits for nothing. */
  | { kind: 'notice' }
  | { kind: 'blocked'; reason: string };
export type MediaAvailability =
  /** The family has nowhere to upload it: an entry that names it never waits, whether or not this device holds the bytes (spec 05 §5). */
  | { kind: 'device-only'; reason: 'no-media-servers' | 'child-media-declined'; localBytes: boolean }
  | { kind: 'uploadable'; localBytes: boolean; accepted: readonly string[] }
  | { kind: 'blocked'; reason: string };
export interface PlanRow {
  row: Readonly<OutboxRow>;
  source: SourceEligibility;
  /** Every recomputed signed-content dependency, unioned with persisted needs. */
  dependencies: ReadonlyMap<string, MediaAvailability>;
  media?: MediaAvailability;
  /** Event rows only: relays a storage change left that this row also goes to (the record version that made the change, spec 05 §1). Never counted for quorum. */
  extra?: readonly EndpointTarget[];
  /**
   * Event rows only (spec 05 §5, M4 task 12a): the relays this event is too large for, by a size refusal on this row or because the relay refused an event at
   * least this large before. A refusal for good: never sent there again (a later relay-list change is what can help), and it counts as a refusal for quorum.
   */
  tooLarge?: readonly string[];
}
export interface TrustedOutboxSnapshot { revision: string; configuration: OutboxConfiguration; rows: readonly PlanRow[] }
export interface QueueOrder { createdAt: number; type: 'event' | 'blob'; ref: string; endpoint: string }
export interface FairCursors { event: QueueOrder | null; blob: QueueOrder | null }
export interface ReservedAttempt { key: QueueKey; endpoint: string }
export interface DispatchCandidate extends ReservedAttempt { order: QueueOrder }
export interface OutboxPlanInput {
  nowSec: number; snapshot: TrustedOutboxSnapshot; active: boolean;
  reserved: readonly ReservedAttempt[]; cursors: FairCursors;
  /** Temporarily ineligible at this metadata revision; does not reserve its endpoint. */
  deferred?: readonly ReservedAttempt[];
  /** Available capacities, after existing reservations. Hard caps remain four and one. */
  limits?: { eventSlots: number; blobSlots: number; maxDispatch: number };
}
export interface QueueStatus {
  key: QueueKey; accepted: number; targets: number; sent: boolean; complete: boolean; allRefused: boolean; blocked?: string;
  /** Spec 05 §5: the current relays that refused this event for its size; `oversized` when too few of the rest remain for quorum, so it stays queued. */
  tooLarge?: readonly string[]; oversized?: boolean;
}
export interface OutboxPlan {
  dispatch: DispatchCandidate[]; cursors: FairCursors; nextAt: number | null;
  waitingFor: ('capacity' | 'change' | 'configuration' | 'foreground')[];
  rows: QueueStatus[];
  /** Every relay some event is due on now, whatever the capacity: `dispatch` names at most four. In flight (reserved) attempts are not in it. */
  eventsDue: string[];
}
/** The status in the fixed note of an upload a media server refused, or null (spec 05: no server text enters a note). */
export function uploadRefusalStatus(note: unknown): number | null {
  const code = typeof note === 'string' ? /^Upload refused \(HTTP ([1-5]\d{2})\)$/.exec(note)?.[1] : undefined;
  return code === undefined ? null : Number(code);
}
export type AttemptErrorCode = 'timeout' | 'connection' | 'protocol' | 'upload-slot-busy' | 'upload-response-invalid';
/** The upload-only codes are local diagnostics. Other lanes accept the original codes. */
export function isAttemptErrorCode(value: unknown, allowUpload = false): value is AttemptErrorCode {
  return value === 'timeout' || value === 'connection' || value === 'protocol'
    || allowUpload && (value === 'upload-slot-busy' || value === 'upload-response-invalid');
}
export type AttemptOutcome =
  | { kind: 'accepted' }
  | { kind: 'refused'; note: string }
  | { kind: 'error'; code: AttemptErrorCode }
  | { kind: 'unavailable'; reason: 'offline' | 'cancelled' | 'closed' | 'signer-unreachable' | 'authorization-unavailable' };
export type RetryAction = { kind: 'result'; outcome: AttemptOutcome; nowSec: number } | { kind: 'reset'; nowSec: number };
export interface AttemptToken { readonly id: string }
export type OutboxPayload = { kind: 'event'; eventId: string; wire: string } | { kind: 'blob'; sha256: string; bytes: Uint8Array };
export interface PreparedAttempt {
  token: AttemptToken; key: QueueKey; endpoint: EndpointTarget; configurationRevision: string; payload: OutboxPayload;
}
export interface OutboxSessionPort {
  read(): Promise<TrustedOutboxSnapshot>;
  prepare(candidate: DispatchCandidate, configurationRevision: string): Promise<
    { kind: 'ready'; attempt: PreparedAttempt } | { kind: 'stale' | 'closed' } | { kind: 'blocked'; reason: string }>;
  complete(token: AttemptToken, result: AttemptOutcome): Promise<{ kind: 'applied' | 'ignored' | 'closed' | 'storage-error' }>;
  /** `connected`: a fresh socket to `endpoint` supersedes the attempts there, except `keep`, the attempt that rides that socket (it named it): its answer
   * is about the new socket and is still recorded (spec 05 §5: a close mark on it must not be lost to its own socket's notice).
   * `foreground`: `generation` counts up over the session's whole life, whichever driver asks; one already seen does nothing.
   * `manual` (Sync now): sends in flight go on. A wait a relay asked for (NIP-01 `rate-limited:`) stands over `manual` and `connected`; only `foreground` ends it. */
  reset(input: { kind: 'foreground'; generation: number } | { kind: 'manual' } | { kind: 'connected'; endpoint: string; connectionId: string; keep?: AttemptToken }): Promise<void>;
  release(token: AttemptToken): void;
  invalidate(): void;
  subscribe(fn: () => void): () => void;
}

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
export function compareQueueOrder(a: QueueOrder, b: QueueOrder): number {
  return a.createdAt - b.createdAt || compare(a.type, b.type) || compare(a.ref, b.ref) || compare(a.endpoint, b.endpoint);
}
export const attemptKeyOf = (attempt: ReservedAttempt): string => JSON.stringify([attempt.key.type, attempt.key.ref, attempt.endpoint]);
const pending = (): EndpointReceipt => ({ state: 'pending', attempts: 0, nextAt: null });
function validReceipt(value: EndpointReceipt | undefined): value is EndpointReceipt {
  return value !== undefined && ['pending', 'ok', 'refused'].includes(value.state) && Number.isSafeInteger(value.attempts) && value.attempts >= 0
    && (value.nextAt === null || Number.isFinite(value.nextAt)) && (value.note === undefined || typeof value.note === 'string');
}
const receipt = (value: EndpointReceipt | undefined): EndpointReceipt => validReceipt(value) ? { ...value } : pending();
const note = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240);

/** Quorum requires at least one distinct current target; removed/aliased targets cannot inflate it. */
export function outboxQuorum(receipts: Readonly<Record<string, EndpointReceipt>>, current: readonly string[]): Omit<QueueStatus, 'key' | 'blocked'> {
  const targets = [...new Set(current)];
  const accepted = targets.filter((target) => receipt(receipts[target]).state === 'ok').length;
  return { accepted, targets: targets.length, sent: targets.length > 0 && accepted >= Math.min(2, targets.length), complete: targets.length > 0 && accepted === targets.length,
    allRefused: targets.length > 0 && targets.every((target) => receipt(receipts[target]).state === 'refused') };
}
/** Real failures only: 5,10,20,40,80,160,320,600 seconds; accepted receipts are sticky. */
export function reduceEndpoint(value: EndpointReceipt | undefined, action: RetryAction): EndpointReceipt {
  if (!Number.isFinite(action.nowSec)) throw new RangeError('Invalid outbox time');
  const current = receipt(value);
  if (current.state === 'ok') return current;
  if (action.kind === 'reset') return { ...current, attempts: 0, nextAt: action.nowSec };
  const result = action.outcome;
  if (result.kind === 'unavailable') return current;
  if (result.kind === 'accepted') return { state: 'ok', attempts: 0, nextAt: null };
  const attempts = Math.min(Number.MAX_SAFE_INTEGER, current.attempts + 1);
  const delay = Math.min(600, 5 * 2 ** Math.min(7, attempts - 1));
  // A refusal is remembered over later network errors, except a wait the relay asked for (`rate-limited:`): that one is over, and the note is what a reset reads to keep it (spec 05 §5).
  const kept = current.state === 'refused' && current.note?.startsWith('rate-limited:') !== true;
  return { state: result.kind === 'refused' ? 'refused' : current.state, attempts, nextAt: action.nowSec + delay,
    note: result.kind === 'refused' ? note(result.note) : kept ? current.note ?? 'refused' : result.code };
}

function mediaReady(media: MediaAvailability | undefined, targets: readonly EndpointTarget[]): boolean {
  if (!media || media.kind === 'blocked') return false;
  if (media.kind === 'device-only') return media.reason !== 'no-media-servers' || targets.length === 0;
  const accepted = new Set(media.accepted);
  return targets.length > 0 && targets.filter((target) => accepted.has(target.id)).length >= Math.min(2, targets.length);
}
function sourceAllowed(source: SourceEligibility): boolean {
  // Only facts and notices of removals. A gift wrap is never sent by this generic lane: the publish lane's wrap half proves and sends it through the role-aware capability (spec 05 §5).
  return source.kind === 'notice' || source.kind === 'fact' && ['folded', 'valid-pending'].includes(source.proof);
}

/** Metadata-only selection. Per-lane cyclic cursors avoid a permanently failing oldest item pinning dispatch. */
export function planOutbox(input: OutboxPlanInput): OutboxPlan {
  if (!Number.isFinite(input.nowSec)) throw new RangeError('Invalid outbox time');
  const { configuration, rows } = input.snapshot;
  const result: OutboxPlan = { dispatch: [], cursors: { ...input.cursors }, nextAt: null, waitingFor: [], rows: [], eventsDue: [] };
  const waiting = new Set<OutboxPlan['waitingFor'][number]>();
  const targets = { event: [...new Map(configuration.relays.map((target) => [target.id, target])).values()], blob: [...new Map(configuration.media.map((target) => [target.id, target])).values()] };
  const blockedLane = { event: configuration.invalid.some((issue) => issue.role === 'relay'), blob: configuration.invalid.some((issue) => issue.role === 'media') };
  const due: { event: DispatchCandidate[]; blob: DispatchCandidate[] } = { event: [], blob: [] };
  const reserved = new Set(input.reserved.map(attemptKeyOf));
  const deferred = new Set((input.deferred ?? []).map(attemptKeyOf));
  const busyEndpoints = new Set(input.reserved.map((attempt) => `${attempt.key.type}:${attempt.endpoint}`));
  for (const planned of rows) {
    const row = planned.row, key: QueueKey = { type: row.type, ref: row.ref };
    // spec 05 §1: the record version that changed storage also goes to the relays it left; they never count towards its quorum.
    const extra = row.type === 'event' ? (planned.extra ?? []).filter((target) => !targets.event.some((value) => value.id === target.id)) : [];
    const endpoints = [...targets[row.type], ...extra];
    const status: QueueStatus = { key, ...outboxQuorum(row.relays, targets[row.type].map((target) => target.id)) };
    const tooLarge = row.type === 'event' ? new Set(planned.tooLarge ?? []) : new Set<string>();
    const current = targets.event.map((target) => target.id), refusing = current.filter((id) => tooLarge.has(id));
    if (refusing.length) {
      // spec 05 §5: a too-large refusal counts as a refusal; the row reaches quorum only through the relays that can take it. One by a relay the family left says nothing here.
      status.tooLarge = refusing;
      status.allRefused = current.length > 0 && current.every((id) => tooLarge.has(id) || receipt(row.relays[id]).state === 'refused');
      status.oversized = !status.sent && current.length - refusing.length < Math.min(2, current.length);
    }
    result.rows.push(status);
    if (row.id !== outboxKeyOf(key) || !/^[0-9a-f]{64}$/.test(row.ref)) status.blocked = 'invalid-queue-key';
    else if (configuration.mode !== 2 && !(configuration.farewell && extra.length > 0)) status.blocked = configuration.mode === 1 ? 'device-only-mode' : 'unsupported-mode';
    else if (blockedLane[row.type] || row.type === 'event' && row.needs?.length && blockedLane.blob) status.blocked = 'invalid-configuration';
    else if (!sourceAllowed(planned.source)) status.blocked = planned.source.kind === 'blocked' ? planned.source.reason : 'not-publishable';
    else if (row.type === 'event' && !status.complete) {
      const hashes = new Set([...(row.needs ?? []), ...planned.dependencies.keys()]);
      if (hashes.size > 0 && blockedLane.blob) status.blocked = 'invalid-configuration';
      else if ([...hashes].some((hash) => !mediaReady(planned.dependencies.get(hash), targets.blob))) status.blocked = 'media-not-ready';
    } else if (row.type === 'event') { /* Every relay has it: no photo it names holds anything up. */ }
    else if (!planned.media || planned.media.kind !== 'uploadable') status.blocked = planned.media?.kind === 'blocked' ? planned.media.reason : planned.media && !planned.media.localBytes ? 'missing-bytes' : 'device-only-media';
    else if (!planned.media.localBytes && !status.complete) status.blocked = 'missing-bytes';
    if (!status.blocked && endpoints.length === 0) status.blocked = 'awaiting-configuration';
    if (status.blocked === 'invalid-configuration') { status.sent = false; status.complete = false; status.allRefused = false; }
    if (status.blocked) { waiting.add(['invalid-configuration', 'awaiting-configuration'].includes(status.blocked) ? 'configuration' : 'change'); continue; }
    if (!input.active) { waiting.add('foreground'); continue; }
    for (const endpoint of endpoints) {
      const state = receipt(row.relays[endpoint.id]);
      if (state.state === 'ok' || tooLarge.has(endpoint.id)) continue;
      const candidate: DispatchCandidate = { key, endpoint: endpoint.id, order: { createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0, type: row.type, ref: row.ref, endpoint: endpoint.id } };
      if (deferred.has(attemptKeyOf(candidate))) { waiting.add('change'); continue; }
      if (reserved.has(attemptKeyOf(candidate)) || busyEndpoints.has(`${row.type}:${endpoint.id}`)) { waiting.add('capacity'); continue; }
      // A backwards clock jump cannot keep moving a capped deadline forward forever.
      // Probe an impossible (>maximum backoff) future timestamp now; result persists a fresh deadline.
      const at = state.nextAt !== null && state.nextAt > input.nowSec + 600 ? input.nowSec : state.nextAt ?? input.nowSec;
      if (at > input.nowSec) result.nextAt = result.nextAt === null ? at : Math.min(at, result.nextAt);
      else due[row.type].push(candidate);
    }
  }
  result.eventsDue = [...new Set(due.event.map((candidate) => candidate.endpoint))].sort();
  const limits = input.limits ?? { eventSlots: 4, blobSlots: 1, maxDispatch: 5 };
  if (![limits.eventSlots, limits.blobSlots, limits.maxDispatch].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new RangeError('Invalid outbox limits');
  const capacity = {
    event: Math.max(0, Math.min(4 - input.reserved.filter((attempt) => attempt.key.type === 'event').length, limits.eventSlots)),
    blob: Math.max(0, Math.min(1 - input.reserved.filter((attempt) => attempt.key.type === 'blob').length, limits.blobSlots)),
  };
  const maxDispatch = Math.max(0, Math.min(5, Math.floor(limits.maxDispatch)));
  for (const lane of ['event', 'blob'] as const) {
    const ordered = due[lane].sort((a, b) => compareQueueOrder(a.order, b.order));
    const cursor = input.cursors[lane];
    const start = cursor === null ? 0 : ordered.findIndex((candidate) => compareQueueOrder(candidate.order, cursor) > 0);
    for (let i = 0; i < ordered.length; i++) {
      const candidate = ordered[((start < 0 ? 0 : start) + i) % ordered.length]!;
      if (capacity[lane] === 0 || result.dispatch.length >= maxDispatch || busyEndpoints.has(`${lane}:${candidate.endpoint}`)) { waiting.add('capacity'); continue; }
      result.dispatch.push(candidate); result.cursors[lane] = candidate.order;
      capacity[lane]--; busyEndpoints.add(`${lane}:${candidate.endpoint}`);
    }
  }
  result.waitingFor = [...waiting].sort();
  return result;
}
