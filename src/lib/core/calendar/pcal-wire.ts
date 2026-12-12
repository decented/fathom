import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { HEX32, HEX64, toHex, utf8 } from '../bytes';
import { pickEvent, verifySignedEvent, type VerifiedEvent, type VerifyCache } from '../events/event';
import type { Rng, SignedEvent } from '../ports';
import { isPcalEpoch, openPcal, sealPcal } from './pcal-cipher';
import { parseRRule, validateCalendarEvent } from './recurrence';
import type { CalendarEvent, CalendarTime, EventOverride } from './types';
import { isCalendarDate } from './wall-time';

// The wire format of a private shared calendar (spec 09 B.3), shared by the reader (B.8) and the publisher (B.4). Everything here is pure: keys come in as bytes,
// time as numbers, randomness through `Rng`.
//
//  - Kind 30871, entry; kind 30872, meta. Both are signed by the calendar key and carry exactly two clear tags, `["d", <32 hex>]` and `["n", "<epoch>"]`, in that order.
//    `content` is base64 of the sealed bytes (pcal-cipher.ts).
//  - The `d` key is HKDF-SHA-256(calendar secret key as its 32 raw bytes, empty salt, "fathom-pcal-d-key"). An entry's `d` is the first 32 hex of
//    HMAC-SHA-256(d key, "entry:" || family item id); the meta's is the first 32 hex of HMAC-SHA-256(d key, "meta"). Without `sk` they cannot be linked to items.
//  - Entry plaintext: JSON `{v:1, summary, start, end?, rrule?, location?, description?, status, overrides?, rev}`, at most 16 KiB in UTF-8. Meta plaintext:
//    `{v:1, title, rev, live, stopped?}` with at most 256 `live` entries. Parsing is strict: an unknown key, a wrong type or a value out of bounds refuses the whole body.

export const PCAL_ENTRY_KIND = 30871;
export const PCAL_META_KIND = 30872;
export const PCAL_DELETE_KIND = 5;
/** An entry's plaintext, in UTF-8 bytes. */
export const PCAL_ENTRY_MAX_BYTES = 16 * 1024;
/** All live entries' plaintexts together, in UTF-8 bytes. */
export const PCAL_TOTAL_MAX_BYTES = 2 * 1024 * 1024;
/** Entries in `live` (a series counts as one). */
export const PCAL_LIVE_MAX = 256;
export const PCAL_OVERRIDES_MAX = 64;
/** A calendar's name (part A: 1 to 60 characters). */
export const PCAL_TITLE_MAX = 60;
/** The longest `content` looked at: a 16 KiB plaintext sealed and in base64 is well under this. */
export const PCAL_CONTENT_MAX = 32 * 1024;
const SUMMARY_MAX = 200;
const DESCRIPTION_MAX = 10_000;
const LOCATION_MAX = 1000;
const RRULE_MAX = 1024;
const D_KEY_INFO = utf8('fathom-pcal-d-key');
const N_TAG = /^[1-9]\d{0,8}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

export type PcalKind = typeof PCAL_ENTRY_KIND | typeof PCAL_META_KIND;

export interface PcalOverride {
  recurrenceId: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: CalendarTime;
  end?: CalendarTime;
  status?: 'confirmed' | 'cancelled';
}

/** An entry as the organiser shares it: the event's details only, never its audience, participants, reminders, calendar, item id or anything about the family. */
export interface PcalEntry {
  v: 1;
  summary: string;
  start: CalendarTime;
  end?: CalendarTime;
  rrule?: string;
  location?: string;
  description?: string;
  status: 'confirmed' | 'cancelled';
  overrides?: PcalOverride[];
  /** A change marker per entry, raised on each publish; never a Lamport value, and left out of the plaintext hash. */
  rev: number;
}

export interface PcalMeta {
  v: 1;
  title: string;
  rev: number;
  /** Every current entry `d`. An entry not named here is gone. */
  live: string[];
  /** The organiser stopped sharing: terminal, and sticky on the reader. */
  stopped?: true;
}

export class PcalSizeError extends Error {
  constructor(message: string) {
    super(`pcal size: ${message}`);
    this.name = 'PcalSizeError';
  }
}

// ---- keys and addresses ----

/** The `d` key: HKDF-SHA-256(sk, empty salt, "fathom-pcal-d-key"), 32 bytes. `sk` is the calendar secret key's 32 raw bytes. Derived, never stored. */
export function pcalDKey(sk: Uint8Array): Uint8Array {
  if (sk.length !== 32) throw new Error('pcal: secret key must be 32 bytes');
  return hkdf(sha256, sk, new Uint8Array(0), D_KEY_INFO, 32);
}

const dOf = (dKey: Uint8Array, label: string): string => {
  if (dKey.length !== 32) throw new Error('pcal: d key must be 32 bytes');
  return toHex(hmac(sha256, dKey, utf8(label))).slice(0, 32);
};

/** An entry's `d`: the first 32 hex of HMAC-SHA-256(d key, "entry:" || family item id). Stable across epochs. */
export function pcalEntryD(dKey: Uint8Array, itemId: string): string {
  if (!HEX32.test(itemId)) throw new Error('pcal: item id must be 32 hex');
  return dOf(dKey, `entry:${itemId}`);
}

/** The meta's `d`: the first 32 hex of HMAC-SHA-256(d key, "meta"). */
export const pcalMetaD = (dKey: Uint8Array): string => dOf(dKey, 'meta');

/** The calendar key's public key, 64 hex. */
export const pcalPub = (sk: Uint8Array): string => getPublicKey(sk);

/** The NIP-01 address of an entry, as a kind 5 names it. */
export const pcalEntryAddress = (pub: string, d: string): string => `${PCAL_ENTRY_KIND}:${pub}:${d}`;

/** B.3: created_at = max(now, the highest created_at seen for this `d` + 1). */
export function pcalCreatedAt(now: number, highestSeen?: number): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('pcal: bad clock');
  return highestSeen === undefined ? now : Math.max(now, highestSeen + 1);
}

// ---- plaintext ----

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(o).every((k) => allowed.includes(k));
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const maxText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const summaryText = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= SUMMARY_MAX;
const statusOf = (v: unknown): v is 'confirmed' | 'cancelled' => v === 'confirmed' || v === 'cancelled';

/** A strict calendar time: `{date}` or `{date, time, tz}`, and no other keys. */
function calendarTime(v: unknown): CalendarTime | undefined {
  if (!isRecord(v) || typeof v.date !== 'string' || !isCalendarDate(v.date)) return;
  const keys = Object.keys(v);
  if (keys.length === 1) return { date: v.date };
  if (keys.length !== 3 || !onlyKeys(v, ['date', 'time', 'tz'])) return;
  if (typeof v.time !== 'string' || !TIME.test(v.time) || typeof v.tz !== 'string' || !ZONE.test(v.tz)) return;
  return { date: v.date, time: v.time, tz: v.tz };
}

const OVERRIDE_KEYS = ['recurrenceId', 'summary', 'description', 'location', 'start', 'end', 'status'] as const;
const ENTRY_KEYS = ['v', 'summary', 'start', 'end', 'rrule', 'location', 'description', 'status', 'overrides', 'rev'] as const;
const META_KEYS = ['v', 'title', 'rev', 'live', 'stopped'] as const;

function override(v: unknown): PcalOverride | undefined {
  if (!isRecord(v) || !onlyKeys(v, OVERRIDE_KEYS)) return; // participants and reminders are never shared, here either
  if (typeof v.recurrenceId !== 'string' || !isCalendarDate(v.recurrenceId)) return;
  const out: PcalOverride = { recurrenceId: v.recurrenceId };
  if ('summary' in v) { if (!summaryText(v.summary)) return; out.summary = v.summary; }
  if ('description' in v) { if (!maxText(v.description, DESCRIPTION_MAX)) return; out.description = v.description; }
  if ('location' in v) { if (!maxText(v.location, LOCATION_MAX)) return; out.location = v.location; }
  if ('start' in v) { const t = calendarTime(v.start); if (!t) return; out.start = t; }
  if ('end' in v) { const t = calendarTime(v.end); if (!t) return; out.end = t; }
  if ('status' in v) { if (!statusOf(v.status)) return; out.status = v.status; }
  return out;
}

/** The entry as a calendar event for projection and checks (recurrence.ts); `eventId` is the entry's `d`. */
export function pcalEntryEvent(entry: PcalEntry, d: string): CalendarEvent {
  return {
    eventId: d,
    summary: entry.summary,
    start: entry.start,
    status: entry.status,
    ...(entry.end ? { end: entry.end } : {}),
    ...(entry.rrule !== undefined ? { rrule: entry.rrule } : {}),
    ...(entry.location !== undefined ? { location: entry.location } : {}),
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.overrides?.length ? { overrides: entry.overrides as EventOverride[] } : {}),
  };
}

/** A parsed entry object, strictly: undefined for anything out of shape, out of bounds or not a valid calendar event (times, repeat, overrides). */
export function readPcalEntry(value: unknown): PcalEntry | undefined {
  if (!isRecord(value) || !onlyKeys(value, ENTRY_KEYS) || value.v !== 1) return;
  if (!summaryText(value.summary) || !statusOf(value.status) || !counter(value.rev)) return;
  const start = calendarTime(value.start);
  if (!start) return;
  const entry: PcalEntry = { v: 1, summary: value.summary, start, status: value.status, rev: value.rev };
  if ('end' in value) { const end = calendarTime(value.end); if (!end) return; entry.end = end; }
  if ('rrule' in value) {
    if (typeof value.rrule !== 'string' || value.rrule.length === 0 || value.rrule.length > RRULE_MAX) return;
    try { parseRRule(value.rrule); } catch { return; }
    entry.rrule = value.rrule;
  }
  if ('location' in value) { if (!maxText(value.location, LOCATION_MAX)) return; entry.location = value.location; }
  if ('description' in value) { if (!maxText(value.description, DESCRIPTION_MAX)) return; entry.description = value.description; }
  if ('overrides' in value) {
    if (!Array.isArray(value.overrides) || value.overrides.length > PCAL_OVERRIDES_MAX) return;
    const overrides: PcalOverride[] = [];
    for (const raw of value.overrides) { const o = override(raw); if (!o) return; overrides.push(o); }
    entry.overrides = overrides;
  }
  try { validateCalendarEvent(pcalEntryEvent(entry, '0'.repeat(32))); } catch { return; }
  return entry;
}

/** An entry's plaintext, or undefined: not JSON, out of shape, or over 16 KiB in UTF-8. */
export function parsePcalEntry(text: string): PcalEntry | undefined {
  if (typeof text !== 'string' || utf8Bytes(text) > PCAL_ENTRY_MAX_BYTES) return;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  return readPcalEntry(value);
}

/** The plaintext the publisher seals for an entry. Throws `PcalSizeError` over 16 KiB and `RangeError` for an entry that does not validate. */
export function encodePcalEntry(entry: PcalEntry): string {
  const checked = readPcalEntry(JSON.parse(JSON.stringify(entry)));
  if (!checked) throw new RangeError('pcal: invalid entry');
  const text = JSON.stringify(checked);
  if (utf8Bytes(text) > PCAL_ENTRY_MAX_BYTES) throw new PcalSizeError('entry over 16 KiB');
  return text;
}

/** A parsed meta object, strictly. A `stopped` meta lists nothing live, whatever it says. */
export function readPcalMeta(value: unknown): PcalMeta | undefined {
  if (!isRecord(value) || !onlyKeys(value, META_KEYS) || value.v !== 1) return;
  if (typeof value.title !== 'string' || value.title.length < 1 || value.title.length > PCAL_TITLE_MAX || !counter(value.rev)) return;
  if (!Array.isArray(value.live) || value.live.length > PCAL_LIVE_MAX) return;
  const live: string[] = [];
  for (const d of value.live) {
    if (typeof d !== 'string' || !HEX32.test(d) || live.includes(d)) return;
    live.push(d);
  }
  if ('stopped' in value && value.stopped !== true) return;
  return value.stopped === true ? { v: 1, title: value.title, rev: value.rev, live: [], stopped: true } : { v: 1, title: value.title, rev: value.rev, live };
}

export function parsePcalMeta(text: string): PcalMeta | undefined {
  if (typeof text !== 'string' || text.length > PCAL_CONTENT_MAX) return;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return; }
  return readPcalMeta(value);
}

export function encodePcalMeta(meta: PcalMeta): string {
  const checked = readPcalMeta(JSON.parse(JSON.stringify(meta)));
  if (!checked) throw new RangeError('pcal: invalid meta');
  return JSON.stringify(checked);
}

/** JSON with every object's keys sorted, so equal values hash equally whatever order they were built in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The change marker the reader keeps (B.8): SHA-256 of the entry's canonical JSON without `rev`, 64 hex. A new link or a re-publish of the same details gives the same hash. */
export function pcalPlaintextHash(entry: PcalEntry): string {
  const { rev: _rev, ...rest } = entry;
  return toHex(sha256(utf8(canonicalJson(rest))));
}

export function utf8Bytes(text: string): number {
  return utf8(text).length;
}

// ---- events ----

/** The two clear tags, exactly `[["d", <32 hex>], ["n", "<epoch>"]]`; undefined for anything else. */
export function readPcalTags(event: Pick<SignedEvent, 'tags'>): { d: string; n: number } | undefined {
  const tags = event.tags;
  if (tags.length !== 2) return;
  const [d, n] = tags;
  if (!d || !n || d.length !== 2 || n.length !== 2 || d[0] !== 'd' || n[0] !== 'n') return;
  if (!HEX32.test(d[1]!) || !N_TAG.test(n[1]!)) return;
  const epoch = Number(n[1]);
  return isPcalEpoch(epoch) ? { d: d[1]!, n: epoch } : undefined;
}

export interface PcalEvent {
  event: VerifiedEvent;
  kind: PcalKind;
  d: string;
  n: number;
}

/** True when the unverified fields are those of a 30871/30872 by `pub` with the two tags: cheap, and checked before any signature. */
function shapeOf(raw: unknown, pub: string, kind?: PcalKind): SignedEvent | undefined {
  const event = pickEvent(raw);
  if (!event || event.pubkey !== pub || event.created_at < 0 || !Number.isSafeInteger(event.created_at)) return;
  if (event.kind !== PCAL_ENTRY_KIND && event.kind !== PCAL_META_KIND) return;
  if (kind !== undefined && event.kind !== kind) return;
  if (event.content.length === 0 || event.content.length > PCAL_CONTENT_MAX || !readPcalTags(event)) return;
  return event;
}

/** A raw event checked as a private calendar event of `pub`: shape, the two tags, the kind and the signature against `pub`. */
export function verifyPcalEvent(raw: unknown, pub: string, kind?: PcalKind, cache?: VerifyCache): PcalEvent | undefined {
  const shaped = shapeOf(raw, pub, kind);
  if (!shaped) return;
  const event = verifySignedEvent(shaped, cache);
  const tags = event && readPcalTags(event);
  if (!event || !tags) return;
  return { event, kind: event.kind as PcalKind, d: tags.d, n: tags.n };
}

const newestFirst = (a: Pick<SignedEvent, 'created_at' | 'id'>, b: Pick<SignedEvent, 'created_at' | 'id'>): number =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The order of B.8's meta choice: the highest `n` first, then the newest `created_at`, then NIP-01's lower id. */
export function pcalMetaOrder(a: { n: number; event: Pick<SignedEvent, 'created_at' | 'id'> }, b: { n: number; event: Pick<SignedEvent, 'created_at' | 'id'> }): number {
  return b.n - a.n || newestFirst(a.event, b.event);
}

/**
 * Every valid meta of `pub` among `raws`, in B.8's order (highest `n`, then newest, then lower id). Signatures are checked only as far as `accept` needs:
 * the first one it takes ends the walk. Without `accept`, the newest valid meta.
 */
export function newestPcalMeta(pub: string, raws: Iterable<unknown>, accept: (meta: PcalEvent) => boolean = () => true, cache?: VerifyCache): PcalEvent | undefined {
  const sorted: { n: number; event: SignedEvent }[] = [];
  for (const raw of raws) {
    const event = shapeOf(raw, pub, PCAL_META_KIND);
    if (event) sorted.push({ n: readPcalTags(event)!.n, event });
  }
  sorted.sort(pcalMetaOrder);
  for (const { event } of sorted) {
    const checked = verifyPcalEvent(event, pub, PCAL_META_KIND, cache);
    if (checked && accept(checked)) return checked;
  }
  return undefined;
}

/** "Gone" (B.3, B-3): an entry is gone when the newest meta does not list it. */
export const isPcalGone = (d: string, meta: Pick<PcalMeta, 'live'>): boolean => !meta.live.includes(d);

/** Open a verified entry with the read key of its epoch, or undefined: a different key, any tampering, or a plaintext that is not a valid entry. */
export function openPcalEntry(e: PcalEvent, readKey: Uint8Array): PcalEntry | undefined {
  if (e.kind !== PCAL_ENTRY_KIND) return;
  try {
    return parsePcalEntry(openPcal(e.event.content, readKey, { kind: e.kind, pub: e.event.pubkey, d: e.d, n: e.n }));
  } catch {
    return undefined;
  }
}

export function openPcalMeta(e: PcalEvent, readKey: Uint8Array): PcalMeta | undefined {
  if (e.kind !== PCAL_META_KIND) return;
  try {
    return parsePcalMeta(openPcal(e.event.content, readKey, { kind: e.kind, pub: e.event.pubkey, d: e.d, n: e.n }));
  } catch {
    return undefined;
  }
}

// ---- signing (for the publisher) ----

function sign(template: { kind: number; created_at: number; tags: string[][]; content: string }, sk: Uint8Array): SignedEvent {
  if (sk.length !== 32) throw new Error('pcal: secret key must be 32 bytes');
  if (!Number.isSafeInteger(template.created_at) || template.created_at < 0) throw new Error('pcal: bad created_at');
  const signed = pickEvent(finalizeEvent(template, sk));
  if (!signed) throw new Error('pcal: signing produced an invalid event');
  return signed;
}

export interface PcalSealArgs {
  /** The calendar secret key, 32 bytes. */
  sk: Uint8Array;
  d: string;
  n: number;
  /** The read key of epoch `n`, 32 bytes. */
  readKey: Uint8Array;
  createdAt: number;
  rng: Rng;
}

/** Seal and sign one 30871/30872 with the calendar key: exactly the two clear tags, base64 content. */
export function signPcalEvent(kind: PcalKind, plaintext: string, args: PcalSealArgs): SignedEvent {
  if (!HEX32.test(args.d) || !isPcalEpoch(args.n)) throw new Error('pcal: bad d or n');
  const pub = pcalPub(args.sk);
  const content = sealPcal(plaintext, args.readKey, { kind, pub, d: args.d, n: args.n }, args.rng);
  return sign({ kind, created_at: args.createdAt, tags: [['d', args.d], ['n', String(args.n)]], content }, args.sk);
}

/** A signed entry event (kind 30871). Throws `PcalSizeError` over 16 KiB. */
export const signPcalEntry = (entry: PcalEntry, args: PcalSealArgs): SignedEvent => signPcalEvent(PCAL_ENTRY_KIND, encodePcalEntry(entry), args);

/** A signed meta event (kind 30872). */
export const signPcalMeta = (meta: PcalMeta, args: PcalSealArgs): SignedEvent => signPcalEvent(PCAL_META_KIND, encodePcalMeta(meta), args);

/** The kind 5 for one entry address (never the meta): `["a","30871:<pub>:<d>"]` and `["k","30871"]`, signed by the calendar key. `createdAt` must be at least the entry's. */
export function signPcalDeletion(args: { sk: Uint8Array; d: string; createdAt: number }): SignedEvent {
  if (!HEX32.test(args.d)) throw new Error('pcal: bad d');
  const pub = pcalPub(args.sk);
  if (!HEX64.test(pub)) throw new Error('pcal: bad key');
  return sign({ kind: PCAL_DELETE_KIND, created_at: args.createdAt, tags: [['a', pcalEntryAddress(pub, args.d)], ['k', String(PCAL_ENTRY_KIND)]], content: '' }, args.sk);
}
