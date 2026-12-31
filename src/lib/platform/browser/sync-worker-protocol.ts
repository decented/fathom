import { captureWorkerScope,type WorkerScope } from './sync-worker-scope';
import { captureHostNegentropyMessage,captureWorkerNegentropyMessage,type HostNegentropyMessage,type WorkerNegentropyMessage } from './sync-worker-negentropy-protocol';
export type { WorkerScope } from './sync-worker-scope';
export { sameWorkerScope } from './sync-worker-scope';
import type { FiniteFactBatchReply, FiniteFactReceiveSummary } from '../../app/finite-receive';
import { KIND_REMOVAL_NOTICE } from '../../core/events/notice-shape';
import { FACT_IDS_MAX, FINITE_RECEIVE_COUNTER, FINITE_RECEIVE_MAX_COUNTERS, IDENTITY_WRAP_MAX_IDS, type FactIdsFilter, type FiniteFactQuery, type SyncQuery } from '../../core/sync/finite-receive-types';
import { utf8 } from '../../core/bytes';
import { EVENT_PUBLISH_MAX_BYTES } from '../../core/sync/publish-limit';
import { isAttemptErrorCode, type AttemptOutcome } from '../../core/sync/outbox';
import type { BlossomUploadAuthReply } from './blossom-upload-types';
import type { BlobFetchOutcome } from './blossom-fetch-types';
import { validUploadBuffer } from './body-ownership';
import { MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from './blossom-policy';
import { captureRequestedFactIds } from '../../core/sync/requested-fact-ids';
import { CALENDAR_READ_EVENTS_MAX, type CalendarGrant, type CalendarReadFilter, type CalendarReadStop } from '../../app/calendar-transport';

/** Scope revision of every pool Worker incarnation. Configuration currentness is per job on the host;
 * the Worker allowlist changes in place through `configure`, never by a restart. */
export const SYNC_POOL_REVISION = 'pool';
export type WorkerAuthReply = { kind: 'signed'; eventId: string; eventWire: string } | { kind: 'unavailable' };
export type HostSyncMessage = HostNegentropyMessage
  | { type: 'init'; scope: WorkerScope; relays: string[]; media: string[] }
  | { type: 'configure'; scope: WorkerScope; relays: string[]; media: string[] }
  | { type: 'publish'; scope: WorkerScope; request: string; endpoint: string; eventId: string; wire: string }
  | { type: 'publish-owned'; scope: WorkerScope; request: string; endpoint: string; eventId: string; wire: string }
  /** Spec 05 §6: a gift wrap addressed to an identity, sent on a separate unauthenticated connection (never the device-authenticated one).
   * It reuses publication-result/-settled; a relay that demands AUTH answers `unavailable: authorization-unavailable` (not sent, retried later). */
  | { type: 'publish-identity'; scope: WorkerScope; request: string; endpoint: string; eventId: string; wire: string }
  /** Spec 09 B.4: the calendar keys one pool view's profile publishes under, each with its share's item id and relays. Each message replaces that view's grants (the
   * Worker holds the union across views, so one view never cancels another's work); it reaches the Worker before any `publish-calendar` or `calendar-read-start` that
   * relies on it. */
  | { type: 'calendar-grants'; scope: WorkerScope; view: string; grants: CalendarGrant[] }
  /** Spec 09 B.4 (M6): device and identity keys the Worker must never grant, sign for, send or read as on the calendar connection. Add-only for the Worker's life. */
  | { type: 'calendar-protect'; scope: WorkerScope; keys: string[] }
  /** Spec 09 B.4: one private calendar event (30871, 30872 or its kind 5) on the unauthenticated calendar connection, only as a grant allows. It reuses
   * publication-result/-settled; a relay that demands AUTH answers `unavailable: authorization-unavailable`. */
  | { type: 'publish-calendar'; scope: WorkerScope; request: string; endpoint: string; eventId: string; wire: string }
  /** Spec 09 B.8: one of the reader's two filters, read once on the calendar connection (REQ, then CLOSE); never authenticated. Answered by `calendar-read-result`;
   * it reuses `cancel`. */
  | { type: 'calendar-read-start'; scope: WorkerScope; request: string; endpoint: string; filter: CalendarReadFilter }
  | { type: 'upload'; scope: WorkerScope; request: string; endpoint: string; sha256: string; declaredSize: number; body: ArrayBuffer }
  /** Spec 05 §6 (M4 task 8): read one blob from a media server, `GET /<sha256>`; it reuses `cancel`. Retrieval needs no credential. */
  | { type: 'download'; scope: WorkerScope; request: string; endpoint: string; sha256: string; declaredSize: number }
  /** Spec 05 §7: an authenticated Blossom `DELETE /<sha256>` for a blob this device uploaded; answered with `result`. */
  | { type: 'blob-delete'; scope: WorkerScope; request: string; endpoint: string; sha256: string; authorization: string }
  | { type: 'cancel'; scope: WorkerScope; request: string }
  | { type: 'retire-pool'; scope: WorkerScope; request: string }
  | { type: 'auth-result'; scope: WorkerScope; request: string; authId: string; result: WorkerAuthReply }
  | { type: 'upload-auth-result'; scope: WorkerScope; request: string; authId: string; result: BlossomUploadAuthReply }
  | { type: 'query-start'; scope: WorkerScope; request: string; endpoint: string; filter: SyncQuery['filter'] }
  /** Spec 05 §6 live: a standing REQ kept open after EOSE; it reuses query-batch/-result/-settled/-authenticate and `cancel`. */
  | { type: 'live-start'; scope: WorkerScope; request: string; endpoint: string; filter: SyncQuery['filter'] }
  /** Spec 05 §6: gift wraps addressed to a person's identity (`kinds:[1059]`, `#p:[identity]`), read once on the separate unauthenticated identity connection,
   * never the device-authenticated one. It reuses query-batch/-result/-settled and `cancel`; the Worker never asks the page to authenticate it, and a relay that
   * demands AUTH ends it as `unavailable: auth-unavailable` (not read, retried later). It takes the one finite query/NEG slot. */
  | { type: 'identity-query-start'; scope: WorkerScope; request: string; endpoint: string; filter: SyncQuery['filter'] }
  | { type: 'query-batch-result'; scope: WorkerScope; request: string; sequence: number; result: FiniteFactBatchReply }
  | { type: 'query-auth-result'; scope: WorkerScope; request: string; authId: string; result: WorkerAuthReply }
  | { type: 'shutdown'; scope: WorkerScope };
export type WorkerSyncMessage = WorkerNegentropyMessage
  | { type: 'ready'; scope: WorkerScope }
  | { type: 'pool-retired' | 'pool-retirement-failed'; scope: WorkerScope; request: string }
  | { type: 'connected'; scope: WorkerScope; request: string; endpoint: string; connectionId: string }
  /** A device socket opened with no publication to report it with: the live subscription's, a read's, or a gift wrap's once that has settled. */
  | { type: 'opened'; scope: WorkerScope; endpoint: string; connectionId: string }
  | { type: 'authenticate'; scope: WorkerScope; request: string; authId: string; endpoint: string; challenge: string }
  | { type: 'authorize-upload'; scope: WorkerScope; request: string; authId: string }
  | { type: 'result'; scope: WorkerScope; request: string; outcome: AttemptOutcome }
  | { type: 'publication-result'; scope: WorkerScope; request: string; outcome: AttemptOutcome }
  | { type: 'publication-settled' | 'publication-retirement-failed'; scope: WorkerScope; request: string }
  | { type: 'upload-result'; scope: WorkerScope; request: string; sha256: string; declaredSize: number; outcome: AttemptOutcome }
  | { type: 'upload-settled'; scope: WorkerScope; request: string; sha256: string; declaredSize: number }
  | { type: 'download-result'; scope: WorkerScope; request: string; sha256: string; declaredSize: number; outcome: BlobFetchOutcome }
  | { type: 'download-settled'; scope: WorkerScope; request: string; sha256: string; declaredSize: number }
  | { type: 'query-batch'; scope: WorkerScope; request: string; sequence: number; wires: readonly string[] }
  | { type: 'query-result'; scope: WorkerScope; request: string; result: FiniteFactReceiveSummary }
  | { type: 'query-settled'; scope: WorkerScope; request: string }
  | { type: 'live-eose'; scope: WorkerScope; request: string }
  | { type: 'query-authenticate'; scope: WorkerScope; request: string; authId: string; endpoint: string; challenge: string }
  /** Spec 09 B.8: how a calendar read ended, and the raw event wires the relay sent for it (unverified; the page verifies them). */
  | { type: 'calendar-read-result'; scope: WorkerScope; request: string; stop: CalendarReadStop; events: string[] };

const text = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum;
const hex = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const keys = (value: Record<string, unknown>, expected: readonly string[]): boolean => Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
const request = (value: unknown): value is string => text(value, 64) && /^[a-zA-Z0-9-]+$/.test(value);
const endpoint = (value: unknown): value is string => text(value, 4096);
const size = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_UPLOAD_CIPHERTEXT_BYTES && value <= MAX_UPLOAD_CIPHERTEXT_BYTES;
const endpoints = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 16 && [...value].every(endpoint) && new Set(value).size === value.length;
function scopeOf(value:unknown):value is WorkerScope {return captureWorkerScope(value)!==null;}
function authReply(value: unknown, upload = false): boolean {
  return object(value) && (value.kind === 'unavailable' ? keys(value, ['kind'])
    : value.kind === 'signed' && keys(value, upload ? ['kind', 'eventId', 'eventWire', 'expiresAt'] : ['kind', 'eventId', 'eventWire'])
      && hex(value.eventId) && text(value.eventWire, 16_384)
      && (!upload || typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0));
}
function outcome(value: unknown, upload = false): value is AttemptOutcome {
  if (!object(value)) return false;
  if (value.kind === 'accepted') return keys(value, ['kind']);
  if (value.kind === 'refused') return keys(value, ['kind', 'note']) && typeof value.note === 'string' && value.note.length <= 4096;
  if (value.kind === 'error') return keys(value, ['kind', 'code']) && isAttemptErrorCode(value.code, upload);
  return value.kind === 'unavailable' && keys(value, ['kind', 'reason']) && ['offline', 'cancelled', 'closed', 'signer-unreachable', 'authorization-unavailable'].includes(value.reason as string);
}

/** A retrieval outcome: the fetched ciphertext (exactly the declared length), or a non-accepted attempt outcome. */
function fetchOutcome(value: unknown, declaredSize: number): value is BlobFetchOutcome {
  if (!object(value)) return false;
  if (value.kind === 'fetched') return keys(value, ['kind', 'body']) && validUploadBuffer(value.body) && value.body.byteLength === declaredSize;
  return value.kind !== 'accepted' && outcome(value);
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** Spec 05 §6 device wraps: kind 1059 addressed to exactly one (this device's) key. */
export function validDeviceWrapFilter(value: unknown): boolean {
  try {
    if (!object(value)) return false;
    const expected = ['kinds', '#p', 'limit', ...(Object.hasOwn(value, 'since') ? ['since'] : []), ...(Object.hasOwn(value, 'until') ? ['until'] : [])];
    if (!keys(value, expected) || !Array.isArray(value.kinds) || value.kinds.length !== 1 || value.kinds[0] !== 1059) return false;
    const recipients = value['#p'];
    if (!Array.isArray(recipients) || recipients.length !== 1 || !hex(recipients[0])) return false;
    if (!positive(value.limit) || value.limit > 256 || Object.hasOwn(value, 'since') && !nonnegative(value.since) || Object.hasOwn(value, 'until') && !nonnegative(value.until)) return false;
    return !(typeof value.since === 'number' && typeof value.until === 'number' && value.since > value.until);
  } catch { return false; }
}
/** Spec 05 §6 identity reads only (`identity-query-start`): a device-wrap filter, plus optionally the `ids` a windowless comparison found missing (1 to 128, distinct). */
export function validIdentityWrapFilter(value: unknown): boolean {
  try {
    if (!object(value)) return false;
    if (!Object.hasOwn(value, 'ids')) return validDeviceWrapFilter(value);
    const { ids, ...rest } = value;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > IDENTITY_WRAP_MAX_IDS || ![...ids].every(hex) || new Set(ids).size !== ids.length) return false;
    return validDeviceWrapFilter(rest);
  } catch { return false; }
}
/** Spec 02 §3 (M4 task 6): a set-up's facts by id alone, `{ kinds: [4460], ids, limit }`, 1 to 256 distinct ids and `limit` no more than the ids. */
export function validFactIdsFilter(value: unknown): value is FactIdsFilter {
  try {
    if (!object(value) || !keys(value, ['kinds', 'ids', 'limit']) || !Array.isArray(value.kinds) || value.kinds.length !== 1 || value.kinds[0] !== 4460) return false;
    const ids = value.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > FACT_IDS_MAX || ![...ids].every(hex) || new Set(ids).size !== ids.length) return false;
    return positive(value.limit) && value.limit <= ids.length;
  } catch { return false; }
}
/** Any closed sync filter. */
export const validSyncFilter = (value: unknown): value is SyncQuery['filter'] => validFiniteFactFilter(value) || validDeviceWrapFilter(value) || validFactIdsFilter(value) || validNoticeFilter(value);
/** Notices of removals by author (spec 05 §6). */
function validNoticeFilter(value: unknown): boolean {
  try {
    if (!object(value) || !keys(value, ['kinds', 'authors', 'limit', ...(Object.hasOwn(value, 'since') ? ['since'] : []), ...(Object.hasOwn(value, 'until') ? ['until'] : [])])) return false;
    if (!Array.isArray(value.kinds) || value.kinds.length !== 1 || value.kinds[0] !== KIND_REMOVAL_NOTICE) return false;
    if (!Array.isArray(value.authors) || !value.authors.length || value.authors.length > 2048 || ![...value.authors].every(hex) || new Set(value.authors).size !== value.authors.length) return false;
    if (!positive(value.limit) || value.limit > 256 || Object.hasOwn(value, 'since') && !nonnegative(value.since) || Object.hasOwn(value, 'until') && !nonnegative(value.until)) return false;
    return !(typeof value.since === 'number' && typeof value.until === 'number' && value.since > value.until) && utf8(JSON.stringify(['REQ', 'x'.repeat(64), value])).byteLength <= 262144;
  } catch { return false; }
}
/** Closed fixed filter; no arbitrary OR clauses or caller endpoints. */
export function validFiniteFactFilter(value: unknown): value is FiniteFactQuery['filter'] {
  try {
    if (!object(value)) return false;
    const expected = ['kinds', 'authors', '#v', 'limit', ...(Object.hasOwn(value, '#c') ? ['#c'] : []), ...(Object.hasOwn(value, 'ids') ? ['ids'] : []), ...(Object.hasOwn(value, 'since') ? ['since'] : []), ...(Object.hasOwn(value, 'until') ? ['until'] : [])];
    if (!keys(value, expected) || !Array.isArray(value.kinds) || value.kinds.length !== 1 || value.kinds[0] !== 4460) return false;
    if (!Array.isArray(value.authors) || !value.authors.length || value.authors.length > 2048 || ![...value.authors].every(hex) || new Set(value.authors).size !== value.authors.length) return false;
    const tiers = value['#v'];
    if (!Array.isArray(tiers) || !tiers.length || tiers.length > 512 || ![...tiers].every((v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v)) || new Set(tiers).size !== tiers.length) return false;
    if (!positive(value.limit) || value.limit > 256 || Object.hasOwn(value, 'since') && !nonnegative(value.since) || Object.hasOwn(value, 'until') && !nonnegative(value.until)) return false;
    if (typeof value.since === 'number' && typeof value.until === 'number' && value.since > value.until) return false;
    if (Object.hasOwn(value, 'ids') && captureRequestedFactIds(value.ids, true) === undefined) return false;
    const counters = value['#c'];
    if (Object.hasOwn(value, '#c') && (!Array.isArray(counters) || !counters.length || counters.length > FINITE_RECEIVE_MAX_COUNTERS || ![...counters].every((c) => typeof c === 'string' && FINITE_RECEIVE_COUNTER.test(c)) || new Set(counters).size !== counters.length)) return false;
    return utf8(JSON.stringify(['REQ', 'x'.repeat(64), value])).byteLength <= 262144;
  } catch { return false; }
}
function batchWires(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) return false;
  let bytes = 0;
  for (const wire of value) {
    if (!text(wire, 2 * 1024 * 1024)) return false;
    const size = utf8(wire).byteLength;
    if (size > 2 * 1024 * 1024) return false;
    bytes += size;
    if (bytes > 4 * 1024 * 1024) return false;
  }
  return true;
}
export function validFiniteFactSummary(value: unknown): value is FiniteFactReceiveSummary {
  try {
    if (!object(value) || !keys(value, ['stop', 'receivedEvents', 'receivedBytes', 'deliveredEvents', 'relayComplete']) || value.relayComplete !== 'unverified'
      || !nonnegative(value.receivedEvents) || value.receivedEvents > 256 || !nonnegative(value.receivedBytes) || value.receivedBytes > 16 * 1024 * 1024
      || !nonnegative(value.deliveredEvents) || value.deliveredEvents > value.receivedEvents || !object(value.stop)) return false;
    const stop = value.stop;
    if (stop.kind === 'eose') return keys(stop, ['kind', 'hints']) && object(stop.hints) && keys(stop.hints, ['finish', 'more', 'auth']) && ['finish', 'more', 'auth'].every((key) => typeof (stop.hints as Record<string, unknown>)[key] === 'boolean');
    if (stop.kind === 'bounded') return keys(stop, ['kind', 'reason']) && ['event-limit', 'byte-limit', 'queue-limit', 'frame-limit', 'control-limit'].includes(stop.reason as string);
    if (stop.kind === 'refused') return keys(stop, ['kind', 'reason']) && ['restricted', 'blocked', 'rate-limited', 'auth-required', 'other'].includes(stop.reason as string);
    if (stop.kind === 'error') return keys(stop, ['kind', 'code']) && ['timeout', 'connection', 'protocol', 'local-ingress'].includes(stop.code as string);
    return stop.kind === 'unavailable' && keys(stop, ['kind', 'reason']) && ['cancelled', 'closed', 'busy', 'stale-scope', 'auth-unavailable'].includes(stop.reason as string);
  } catch { return false; }
}

/** Spec 09 B.8: the reader's events in all, in UTF-8 bytes; past this (or `CALENDAR_READ_EVENTS_MAX` events) a read ends `limit`. */
export const CALENDAR_READ_MAX_BYTES = 4 * 1024 * 1024;
const CALENDAR_GRANTS_MAX = 32, CALENDAR_GRANT_RELAYS_MAX = 3, CALENDAR_D_MAX = 256, CALENDAR_PROTECT_MAX = 8;
const hex32 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
/** Spec 09 B.4: 0 to 32 grants with distinct keys and shares, each a share's item id (32 hex), its calendar key's public half and 1 to 3 distinct relays. */
export function validCalendarGrants(value: unknown): value is CalendarGrant[] {
  try {
    if (!Array.isArray(value) || value.length > CALENDAR_GRANTS_MAX) return false;
    const pubs = new Set<string>(), shares = new Set<string>();
    for (const grant of [...value]) {
      if (!object(grant) || !keys(grant, ['share', 'pub', 'relays']) || !hex32(grant.share) || shares.has(grant.share) || !hex(grant.pub) || pubs.has(grant.pub)) return false;
      pubs.add(grant.pub); shares.add(grant.share);
      const relays = grant.relays;
      if (!Array.isArray(relays) || relays.length < 1 || relays.length > CALENDAR_GRANT_RELAYS_MAX || ![...relays].every(endpoint) || new Set(relays).size !== relays.length) return false;
    }
    return true;
  } catch { return false; }
}
/** Spec 09 B.8: exactly one of the reader's two filters, with exactly their keys: the meta (`kinds:[30872]`, one author, `limit:4`), or the live entries
 * (`kinds:[30871]`, one author, `#d` 1 to 256 distinct 32 hex, `limit:512`). */
export function validCalendarReadFilter(value: unknown): value is CalendarReadFilter {
  try {
    if (!object(value) || !Array.isArray(value.kinds) || value.kinds.length !== 1 || !Array.isArray(value.authors) || value.authors.length !== 1 || !hex(value.authors[0])) return false;
    if (value.kinds[0] === 30872) return keys(value, ['kinds', 'authors', 'limit']) && value.limit === 4;
    if (value.kinds[0] !== 30871 || !keys(value, ['kinds', 'authors', '#d', 'limit']) || value.limit !== CALENDAR_READ_EVENTS_MAX) return false;
    const d = value['#d'];
    return Array.isArray(d) && d.length >= 1 && d.length <= CALENDAR_D_MAX && [...d].every(hex32) && new Set(d).size === d.length;
  } catch { return false; }
}
/** A copy of a valid reader filter with its keys in a fixed order, or null; later caller mutation cannot widen it. */
export function captureCalendarReadFilter(value: unknown): CalendarReadFilter | null {
  try {
    if (!validCalendarReadFilter(value)) return null;
    const author = String(value.authors[0]);
    const copy: CalendarReadFilter = '#d' in value ? { kinds: [30871], authors: [author], '#d': [...value['#d']].map(String), limit: 512 } : { kinds: [30872], authors: [author], limit: 4 };
    return validCalendarReadFilter(copy) ? copy : null;
  } catch { return null; }
}
const CALENDAR_STOPS: readonly string[] = ['eose', 'closed', 'auth-required', 'blocked', 'restricted', 'timeout', 'failed', 'busy', 'cancelled', 'limit'];
/** At most `CALENDAR_READ_EVENTS_MAX` event wires and `CALENDAR_READ_MAX_BYTES` in all, as the binding collects them. */
function calendarEvents(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > CALENDAR_READ_EVENTS_MAX) return false;
  let bytes = 0;
  for (const wire of [...value]) {
    if (!text(wire, CALENDAR_READ_MAX_BYTES)) return false;
    bytes += utf8(wire).byteLength;
    if (bytes > CALENDAR_READ_MAX_BYTES) return false;
  }
  return true;
}

/** Closed, bounded structured-clone boundary; unknown properties and protocol versions are rejected. */
export function parseHostSyncMessage(value: unknown): HostSyncMessage | null {
  try {
    const neg=captureHostNegentropyMessage(value);if(neg)return neg;
    if (!object(value) || !scopeOf(value.scope)) return null;
    if ((value.type === 'init' || value.type === 'configure') && keys(value, ['type', 'scope', 'relays', 'media']) && endpoints(value.relays) && endpoints(value.media)) return value as unknown as HostSyncMessage;
    if (value.type === 'shutdown' && keys(value, ['type', 'scope'])) return value as unknown as HostSyncMessage;
    if (value.type === 'calendar-grants' && keys(value, ['type', 'scope', 'view', 'grants']) && request(value.view) && validCalendarGrants(value.grants)) return value as unknown as HostSyncMessage;
    if (value.type === 'calendar-protect' && keys(value, ['type', 'scope', 'keys']) && Array.isArray(value.keys) && value.keys.length >= 1 && value.keys.length <= CALENDAR_PROTECT_MAX
      && [...value.keys].every(hex)) return value as unknown as HostSyncMessage;
    if (!request(value.request)) return null;
    if (value.type === 'calendar-read-start' && keys(value, ['type', 'scope', 'request', 'endpoint', 'filter']) && endpoint(value.endpoint) && validCalendarReadFilter(value.filter)) return value as unknown as HostSyncMessage;
    if ((value.type === 'query-start' || value.type === 'live-start') && keys(value, ['type', 'scope', 'request', 'endpoint', 'filter']) && endpoint(value.endpoint) && validSyncFilter(value.filter)) return value as unknown as HostSyncMessage;
    if (value.type === 'identity-query-start' && keys(value, ['type', 'scope', 'request', 'endpoint', 'filter']) && endpoint(value.endpoint) && validIdentityWrapFilter(value.filter)) return value as unknown as HostSyncMessage;
    if (value.type === 'query-batch-result' && keys(value, ['type', 'scope', 'request', 'sequence', 'result']) && positive(value.sequence) && ['ack', 'unavailable', 'failed'].includes(value.result as string)) return value as unknown as HostSyncMessage;
    if (value.type === 'query-auth-result' && keys(value, ['type', 'scope', 'request', 'authId', 'result']) && request(value.authId) && authReply(value.result)) return value as unknown as HostSyncMessage;
    if ((value.type === 'cancel' || value.type === 'retire-pool') && keys(value, ['type', 'scope', 'request'])) return value as unknown as HostSyncMessage;
    if ((value.type === 'publish' || value.type === 'publish-owned' || value.type === 'publish-identity' || value.type === 'publish-calendar') && keys(value, ['type', 'scope', 'request', 'endpoint', 'eventId', 'wire'])
      && endpoint(value.endpoint) && hex(value.eventId) && text(value.wire, EVENT_PUBLISH_MAX_BYTES) && utf8(value.wire).byteLength <= EVENT_PUBLISH_MAX_BYTES) return value as unknown as HostSyncMessage;
    if (value.type === 'upload' && keys(value, ['type', 'scope', 'request', 'endpoint', 'sha256', 'declaredSize', 'body'])
      && endpoint(value.endpoint) && hex(value.sha256) && size(value.declaredSize) && validUploadBuffer(value.body)
      && value.body.byteLength === value.declaredSize) return value as unknown as HostSyncMessage;
    if (value.type === 'download' && keys(value, ['type', 'scope', 'request', 'endpoint', 'sha256', 'declaredSize']) && endpoint(value.endpoint) && hex(value.sha256) && size(value.declaredSize)) return value as unknown as HostSyncMessage;
    if (value.type === 'blob-delete' && keys(value, ['type', 'scope', 'request', 'endpoint', 'sha256', 'authorization'])
      && endpoint(value.endpoint) && hex(value.sha256) && text(value.authorization, 16_384)) return value as unknown as HostSyncMessage;
    if (value.type === 'auth-result' && keys(value, ['type', 'scope', 'request', 'authId', 'result']) && request(value.authId) && authReply(value.result)) return value as unknown as HostSyncMessage;
    if (value.type === 'upload-auth-result' && keys(value, ['type', 'scope', 'request', 'authId', 'result']) && request(value.authId) && authReply(value.result, true)) return value as unknown as HostSyncMessage;
    return null;
  } catch { return null; }
}
export function parseWorkerSyncMessage(value: unknown): WorkerSyncMessage | null {
  try {
    const neg=captureWorkerNegentropyMessage(value);if(neg)return neg;
    if (!object(value) || !scopeOf(value.scope)) return null;
    if (value.type === 'ready' && keys(value, ['type', 'scope'])) return value as unknown as WorkerSyncMessage;
    if (value.type === 'opened' && keys(value, ['type', 'scope', 'endpoint', 'connectionId']) && endpoint(value.endpoint) && text(value.connectionId, 256)) return value as unknown as WorkerSyncMessage;
    if (!request(value.request)) return null;
    if ((value.type === 'pool-retired' || value.type === 'pool-retirement-failed') && keys(value, ['type', 'scope', 'request'])) return value as unknown as WorkerSyncMessage;
    if (value.type === 'query-batch' && keys(value, ['type', 'scope', 'request', 'sequence', 'wires']) && positive(value.sequence) && batchWires(value.wires)) return value as unknown as WorkerSyncMessage;
    if (value.type === 'query-result' && keys(value, ['type', 'scope', 'request', 'result']) && validFiniteFactSummary(value.result)) return value as unknown as WorkerSyncMessage;
    if (value.type === 'calendar-read-result' && keys(value, ['type', 'scope', 'request', 'stop', 'events']) && CALENDAR_STOPS.includes(value.stop as string) && calendarEvents(value.events)) return value as unknown as WorkerSyncMessage;
    if ((value.type === 'query-settled' || value.type === 'live-eose') && keys(value, ['type', 'scope', 'request'])) return value as unknown as WorkerSyncMessage;
    if (value.type === 'query-authenticate' && keys(value, ['type', 'scope', 'request', 'authId', 'endpoint', 'challenge']) && request(value.authId) && endpoint(value.endpoint) && typeof value.challenge === 'string' && value.challenge.length <= 1024 && utf8(value.challenge).byteLength <= 1024) return value as unknown as WorkerSyncMessage;
    if (value.type === 'connected' && keys(value, ['type', 'scope', 'request', 'endpoint', 'connectionId']) && endpoint(value.endpoint) && text(value.connectionId, 256)) return value as unknown as WorkerSyncMessage;
    if (value.type === 'authenticate' && keys(value, ['type', 'scope', 'request', 'authId', 'endpoint', 'challenge']) && request(value.authId) && endpoint(value.endpoint) && typeof value.challenge === 'string' && value.challenge.length <= 1024) return value as unknown as WorkerSyncMessage;
    if (value.type === 'authorize-upload' && keys(value, ['type', 'scope', 'request', 'authId']) && request(value.authId)) return value as unknown as WorkerSyncMessage;
    if ((value.type === 'result' || value.type === 'publication-result') && keys(value, ['type', 'scope', 'request', 'outcome']) && outcome(value.outcome)) return value as unknown as WorkerSyncMessage;
    if ((value.type === 'publication-settled' || value.type === 'publication-retirement-failed') && keys(value, ['type', 'scope', 'request'])) return value as unknown as WorkerSyncMessage;
    if ((value.type === 'upload-result' || value.type === 'upload-settled')
      && keys(value, value.type === 'upload-result' ? ['type', 'scope', 'request', 'sha256', 'declaredSize', 'outcome'] : ['type', 'scope', 'request', 'sha256', 'declaredSize'])
      && hex(value.sha256) && size(value.declaredSize) && (value.type !== 'upload-result' || outcome(value.outcome, true))) return value as unknown as WorkerSyncMessage;
    if ((value.type === 'download-result' || value.type === 'download-settled')
      && keys(value, value.type === 'download-result' ? ['type', 'scope', 'request', 'sha256', 'declaredSize', 'outcome'] : ['type', 'scope', 'request', 'sha256', 'declaredSize'])
      && hex(value.sha256) && size(value.declaredSize) && (value.type !== 'download-result' || fetchOutcome(value.outcome, value.declaredSize as number))) return value as unknown as WorkerSyncMessage;
    return null;
  } catch { return null; }
}
