import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, HEX32, HEX64, toHex, utf8 } from '../bytes';
import type { Rng, SignedEvent } from '../ports';
import {
  canonicalJson, PCAL_DELETE_KIND, PCAL_ENTRY_KIND, PCAL_ENTRY_MAX_BYTES, PCAL_LIVE_MAX, PCAL_META_KIND, PCAL_OVERRIDES_MAX, PCAL_TOTAL_MAX_BYTES,
  pcalCreatedAt, pcalDKey, pcalEntryD, pcalMetaD, pcalPlaintextHash, pcalPub, PcalSizeError, signPcalDeletion, signPcalEntry, signPcalMeta, utf8Bytes,
  type PcalEntry, type PcalMeta, type PcalOverride,
} from './pcal-wire';
import { isPcalEpoch } from './pcal-cipher';
import { parseRRule, seriesEnd } from './recurrence';
import type { CalendarEvent, CalendarTime } from './types';
import { addDays } from './wall-time';

// Publishing a private shared calendar (spec 09 B.3–B.4, B.6): the pure half. From the calendar's folded events and the publisher device's record of what it sent, it
// works out what to sign and in which order: new and changed entries first; then the meta, whenever `live` or the title changes; then, for withdrawn entries, a kind 5
// each (after the meta that no longer lists them). It never touches the network: the app enqueues what it returns.

/** Entries whose end, or a series' last occurrence, is more than this many days past are withdrawn (M-6). */
export const PCAL_AGE_OUT_DAYS = 30;

/**
 * What the publisher device sent for one `d` (sealed profile meta `pcal-pub:<share item>`): this version's plaintext hash, `rev` and `created_at`, and `to`, the share
 * relays that took this version. `no`: share relays that refused this version for good (`invalid:`, or too large: the final review's Minor 2), so it is owed to them no
 * more and does not hold up what comes after it. `gone` once withdrawn (its kind 5 is owed or sent). A new version starts with `to` and `no` empty.
 */
export interface PcalSent { h: string; rev: number; at: number; to: string[]; no?: string[]; gone?: true }
/** A relay's answer that will not pass by itself (B.2): an AUTH demand, `blocked:` or `restricted:`, on a publication or a read; or `left`, a relay that is no longer
 * one of the family's (a stopped share can then never reach it). Kept for the share for good: the relay is never sent to or read from again for it. */
export type PcalRefusal = 'auth-required' | 'blocked' | 'restricted' | 'left';
/** The publisher device's record for one share (B.4). `n` is the epoch the entries were last published under. */
export interface PcalPubRecord {
  v: 2;
  pub: string;
  n: number;
  entries: Record<string, PcalSent>;
  meta: PcalSent | null;
  /** Share relays that refused this share for good, and how. Every event counts as delivered to them. */
  refusing: Record<string, PcalRefusal>;
  /** The terminal meta (`stopped: true`) and the deletions were planned under this record (B.6): nothing else is published for it. */
  stopped?: true;
  /** This device made the share, or its read-back has had every share relay that does not refuse answer to EOSE since it became the publisher (the final
   * review's Minor 1). Until then a relay that only timed out (lagging) may hold a newer `n`, so nothing is published (B-2). */
  checked?: true;
  /** The highest `created_at` and `rev` of the withdrawals pruned from `entries` (the final review's Minor 5): an item that comes back is signed above them. */
  floor?: { at: number; rev: number };
  /** Seconds of the last publication a relay took, for "Last sent". */
  lastSent?: number;
  /** The last failure, as a code the Share screen words. */
  lastError?: PcalFailure;
}
export type PcalFailure = 'refused' | 'unreachable' | 'auth-required';
export const emptyPcalRecord = (pub: string, n: number): PcalPubRecord => ({ v: 2, pub, n, entries: {}, meta: null, refusing: {} });

/** The share relays that still owe `sent`: they have not taken this version and have not refused the share for good. */
export const pcalOwed = (sent: PcalSent, relays: readonly string[], record: Pick<PcalPubRecord, 'refusing'>): string[] =>
  relays.filter((relay) => !sent.to.includes(relay) && !sent.no?.includes(relay) && !Object.hasOwn(record.refusing, relay));
/** Every entry, withdrawal and the meta in `record` has reached every share relay, or that relay refuses the share for good (B.4, B.6). */
export function pcalDelivered(record: PcalPubRecord, relays: readonly string[]): boolean {
  return [...Object.values(record.entries), ...(record.meta ? [record.meta] : [])].every((sent) => pcalOwed(sent, relays, record).length === 0);
}

/**
 * The share relays that refuse live entries of this record, and how many each (the final review's Minor 2, kept in view): an entry is live when it is not withdrawn, and a relay
 * refuses it when `no` names it. A relay that refuses the whole share for good (`refusing`), or is no longer one of the share's, is not counted. The count falls to nothing
 * only when those entries are changed (a new version starts with `no` empty, as does every entry after a new link) or withdrawn: nothing else, such as another entry
 * being taken, ever clears it. Order of `relays`.
 */
export function pcalRefusedEntries(record: Pick<PcalPubRecord, 'entries' | 'refusing'>, relays: readonly string[]): { relay: string; count: number }[] {
  const live = Object.values(record.entries).filter((sent) => !sent.gone);
  return relays.flatMap((relay) => {
    const count = Object.hasOwn(record.refusing, relay) ? 0 : live.filter((sent) => sent.no?.includes(relay)).length;
    return count > 0 ? [{ relay, count }] : [];
  });
}

const counter = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const RELAY_TEXT = /^wss:\/\/[^\s]{1,250}$/;
const RELAYS_MAX = 16;
const relayList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= RELAYS_MAX && v.every((r) => typeof r === 'string' && RELAY_TEXT.test(r)) && new Set(v).size === v.length;
function readSent(v: unknown): PcalSent | undefined {
  if (typeof v !== 'object' || v === null) return;
  const o = v as Record<string, unknown>;
  if (typeof o.h !== 'string' || !HEX64.test(o.h) || !counter(o.rev) || !counter(o.at) || !relayList(o.to) || ('gone' in o && o.gone !== true) || ('no' in o && !relayList(o.no))) return;
  return { h: o.h, rev: o.rev, at: o.at, to: [...o.to], ...(Array.isArray(o.no) && o.no.length ? { no: [...o.no as string[]] } : {}), ...(o.gone ? { gone: true } : {}) };
}
const REFUSALS: readonly PcalRefusal[] = ['auth-required', 'blocked', 'restricted', 'left'];
/** A stored record, strictly; undefined for anything out of shape or of an older version (the publisher then starts afresh, seeded by the read-back). */
export function readPcalRecord(text: string | null): PcalPubRecord | undefined {
  if (!text) return;
  let o: Record<string, unknown>;
  try { o = JSON.parse(text) as Record<string, unknown>; } catch { return; }
  if (typeof o !== 'object' || o === null || o.v !== 2 || typeof o.pub !== 'string' || !HEX64.test(o.pub) || !isPcalEpoch(o.n)) return;
  if (typeof o.entries !== 'object' || o.entries === null || Array.isArray(o.entries)) return;
  const entries: Record<string, PcalSent> = {};
  for (const [d, raw] of Object.entries(o.entries as Record<string, unknown>)) { const s = readSent(raw); if (!HEX32.test(d) || !s) return; entries[d] = s; }
  const meta = o.meta === null ? null : readSent(o.meta);
  if (meta === undefined) return;
  if (typeof o.refusing !== 'object' || o.refusing === null || Array.isArray(o.refusing)) return;
  const refusing: Record<string, PcalRefusal> = {};
  const raw = Object.entries(o.refusing as Record<string, unknown>);
  if (raw.length > RELAYS_MAX) return;
  for (const [relay, why] of raw) { if (!RELAY_TEXT.test(relay) || !REFUSALS.includes(why as PcalRefusal)) return; refusing[relay] = why as PcalRefusal; }
  const floor = o.floor as Record<string, unknown> | undefined;
  if (floor !== undefined && (typeof floor !== 'object' || floor === null || !counter(floor.at) || !counter(floor.rev))) return;
  return {
    v: 2, pub: o.pub, n: o.n, entries, meta, refusing, ...(o.stopped === true ? { stopped: true } : {}), ...(o.checked === true ? { checked: true } : {}), ...(floor ? { floor: { at: floor.at as number, rev: floor.rev as number } } : {}),
    ...(counter(o.lastSent) ? { lastSent: o.lastSent } : {}),
    ...(o.lastError === 'refused' || o.lastError === 'unreachable' || o.lastError === 'auth-required' ? { lastError: o.lastError } : {}),
  };
}

// ---- the entry plaintext (B.3) ----

const DATE_MAX = '9999-12-31';
const endDate = (t: { start: CalendarTime; end?: CalendarTime }): string => (t.end ?? t.start).date;

/**
 * The entry for a folded event, without `rev`: only its details (summary, times, repeat, location, description, status and folded overrides). Never its audience,
 * participants, reminders, calendar or item id. At most 64 overrides; the oldest (past ones first) are dropped.
 */
export function pcalEntryOf(event: CalendarEvent): Omit<PcalEntry, 'rev'> {
  const overrides: PcalOverride[] = [...(event.overrides ?? [])].sort((a, b) => (a.recurrenceId < b.recurrenceId ? -1 : a.recurrenceId > b.recurrenceId ? 1 : 0))
    .slice(-PCAL_OVERRIDES_MAX).map((o) => ({
      recurrenceId: o.recurrenceId,
      ...(o.summary !== undefined ? { summary: o.summary } : {}),
      ...(o.description !== undefined ? { description: o.description } : {}),
      ...(o.location !== undefined ? { location: o.location } : {}),
      ...(o.start !== undefined ? { start: o.start } : {}),
      ...(o.end !== undefined ? { end: o.end } : {}),
      ...(o.status !== undefined ? { status: o.status } : {}),
    }));
  return {
    v: 1, summary: event.summary, start: event.start, status: event.status ?? 'confirmed',
    ...(event.end ? { end: event.end } : {}),
    ...(event.rrule !== undefined ? { rrule: event.rrule } : {}),
    ...(event.location !== undefined ? { location: event.location } : {}),
    ...(event.description !== undefined ? { description: event.description } : {}),
    ...(event.rrule !== undefined && overrides.length > 0 ? { overrides } : {}),
  };
}

/** Whether an event's end, or a series' last occurrence (cancelled ones too), is more than 30 days before `today` (M-6). An open-ended series never ages out, and
 * nor does a counted one too long to work out (`seriesEnd`: its cost is bounded, and over budget it counts as future). */
export function pcalAgedOut(event: CalendarEvent, today: string): boolean {
  const cutoff = addDays(today, -PCAL_AGE_OUT_DAYS);
  if (event.rrule === undefined) return endDate(event) < cutoff;
  let rule: ReturnType<typeof parseRRule>;
  try { rule = parseRRule(event.rrule); } catch { return false; }
  if (rule.until !== undefined && rule.until >= cutoff) return false;
  const end = seriesEnd(event).date;
  return end !== null && end !== 'open' && end < cutoff;
}

// ---- caps (M-5) ----

export type PcalCapRefusal = 'too-long' | 'full';
/** One event of a shared calendar, by its family item id. `copied`: a copy of an event from a followed calendar (it carries `source`, part C). A copy is the family's
 * view of someone else's event, so it is never published in a link-shared calendar: the plan leaves it out, and it counts for none of the caps. */
export interface PcalSource { item: string; event: CalendarEvent; copied?: boolean }
/** The sources a link-shared calendar publishes: all but the copies. */
export const pcalPublished = (sources: readonly PcalSource[]): PcalSource[] => sources.filter((s) => s.copied !== true);

/** The bytes an entry may be signed at: its plaintext with the largest `rev` (m4), so the check on save and the publisher measure alike. Throws for an invalid one. */
export const pcalEntryBytes = (event: CalendarEvent): number => utf8Bytes(JSON.stringify({ ...pcalEntryOf(event), rev: Number.MAX_SAFE_INTEGER }));

/** Live entries and their bytes in all, of the sources that are not aged out. */
function capTotals(sources: readonly PcalSource[], today: string): { count: number; total: number } {
  let count = 0, total = 0;
  for (const { event } of pcalPublished(sources)) {
    let bytes: number;
    try { bytes = pcalEntryBytes(event); } catch { continue; }
    if (pcalAgedOut(event, today)) continue;
    count++; total += bytes;
  }
  return { count, total };
}
/** The caps of a calendar as it is (B.3, M-5): an entry over 16 KiB (`too-long`), more than 256 live entries or 2 MiB in all (`full`; only with `today`, since aged-out
 * entries do not count). Share checks these (m3). */
export function pcalCapsBroken(sources: readonly PcalSource[], today?: string): PcalCapRefusal | null {
  for (const { event } of pcalPublished(sources)) { try { if (pcalEntryBytes(event) > PCAL_ENTRY_MAX_BYTES) return 'too-long'; } catch { /* not an entry the publisher sends */ } }
  if (today === undefined) return null;
  const { count, total } = capTotals(sources, today);
  return count > PCAL_LIVE_MAX || total > PCAL_TOTAL_MAX_BYTES ? 'full' : null;
}

/**
 * The caps on save into a shared calendar (M-5): the saved event's entry at most 16 KiB (`too-long`); at most 256 live entries and 2 MiB of entry plaintext in all
 * (`full`). `sources` is the calendar's events as they would be after the save; `saved` the item being saved; aged-out entries do not count. `before` is the saved
 * item's event in this calendar before the save (null when it is new to the calendar): a calendar already over the caps then refuses only a save that raises the
 * count or the total, so shortening or cancelling an event is never refused (m3). Without it, any save over the caps refuses. A copy (`copied`) is never published,
 * so saving one is never refused, and copies count for nothing.
 */
export function pcalCapRefusal(sources: readonly PcalSource[], saved: string, today: string, before?: PcalSource | null): PcalCapRefusal | null {
  if (sources.some((s) => s.item === saved && s.copied === true)) return null;
  for (const { item, event } of pcalPublished(sources)) {
    if (item !== saved) continue;
    try { if (pcalEntryBytes(event) > PCAL_ENTRY_MAX_BYTES) return 'too-long'; } catch { /* the publisher skips it */ }
  }
  const after = capTotals(sources, today);
  if (after.count <= PCAL_LIVE_MAX && after.total <= PCAL_TOTAL_MAX_BYTES) return null;
  if (before === undefined) return 'full';
  const others = sources.filter((s) => s.item !== saved);
  const prior = capTotals(before ? [...others, before] : others, today);
  return after.count > prior.count || after.total > prior.total ? 'full' : null;
}

// ---- the plan (B.4) ----

/** One thing to send, in order, to `relays` (the share relays that still owe it and do not already have it queued). `key` is the address it replaces in the queue:
 * `e:<d>` for an entry and its kind 5, `m` for the meta. */
export interface PcalOutgoing { key: string; kind: typeof PCAL_ENTRY_KIND | typeof PCAL_META_KIND | typeof PCAL_DELETE_KIND; d: string; event: SignedEvent; h: string; rev: number; relays: string[] }
/** One version of one address, as the queue knows it. */
export type PcalVersion = Pick<PcalOutgoing, 'key' | 'kind' | 'h' | 'rev'>;
export interface PcalPlanInput {
  sk: string;
  /** The epoch to publish under and the read key to seal with (64 hex). For Stop, the caller passes the highest `n` seen (M4) and the newest read key it holds. */
  n: number;
  readKey: string;
  title: string;
  sources: readonly PcalSource[];
  record: PcalPubRecord | undefined;
  /** The share's relays (B.2): delivery is per relay. */
  relays: readonly string[];
  /** The share relays whose queue already holds this exact version: it is not signed again for them (M2). */
  queued?: (version: PcalVersion) => ReadonlySet<string>;
  /** The highest created_at the read-back saw for each `d` (B.3), and every `d` it found live on the relays. */
  seen?: ReadonlyMap<string, number>;
  today: string;
  now: number;
  rng: Rng;
  /** `publish` (the default), or `stop`: a meta with `stopped: true` and nothing live, then a kind 5 for every entry address (B.6), also those the read-back found
   * that this record never held (m2). */
  mode?: 'publish' | 'stop';
}
export interface PcalPlan {
  outgoing: PcalOutgoing[];
  record: PcalPubRecord;
  /** The record differs from the one given: write it before enqueueing. */
  changed: boolean;
  /** Item ids left out: their entry is over 16 KiB, or the caps were reached (saving refuses these first; this is the publisher's own guard). Copies are not counted. */
  skipped: string[];
}

const metaHash = (title: string, live: readonly string[], stopped: boolean): string => toHex(sha256(utf8(canonicalJson({ title, live, ...(stopped ? { stopped: true } : {}) }))));
/** A withdrawal of an entry this device never held (m2): its hash is unknown. */
const UNKNOWN_H = '0000000000000000000000000000000000000000000000000000000000000000';

/**
 * What to sign and send next, and the record as it will be once it is enqueued. An unchanged version is signed again only for the share relays that still owe it and
 * have no copy of it queued (after a reload, say), with its own `rev` and `created_at`; one every relay has (or refuses for good) is left alone.
 */
export function planPcalPublish(input: PcalPlanInput): PcalPlan {
  const sk = fromHex(input.sk), readKey = fromHex(input.readKey), dKey = pcalDKey(sk), pub = pcalPub(sk), n = input.n;
  const old = input.record && input.record.pub === pub ? input.record : emptyPcalRecord(pub, n);
  const renewed = old.n !== n;
  const record: PcalPubRecord = { ...old, n, entries: { ...old.entries }, refusing: { ...old.refusing } };
  /** The relays to send this version to: those that owe it, less those that have it queued. */
  const need = (version: PcalVersion, sent: PcalSent): string[] => {
    const queued = input.queued?.(version);
    return pcalOwed(sent, input.relays, record).filter((relay) => !queued?.has(relay));
  };
  // An address this record no longer holds may have been withdrawn and pruned (Minor 5): its new version goes above the floor.
  const seen = (d: string, prior: PcalSent | null | undefined): number | undefined => {
    const values = [prior?.at, input.seen?.get(d), prior ? undefined : old.floor?.at].filter((v): v is number => v !== undefined);
    return values.length ? Math.max(...values) : undefined;
  };
  const entries: PcalOutgoing[] = [], deletions: PcalOutgoing[] = [], skipped: string[] = [];
  const live: string[] = [];
  if (input.mode !== 'stop') {
    let total = 0;
    // Copies of events from followed calendars are never published (and not counted as skipped): one already sent is withdrawn below, as one moved out would be.
    const sources = pcalPublished(input.sources).sort((a, b) => (a.item < b.item ? -1 : 1));
    for (const { item, event } of sources) {
      if (pcalAgedOut(event, input.today)) continue;
      const d = pcalEntryD(dKey, item), body = pcalEntryOf(event), prior = old.entries[d];
      let bytes: number;
      try { bytes = pcalEntryBytes(event); } catch { skipped.push(item); continue; }
      if (bytes > PCAL_ENTRY_MAX_BYTES || live.length >= PCAL_LIVE_MAX || total + bytes > PCAL_TOTAL_MAX_BYTES) { skipped.push(item); continue; }
      const h = pcalPlaintextHash({ ...body, rev: 0 });
      const same = prior && !prior.gone && prior.h === h && !renewed;
      const rev = same ? prior.rev : (prior?.rev ?? old.floor?.rev ?? 0) + 1, at = same ? prior.at : pcalCreatedAt(input.now, seen(d, prior));
      const sent: PcalSent = same ? prior : { h, rev, at, to: [] };
      const version: PcalVersion = { key: `e:${d}`, kind: PCAL_ENTRY_KIND, h, rev };
      const to = need(version, sent);
      if (to.length > 0) {
        let signed: SignedEvent;
        try { signed = signPcalEntry({ ...body, rev }, { sk, d, n, readKey, createdAt: at, rng: input.rng }); }
        catch (error) { if (error instanceof PcalSizeError || error instanceof RangeError) { skipped.push(item); continue; } throw error; }
        entries.push({ ...version, d, event: signed, relays: to });
      }
      live.push(d); total += bytes;
      record.entries[d] = sent;
    }
  }
  const stopped = input.mode === 'stop';
  const withdraw = (d: string, prior: PcalSent | undefined): void => {
    const sent: PcalSent = prior?.gone ? prior : { h: prior?.h ?? UNKNOWN_H, rev: prior?.rev ?? 0, at: pcalCreatedAt(input.now, seen(d, prior)), to: [], gone: true };
    record.entries[d] = sent;
    const version: PcalVersion = { key: `e:${d}`, kind: PCAL_DELETE_KIND, h: sent.h, rev: sent.rev };
    const to = need(version, sent);
    if (to.length > 0) deletions.push({ ...version, d, event: signPcalDeletion({ sk, d, createdAt: sent.at }), relays: to });
  };
  // Withdrawn: in the record but not live now (deleted, moved out, aged out, or stopped).
  for (const [d, prior] of Object.entries(old.entries)) if (!live.includes(d)) withdraw(d, prior);
  const metaD = pcalMetaD(dKey);
  // m2: Stop also deletes every entry the read-back found on the relays, which a takeover's record may never have held. Never the meta.
  if (stopped) for (const d of input.seen?.keys() ?? []) if (d !== metaD && HEX32.test(d) && !Object.hasOwn(old.entries, d)) withdraw(d, undefined);
  // Minor 5: a withdrawal every share relay has (or refuses) is dropped from the record, so the record stays bounded by the live set; and of those still owed
  // (a relay that never answers), at most PCAL_LIVE_MAX are kept, the oldest dropped first. Their created_at and rev stay as the floor. Not for Stop, which
  // finishes on what its record holds.
  if (!stopped) {
    const drop = (d: string, sent: PcalSent): void => {
      delete record.entries[d];
      record.floor = { at: Math.max(record.floor?.at ?? 0, sent.at), rev: Math.max(record.floor?.rev ?? 0, sent.rev) };
    };
    for (const [d, sent] of Object.entries(record.entries)) if (sent.gone && pcalOwed(sent, input.relays, record).length === 0) drop(d, sent);
    const owed = Object.entries(record.entries).filter(([, sent]) => sent.gone).sort((a, b) => a[1].at - b[1].at || (a[0] < b[0] ? -1 : 1));
    for (const [d, sent] of owed.slice(0, Math.max(0, owed.length - PCAL_LIVE_MAX))) drop(d, sent);
  }
  live.sort();
  const mh = metaHash(input.title, live, stopped);
  const metaSame = old.meta !== null && old.meta.h === mh && !renewed;
  const outgoing = [...entries];
  {
    const prior = old.meta;
    const rev = metaSame ? prior!.rev : (prior?.rev ?? 0) + 1, at = metaSame ? prior!.at : pcalCreatedAt(input.now, seen(metaD, prior));
    const sent: PcalSent = metaSame ? prior! : { h: mh, rev, at, to: [] };
    record.meta = sent;
    const version: PcalVersion = { key: 'm', kind: PCAL_META_KIND, h: mh, rev };
    const to = need(version, sent);
    if (to.length > 0) {
      const meta: PcalMeta = { v: 1, title: input.title, rev, live: stopped ? [] : live, ...(stopped ? { stopped: true as const } : {}) };
      outgoing.push({ ...version, d: metaD, event: signPcalMeta(meta, { sk, d: metaD, n, readKey, createdAt: at, rng: input.rng }), relays: to });
    }
  }
  outgoing.push(...deletions);
  if (stopped) record.stopped = true;
  return { outgoing, record, changed: JSON.stringify(record) !== JSON.stringify(input.record ?? null), skipped };
}

/** The record once `relay` took `sent` (B.4: "enqueued" and "a relay took it" are kept apart, so a reload between them sends it again, to that relay only). */
export function pcalMarkSent(record: PcalPubRecord, sent: Pick<PcalOutgoing, 'kind' | 'd' | 'h' | 'rev'>, relay: string, now: number): PcalPubRecord {
  const next: PcalPubRecord = { ...record, entries: { ...record.entries }, lastSent: now };
  delete next.lastError;
  const took = (prior: PcalSent): PcalSent => (prior.to.includes(relay) ? prior : { ...prior, to: [...prior.to, relay] });
  if (sent.kind === PCAL_META_KIND) { if (next.meta && next.meta.h === sent.h && next.meta.rev === sent.rev) next.meta = took(next.meta); return next; }
  const prior = next.entries[sent.d];
  if (prior && prior.rev === sent.rev && prior.h === sent.h && (sent.kind === PCAL_DELETE_KIND) === (prior.gone === true)) next.entries[sent.d] = took(prior);
  return next;
}
/** The record once `relay` refused this version of one event for good (`invalid:`, too large; the final review's Minor 2): that version is owed to it no more. */
export function pcalEventRefused(record: PcalPubRecord, sent: Pick<PcalOutgoing, 'kind' | 'd' | 'h' | 'rev'>, relay: string): PcalPubRecord {
  const next: PcalPubRecord = { ...record, entries: { ...record.entries }, lastError: 'refused' };
  const refuse = (prior: PcalSent): PcalSent => (prior.no?.includes(relay) ? prior : { ...prior, no: [...prior.no ?? [], relay] });
  if (sent.kind === PCAL_META_KIND) { if (next.meta && next.meta.h === sent.h && next.meta.rev === sent.rev) next.meta = refuse(next.meta); return next; }
  const prior = next.entries[sent.d];
  if (prior && prior.rev === sent.rev && prior.h === sent.h && (sent.kind === PCAL_DELETE_KIND) === (prior.gone === true)) next.entries[sent.d] = refuse(prior);
  return next;
}
/** The record once `relay` refused the share for good (M2, M3): it is owed nothing from now on. */
export function pcalRefused(record: PcalPubRecord, relay: string, why: PcalRefusal): PcalPubRecord {
  return record.refusing[relay] === why ? record : { ...record, refusing: { ...record.refusing, [relay]: why } };
}
