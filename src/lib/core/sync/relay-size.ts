import type { AttemptOutcome, EndpointReceipt } from './outbox';

/**
 * Spec 05 §5 (M4 task 12a, decided here): an event too large for one relay is a refusal for that relay and that row, never a transient failure.
 * Most public relays close the socket without an `OK` when an event exceeds their limit (strfry's 64 KB or 128 KB websocket payload), a few answer
 * `OK false` with a size reason. The sync pool marks a close that came while one sizeable event was waiting for its answer (`closedTooLargeNote`); the fact
 * outbox confirms it only when the same row's previous attempt on that relay also ended in that mark (two closes, necessarily on two sockets), so one flaky drop
 * is never taken for a small relay. What each relay took and refused is learned per relay; a learned refusal lasts 30 days, then the size is tried again.
 */
export const TOO_LARGE_PREFIX = 'too-large: ';
/** The pool's note for "the socket closed while this event was waiting for its OK". */
export const CLOSED_AFTER_SEND = 'connection closed after the event was sent';
/** The receipt note of a first, unconfirmed close mark: the row's next attempt there is not hurried by a reconnect, and a second mark confirms it. */
export const SUSPECT_PREFIX = 'closed-after-send: ';
/**
 * The pool's marker for a publication that timed out on a device socket that heard no frame at all since it began, so the pool dropped that socket as dead
 * (review R6-01). It is a timeout everywhere (`judgePublication`, `withoutClosedMarker`); the fact outbox's receipt keeps it as its note, so the reconnect that
 * follows does not hurry that row (spec 05 §5: "a reconnect does not hurry its retry"), while a timeout on a live or opening socket is reset as usual.
 */
export const SILENT_TIMEOUT_NOTE = 'silent-timeout: no frame heard on the socket';
/** Whether an outcome is the pool's silent-timeout marker. */
export const silentMarker = (outcome: { readonly kind: string; readonly note?: unknown }): boolean => outcome.kind === 'refused' && outcome.note === SILENT_TIMEOUT_NOTE;
/** Whether a stored receipt's last attempt timed out on a socket dropped as dead (`SILENT_TIMEOUT_NOTE`). */
export const silentReceipt = (receipt: EndpointReceipt | undefined): boolean => receipt?.state === 'pending' && receipt.note === SILENT_TIMEOUT_NOTE;
/** Below this a close or a relay's size wording is never put down to size: no relay surveyed caps an event under 60,000 bytes. */
export const OVERSIZE_CLOSE_MIN_BYTES = 16 * 1024;
/** How long a learned refusal stands before the size is tried on that relay again (a relay can raise its limit). */
export const REFUSAL_TTL_SEC = 30 * 24 * 3600;
/** A relay's own words for a size refusal (`invalid: event too large`, `content is longer than 102400 bytes`, `message exceeds maximum size`). */
const SIZE_REASON = /too (large|big)|longer than|exceeds|max(imum)?[ _-]?(event|message|content|payload)?[ _-]?(size|length)/i;
/** The device-local meta key holding what each relay has taken and refused, by size (plain: relay addresses, sizes and times only, never family data). */
export const RELAY_SIZES_META = 'relay-sizes';
const MAX_ENDPOINTS = 64;

/** What one relay has shown about its event size limit, in UTF-8 bytes of the event JSON: the largest it accepted, and the smallest it refused for size with
 * when (`refusedSec`, unix seconds). */
export interface RelaySize { acceptedUpTo?: number; refusedAt?: number; refusedSec?: number }
export type RelaySizes = Readonly<Record<string, RelaySize>>;

export const tooLargeNote = (bytes: number, detail: string): string => `${TOO_LARGE_PREFIX}${bytes} bytes (${detail})`;
/** The pool's marker for a close while this event alone (of the sizeable ones on that socket) waited for its answer; the outbox confirms or discards it. */
export const closedTooLargeNote = (bytes: number): string => tooLargeNote(bytes, CLOSED_AFTER_SEND);
/** Whether a relay's refusal text names the event's size (counted only for an event of at least `OVERSIZE_CLOSE_MIN_BYTES`). */
export const sizeReason = (note: string | undefined): boolean => typeof note === 'string' && SIZE_REASON.test(note);
/** Whether a stored receipt is a confirmed refusal for size. */
export const tooLargeReceipt = (receipt: EndpointReceipt | undefined): boolean => receipt?.state === 'refused' && typeof receipt.note === 'string' && receipt.note.startsWith(TOO_LARGE_PREFIX);
/** Whether a stored receipt's last attempt ended in a first, unconfirmed close mark. */
export const suspectReceipt = (receipt: EndpointReceipt | undefined): boolean => typeof receipt?.note === 'string' && receipt.note.startsWith(SUSPECT_PREFIX);
/** Whether a refused outcome is only the pool's unconfirmed close marker. */
export const closedMarker = (outcome: { readonly kind: string; readonly note?: unknown }): boolean => outcome.kind === 'refused' && typeof outcome.note === 'string'
  && outcome.note.startsWith(TOO_LARGE_PREFIX) && outcome.note.endsWith(`(${CLOSED_AFTER_SEND})`);
/** Elsewhere than the fact outbox the close marker is not confirmed: it stays the connection failure it was; the silent-timeout marker is a timeout. */
export const withoutClosedMarker = <T extends { readonly kind: string; readonly note?: unknown }>(outcome: T): T | { kind: 'error'; code: 'connection' | 'timeout' } =>
  closedMarker(outcome) ? { kind: 'error', code: 'connection' } : silentMarker(outcome) ? { kind: 'error', code: 'timeout' } : outcome;
/** UTF-8 length of a stored event wire, counted without encoding it. */
export function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes++; else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
/** Bounded, total parse of the stored map; anything malformed is dropped (a refusal without its time too). */
export function readRelaySizes(raw: string | null | undefined): Record<string, RelaySize> {
  const sizes: Record<string, RelaySize> = {};
  if (typeof raw !== 'string' || raw.length > 65_536) return sizes;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return sizes; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return sizes;
  for (const [endpoint, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_ENDPOINTS)) {
    if (endpoint.length > 4096 || entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { acceptedUpTo, refusedAt, refusedSec } = entry as Record<string, unknown>;
    const next: RelaySize = { ...(count(acceptedUpTo) ? { acceptedUpTo } : {}), ...(count(refusedAt) && count(refusedSec) ? { refusedAt, refusedSec } : {}) };
    if (next.acceptedUpTo !== undefined || next.refusedAt !== undefined) sizes[endpoint] = next;
  }
  return sizes;
}
/** The stored form: only the relays of `keep` (the configured ones and those still in repair), so a relay that leaves the configuration is forgotten. */
export function writeRelaySizes(sizes: Readonly<Record<string, RelaySize>>, keep: readonly string[]): string {
  const order = [...new Set(keep)].filter(endpoint => sizes[endpoint] !== undefined).slice(0, MAX_ENDPOINTS);
  return JSON.stringify(Object.fromEntries(order.map(endpoint => [endpoint, sizes[endpoint]])));
}
/** A relay's learned sizes as they stand now: a refusal older than `REFUSAL_TTL_SEC` (or from the future) is dropped, so the size is tried again. */
export function current(size: RelaySize | undefined, nowSec: number): RelaySize | undefined {
  if (!size || size.refusedAt === undefined) return size;
  const age = nowSec - (size.refusedSec ?? -Infinity);
  if (age >= 0 && age < REFUSAL_TTL_SEC) return size;
  return size.acceptedUpTo === undefined ? undefined : { acceptedUpTo: size.acceptedUpTo };
}
/** The learned sizes of the relays in `keep`, as they stand now, and whether the stored form held anything else (a relay that left, an expired refusal). */
export function currentSizes(raw: Readonly<Record<string, RelaySize>>, keep: readonly string[], nowSec: number): { sizes: Record<string, RelaySize>; stale: boolean } {
  const sizes: Record<string, RelaySize> = {};
  let stale = false;
  for (const [endpoint, size] of Object.entries(raw)) {
    const now = keep.includes(endpoint) ? current(size, nowSec) : undefined;
    if (now) sizes[endpoint] = now;
    if (JSON.stringify(now ?? null) !== JSON.stringify(size)) stale = true;
  }
  return { sizes, stale };
}
/** Whether this relay has refused an event of this size or smaller within the last 30 days: later rows that large skip it without a wasted send. */
export const tooLargeFor = (size: RelaySize | undefined, bytes: number, nowSec: number): boolean => {
  const now = current(size, nowSec);
  return now?.refusedAt !== undefined && bytes >= now.refusedAt;
};

/** What `judgePublication` decided: the outcome to record, the relay's learned sizes, and for a first close mark the receipt note that remembers it. */
export interface SizeVerdict { outcome: AttemptOutcome; size: RelaySize | undefined; note?: string }
/**
 * Judge one event publication by its size (spec 05 §5, decided here):
 * - accepted: the relay takes events this large (a refusal at or below it is dropped: the relay raised its limit);
 * - a relay's `OK false` naming the size, for an event of at least 16 KiB: a too-large refusal, recorded with the size and the time;
 * - the pool's silent-timeout marker: a timeout, whose receipt note (only where `confirmClose`) remembers it;
 * - the pool's close marker (only where `confirmClose`, the fact outbox): a connection failure when the relay has accepted an event at least this large; the
 *   first mark is a connection failure whose receipt note remembers it (`SUSPECT_PREFIX`); a mark on a row whose previous attempt there ended in a mark
 *   (`suspected`) is a
 *   too-large refusal. Elsewhere the mark is a connection failure;
 * - anything else unchanged.
 */
export function judgePublication(outcome: AttemptOutcome, bytes: number, learned: RelaySize | undefined, suspected: boolean, nowSec: number,
  confirmClose = true): SizeVerdict {
  // The silent-timeout marker is a timeout; only the fact outbox (`confirmClose`) keeps it as the receipt's note.
  if (silentMarker(outcome)) return { outcome: { kind: 'error', code: 'timeout' }, size: learned, ...(confirmClose ? { note: SILENT_TIMEOUT_NOTE } : {}) };
  const known = current(learned, nowSec);
  const connection: AttemptOutcome = { kind: 'error', code: 'connection' };
  if (!count(bytes) || !Number.isSafeInteger(nowSec)) return { outcome: closedMarker(outcome) ? connection : outcome, size: learned };
  if (outcome.kind === 'accepted') {
    const acceptedUpTo = Math.max(known?.acceptedUpTo ?? 0, bytes);
    const keep = known?.refusedAt !== undefined && known.refusedAt > acceptedUpTo;
    return { outcome, size: { acceptedUpTo, ...(keep ? { refusedAt: known.refusedAt!, refusedSec: known.refusedSec! } : {}) } };
  }
  if (outcome.kind !== 'refused') return { outcome, size: learned };
  const marker = closedMarker(outcome);
  if (!marker && !sizeReason(outcome.note)) return { outcome, size: learned };
  if (bytes < OVERSIZE_CLOSE_MIN_BYTES) return { outcome: marker ? connection : outcome, size: learned };
  if (marker) {
    if (!confirmClose || (known?.acceptedUpTo ?? 0) >= bytes) return { outcome: connection, size: learned };
    if (!suspected) return { outcome: connection, size: learned, note: `${SUSPECT_PREFIX}${bytes} bytes` };
  }
  const note = outcome.note.startsWith(TOO_LARGE_PREFIX) ? outcome.note : tooLargeNote(bytes, outcome.note);
  const refusedAt = Math.min(known?.refusedAt ?? bytes, bytes), acceptedUpTo = known?.acceptedUpTo;
  return { outcome: { kind: 'refused', note }, size: { ...(acceptedUpTo !== undefined && acceptedUpTo < refusedAt ? { acceptedUpTo } : {}), refusedAt, refusedSec: nowSec } };
}
