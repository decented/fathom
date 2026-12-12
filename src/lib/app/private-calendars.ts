import { HEX64, fromHex, toHex } from '../core/bytes';
import type { CommunityEvent } from '../core/calendar/community';
import { lineText } from '../core/calendar/community-text';
import { isPcalEpoch } from '../core/calendar/pcal-cipher';
import type { PcalLink } from '../core/calendar/pcal-link';
import {
  encodePcalEntry, newestPcalMeta, openPcalEntry, openPcalMeta, pcalEntryEvent, pcalPlaintextHash, PCAL_ENTRY_KIND, PCAL_LIVE_MAX, PCAL_TOTAL_MAX_BYTES, readPcalTags,
  utf8Bytes, verifyPcalEvent, type PcalEntry, type PcalEvent, type PcalMeta,
} from '../core/calendar/pcal-wire';
import { addDays, isWallTime, wallToInstant } from '../core/calendar';
import { pickEvent, type VerifyCache } from '../core/events/event';
import type { SignedEvent } from '../core/ports';
import {
  FOLLOWS_MAX, privateFollowId, readCacheFile, readCommunities, serial, writeCacheFile, writeCommunities, type CommunityReadResult, type CommunityView, type Follow,
  type PrivateFollow,
} from './communities';
import type { DeviceDb } from './device-db';

// Following a private shared calendar (spec 09 B.8): the reader side. The follow itself sits with the public ones in `communities:{profile}` (app/communities.ts); its read keys,
// one per epoch held, are sealed in the profile's meta under `pcal-follow:<follow id>` and reach this module only through `PcalKeyPort` (the session's narrow read and write).
// Nothing here is synced, sent or exported. Every event is checked against the follow's `pub`, and opened here in the page with the held key for its `n`, never in the worker.
//
// What a read shows:
//  - the newest meta that opens (highest `n`, then newest, then lower id) names the live entries; an entry not in `live` is gone;
//  - a listed entry whose events are there but none opens is counted and hidden;
//  - a validly signed meta with an `n` above the held one: "This calendar's code has changed" (the follow remembers it as `seenN`);
//  - a meta that is ever seen `stopped` makes the follow stopped for good (`stopped`), because a thief with the old calendar key could sign a newer one.
// The cache keeps signed ciphertext only: the meta that opened and, for each live `d`, the newest event that opens under a held key (so a re-publish under a code this profile
// does not hold never replaces what it has already seen), within 256 entries and 2 MiB of plaintext. It is verified and opened again on every load.

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;

/** The session's sealed meta for one follow's keys (`Fathom.privateCalendarKeys`, `setPrivateCalendarKeys`). */
export interface PcalKeyPort {
  read(followId: string): Promise<string | null>;
  /** False when nothing was written (the session cannot write now). */
  write(followId: string, value: string | null): Promise<boolean>;
}

/** The read keys a follow holds, by epoch. */
export type HeldKeys = ReadonlyMap<number, Uint8Array>;

/** At most this many epochs' keys are kept per follow; the oldest go first. */
export const HELD_KEYS_MAX = 16;

/** The keys in a sealed value `{"v":1,"keys":{"<n>":"<64 hex>"}}`; anything unreadable is no keys. */
export function parseHeldKeys(text: string | null): Map<number, Uint8Array> {
  const keys = new Map<number, Uint8Array>();
  if (text === null) return keys;
  try {
    const value = JSON.parse(text) as { v?: unknown; keys?: unknown };
    if (value.v !== 1 || typeof value.keys !== 'object' || value.keys === null || Array.isArray(value.keys)) return keys;
    for (const [n, hex] of Object.entries(value.keys as Record<string, unknown>)) {
      const epoch = Number(n);
      if (String(epoch) === n && isPcalEpoch(epoch) && typeof hex === 'string' && HEX64.test(hex)) keys.set(epoch, fromHex(hex, 32));
    }
  } catch { /* no keys */ }
  return keys;
}

function heldKeysText(keys: ReadonlyMap<number, string>): string {
  const kept = [...keys.entries()].sort((a, b) => b[0] - a[0]).slice(0, HELD_KEYS_MAX);
  return JSON.stringify({ v: 1, keys: Object.fromEntries(kept.map(([n, hex]) => [String(n), hex])) });
}

/** The keys a follow holds; none when the session has none or cannot read them. */
export async function readHeldKeys(port: PcalKeyPort | undefined, followId: string): Promise<Map<number, Uint8Array>> {
  return (await readHeldKeysKnown(port, followId)) ?? new Map();
}

/** The keys a follow holds, or null when they cannot be looked at now (no session, or it cannot be read): only a known empty set means the key is lost (B1-M1). */
export async function readHeldKeysKnown(port: PcalKeyPort | undefined, followId: string): Promise<Map<number, Uint8Array> | null> {
  if (!port) return null;
  try { return parseHeldKeys(await port.read(followId)); } catch { return null; }
}

export type PrivateFollowResult =
  | { ok: true; follow: PrivateFollow; added: boolean; updated: boolean }
  | { ok: false; reason: 'limit' | 'keys' };

/**
 * Follow a private calendar by its code. The key is sealed first, then the follow is saved, so no follow exists without its key. A code whose `pub` is already followed adds its
 * key; when its `n` is higher it also moves the follow to that `n` and the code's relays (copies and cache are kept); a lower `n` changes nothing. The layer starts on.
 */
export function addPrivateFollow(db: Settings, profileId: string, link: PcalLink, now: number, port: PcalKeyPort): Promise<PrivateFollowResult> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    const id = privateFollowId(link.pub);
    const held = state.follows.find((f): f is PrivateFollow => f.id === id && f.type === 'private');
    if (!held && state.follows.length >= FOLLOWS_MAX) return { ok: false, reason: 'limit' };
    if (held && link.n < held.n) return { ok: true, follow: held, added: false, updated: false };
    const text = await port.read(id).catch(() => null);
    const current = parseHeldKeys(text);
    const hex = new Map([...current.entries()].map(([n, key]) => [n, toHex(key)]));
    const stored = hex.get(link.n) !== link.key;
    if (stored) {
      hex.set(link.n, link.key);
      if (!(await port.write(id, heldKeysText(hex)))) return { ok: false, reason: 'keys' };
    }
    if (held) {
      // The same code pasted again after its key was lost (a re-key does not carry keys yet) stores the key again and reads again.
      if (link.n === held.n) return { ok: true, follow: held, added: false, updated: stored };
      const next: PrivateFollow = { ...held, n: link.n, relays: [...link.relays] };
      if (next.seenN !== undefined && next.seenN <= next.n) delete next.seenN;
      await writeCommunities(db, profileId, { ...state, follows: state.follows.map((f) => (f.id === id ? next : f)) });
      return { ok: true, follow: next, added: false, updated: true };
    }
    const follow: PrivateFollow = { type: 'private', id, pub: link.pub, n: link.n, relays: [...link.relays], title: '', on: true, followedAt: now, readAt: null, failed: false };
    await writeCommunities(db, profileId, { ...state, follows: [...state.follows, follow] });
    return { ok: true, follow, added: true, updated: false };
  });
}

/** Unfollow a private calendar: its key is deleted first, then the follow, its cache and its copy links (`stopFollowing`). Throws when the key cannot be deleted now. */
export async function forgetPrivateKeys(port: PcalKeyPort | undefined, followId: string): Promise<void> {
  if (!port || !(await port.write(followId, null))) throw new Error('private calendar keys: not deleted');
}

// ---- projection ----

// A signature is checked at most once per event in a session (as core/calendar/community.ts does); bounded, and cleared when full.
const MEMO_MAX = 8192;
const memo: VerifyCache = new Set();
const checked = (): VerifyCache => { if (memo.size >= MEMO_MAX) memo.clear(); return memo; };

type FollowKeys = Pick<PrivateFollow, 'pub' | 'n' | 'stopped' | 'seenN'>;
interface Opened { meta: PcalMeta; event: PcalEvent }

function openedMeta(follow: Pick<PrivateFollow, 'pub'>, raw: Iterable<unknown>, keys: HeldKeys): Opened | undefined {
  let opened: Opened | undefined;
  newestPcalMeta(follow.pub, raw, (m) => {
    const key = keys.get(m.n);
    const meta = key && openPcalMeta(m, key);
    if (meta) opened = { meta, event: m };
    return meta !== undefined;
  }, checked());
  return opened;
}

/**
 * Whether any validly signed meta among `raw` that opens with a held key says stopped: stopped is "ever seen" (B.6), not "the newest says so". The key for the meta's own
 * `n` is tried first, then every other held key: the publisher sends its stopped meta under the highest `n` it has seen (M4, so a thief's higher `n` cannot hold it back),
 * sealed with the newest read key it holds, which a reader may hold under a lower `n`. One that no held key opens leaves the follow as it was ("code has changed").
 */
function seesStopped(follow: Pick<PrivateFollow, 'pub'>, raw: Iterable<unknown>, keys: HeldKeys): boolean {
  return newestPcalMeta(follow.pub, raw, (m) => {
    const own = keys.get(m.n);
    if (own !== undefined && openPcalMeta(m, own)?.stopped === true) return true;
    for (const [n, key] of keys) if (n !== m.n && openPcalMeta(m, key)?.stopped === true) return true;
    return false;
  }, checked()) !== undefined;
}

const newestFirst = (a: SignedEvent, b: SignedEvent): number => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Per live `d`: the newest entry that verifies against `pub` and opens with a held key; and how many listed `d`s had events but none opened. */
function openedEntries(follow: Pick<PrivateFollow, 'pub'>, live: readonly string[], raw: Iterable<unknown>, keys: HeldKeys): { entries: Map<string, { entry: PcalEntry; event: PcalEvent }>; unreadable: number } {
  const listed = new Set(live);
  const groups = new Map<string, SignedEvent[]>();
  for (const item of raw) {
    const event = pickEvent(item);
    if (!event || event.kind !== PCAL_ENTRY_KIND || event.pubkey !== follow.pub) continue;
    const tags = readPcalTags(event);
    if (!tags || !listed.has(tags.d)) continue;
    const group = groups.get(tags.d);
    if (group) group.push(event); else groups.set(tags.d, [event]);
  }
  const entries = new Map<string, { entry: PcalEntry; event: PcalEvent }>();
  let unreadable = 0;
  for (const d of live) {
    const group = groups.get(d);
    if (!group) continue;
    group.sort(newestFirst);
    let found: { entry: PcalEntry; event: PcalEvent } | undefined;
    for (const candidate of group) {
      const v = verifyPcalEvent(candidate, follow.pub, PCAL_ENTRY_KIND, checked());
      const key = v && keys.get(v.n);
      const entry = v && key && openPcalEntry(v, key);
      if (v && entry) { found = { entry, event: v }; break; }
    }
    if (found) entries.set(d, found); else unreadable++;
  }
  return { entries, unreadable };
}

/** An opened entry as the community layer shows it: the address is `30871:pub:d`, and `id` is the plaintext hash, so the change marks follow the details, never the event id. */
export function privateCommunityEvent(pub: string, d: string, entry: PcalEntry, createdAt: number): CommunityEvent | undefined {
  const base = {
    address: { kind: PCAL_ENTRY_KIND, publisher: pub, identifier: d } as const,
    id: pcalPlaintextHash(entry),
    createdAt,
    title: entry.summary,
    description: entry.description ?? '',
    ...(entry.location ? { location: entry.location } : {}),
    entry: pcalEntryEvent(entry, d),
  };
  if (!isWallTime(entry.start)) {
    return { ...base, allDay: true, startDate: entry.start.date, ...(entry.end ? { endDate: addDays(entry.end.date, 1) } : {}) };
  }
  const start = wallToInstant(entry.start);
  const end = entry.end && isWallTime(entry.end) ? wallToInstant(entry.end) : undefined;
  if (start === null || end === null) return undefined;
  return {
    ...base, allDay: false, startSeconds: Math.floor(start / 1000), startZone: entry.start.tz,
    ...(end !== undefined && entry.end && isWallTime(entry.end) ? { endSeconds: Math.floor(end / 1000), endZone: entry.end.tz } : {}),
  };
}

/** What a set of raw signed events says about one private follow with the keys it holds. `keysKnown` is false when the keys could not be looked at, so a missing key is not claimed. */
export function projectPrivate(follow: FollowKeys, raw: readonly unknown[], keys: HeldKeys, only?: string, keysKnown = true): CommunityView {
  const top = newestPcalMeta(follow.pub, raw, undefined, checked());
  const seen = Math.max(follow.seenN ?? 0, top?.n ?? 0);
  const opened = openedMeta(follow, raw, keys);
  const stopped = follow.stopped === true || opened?.meta.stopped === true || seesStopped(follow, raw, keys);
  const state = { unreadable: 0, newCode: seen > follow.n, stopped, noKey: keysKnown && !keys.has(follow.n) };
  if (!opened) return { calendar: undefined, events: [], private: state };
  const live = stopped ? [] : opened.meta.live;
  const wanted = only === undefined ? live : live.filter((d) => `${PCAL_ENTRY_KIND}:${follow.pub}:${d}` === only);
  const { entries, unreadable } = openedEntries(follow, wanted, raw, keys);
  const events: CommunityEvent[] = [];
  for (const d of wanted) {
    const found = entries.get(d);
    const event = found && privateCommunityEvent(follow.pub, d, found.entry, found.event.event.created_at);
    if (event) events.push(event);
  }
  return {
    calendar: { id: opened.event.event.id, title: opened.meta.title, members: wanted.map((d) => ({ kind: PCAL_ENTRY_KIND, publisher: follow.pub, identifier: d })), leftOut: 0, truncated: false },
    events,
    private: { ...state, unreadable },
  };
}

/**
 * The events worth keeping for a private follow: the meta that opened, then for each live `d` the newest entry that opens, newest first, within 256 entries and 2 MiB of
 * plaintext in all. Empty when no meta opens (the caller then keeps what it had).
 */
export function trimPrivateCache(follow: FollowKeys, raw: readonly unknown[], keys: HeldKeys): unknown[] {
  const opened = openedMeta(follow, raw, keys);
  if (!opened) return [];
  const live = follow.stopped || opened.meta.stopped || seesStopped(follow, raw, keys) ? [] : opened.meta.live;
  const { entries } = openedEntries(follow, live, raw, keys);
  const kept: unknown[] = [opened.event.event];
  let bytes = 0;
  const newest = [...entries.values()].sort((a, b) => newestFirst(a.event.event, b.event.event));
  for (const { entry, event } of newest) {
    const size = utf8Bytes(encodePcalEntry(entry));
    if (kept.length > PCAL_LIVE_MAX || bytes + size > PCAL_TOTAL_MAX_BYTES) continue;
    kept.push(event.event);
    bytes += size;
  }
  return kept;
}

/**
 * What the page tells the worker after the meta request (B.8 request 2): the `live` list of the newest meta, when it opens with a held key and is not stopped. Null (no second
 * request) when no meta is there, the newest names a code this profile does not hold, none opens, or the calendar is stopped.
 */
export function chooseLive(follow: FollowKeys, metas: readonly unknown[], keys: HeldKeys): string[] | null {
  if (follow.stopped || seesStopped(follow, metas, keys)) return null;
  const top = newestPcalMeta(follow.pub, metas, undefined, checked());
  const opened = openedMeta(follow, metas, keys);
  if (!top || !opened || opened.event.n < top.n || opened.meta.stopped || opened.meta.live.length === 0) return null;
  return [...opened.meta.live];
}

/**
 * A finished read of a private follow, merged with the cache as `recordRead` does for a public one. Complete when at least one relay ended with `eose`. The follow's sticky
 * `stopped` and its `seenN` move on from whatever validly signed meta was read; the title and "last updated" move on as for a public follow.
 */
export function recordPrivateRead(db: Settings, profileId: string, id: string, read: CommunityReadResult, keys: HeldKeys, now: number): Promise<CommunityView | undefined> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    const follow = state.follows.find((f): f is PrivateFollow => f.id === id && f.type === 'private');
    if (!follow) return undefined;
    const complete = read.relays.some((r) => r.outcome === 'eose');
    const cache = await readCacheFile(db, profileId);
    const top = newestPcalMeta(follow.pub, read.events, undefined, checked());
    const next: PrivateFollow = { ...follow };
    if (top && top.n > Math.max(follow.n, follow.seenN ?? 0)) next.seenN = top.n;
    // Any stopped meta in this read or the cache stops the follow for good, whatever newer one came with it.
    if (seesStopped(next, [...read.events, ...(cache[id] ?? [])], keys)) next.stopped = true;
    const kept = trimPrivateCache(next, [...read.events, ...(cache[id] ?? [])], keys);
    const view = projectPrivate(next, kept.length > 0 ? kept : cache[id] ?? [], keys);
    const found = top !== undefined;
    if (kept.length > 0) {
      cache[id] = kept;
      await writeCacheFile(db, profileId, cache);
      const title = lineText(view.calendar?.title ?? '').slice(0, 200);
      if (title) next.title = title;
    }
    // A read with no key for the follow's code opened nothing: it is not a successful read, whatever the relays said (B1-M1).
    if (complete && found && keys.has(next.n)) { next.readAt = now; next.failed = false; } else next.failed = true;
    await writeCommunities(db, profileId, { ...state, follows: state.follows.map((f): Follow => (f.id === id ? next : f)) });
    return view;
  });
}

/** What the cache holds for one private follow, verified and opened afresh; undefined when nothing usable is cached. */
export async function cachedPrivateView(db: Pick<Settings, 'setting'>, profileId: string, follow: Pick<PrivateFollow, 'id' | 'pub' | 'n' | 'stopped' | 'seenN'>, keys: HeldKeys, only?: string): Promise<CommunityView> {
  const cache = await readCacheFile(db, profileId);
  return projectPrivate(follow, cache[follow.id] ?? [], keys, only);
}
