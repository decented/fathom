import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex, utf8 } from '../core';
import { communityCalendarOf, communityEvents, communityMemberEvents, newestCommunityList, type CommunityCalendar, type CommunityEvent } from '../core/calendar/community';
import { lineText } from '../core/calendar/community-text';
import { canonicalCommunityRelays, COMMUNITY_RELAYS_MAX, type CommunityLink } from '../core/calendar/community-link';
import { isPcalEpoch } from '../core/calendar/pcal-cipher';
import { communitiesKey, communityCacheKey, type DeviceDb } from './device-db';
import { rememberCopyFollows } from './walk-allowances';

// The followed community calendars of one profile (C2, spec 09 §13): device-local, never synced or exported, kept in two plain device settings
// (`communities:${profile}` for the follows and copy links, `community-cache:${profile}` for the last good signed events). Both are defensive on read:
// anything that does not parse is empty, and a cached event is verified again by core/calendar/community.ts on every load, never trusted as stored.

type Settings = Pick<DeviceDb, 'setting' | 'putSetting'>;

export const FOLLOWS_MAX = 20;
export const COPIES_MAX = 1024;
/** Copies Fathom makes for children from one follow (spec 09 §13, C.2): beyond this, copying stops and the follow says so. */
export const AUTO_COPIES_MAX = 256;
/** Skipped events kept in one follow's sharing rule; the oldest are dropped first (C.4). */
export const SKIPS_MAX = 512;
export const SHARE_CHILDREN_MAX = 50;
export const CACHE_EVENTS_MAX = 256;
export const CACHE_BYTES_MAX = 256 * 1024;
/** Events of one follow the cache file is read for: a private follow keeps its meta and up to 256 entries (spec 09 B.8); a public one is trimmed to 256 before it is written. */
const CACHE_FILE_EVENTS_MAX = 257;
/** A layer that is on reads again when it opens after this long (D4). */
export const READ_MAX_AGE_SECONDS = 15 * 60;
const TITLE_MAX = 200;

/**
 * A followed calendar: `public` (C2, an NIP-52 calendar by its naddr) or `private` (spec 09 B.8, a shared calendar by its `fathom-calendar:` code). Saved follows from before
 * private calendars have no `type` and read as public. One list holds both, and the 20-follow limit counts both.
 */
export type Follow = PublicFollow | PrivateFollow;

interface FollowBase {
  /** Stable and URL-safe: a hash of the calendar's address (`31924:publisher:identifier`, or `pcal:<pub>` for a private calendar). */
  id: string;
  relays: string[];
  /** The calendar's own title once read; the link's identifier until then. */
  title: string;
  /** The layer is shown, and the relays are asked, only while this is true. */
  on: boolean;
  followedAt: number;
  /** When a read last succeeded (decimal seconds), or null. */
  readAt: number | null;
  /** The latest read attempt failed (the layer is then "Last updated {readAt}"). */
  failed: boolean;
  /** Sharing this calendar with chosen children (C.1): device-local, not secret. Absent when it is not shared. */
  share?: ShareRule;
}

/** The default (spec 09 §13, M-3): every event waits for the guardian. Automatic copying is a choice, and says what it means. */
export const DEFAULT_SHARE_MODE = 'check' as const;

/** An event the guardian chose not to share: it is offered again only when its content (`hash`) changes. */
export interface ShareSkip { address: string; hash: string }

/**
 * How a followed calendar is shared with children (spec 09 §13, C.1). The audience is not stored: it is the one the family record holds for these children (`beginCalendarAudience`).
 * The copies go in the family calendar, or in one of the guardian's own named calendars (spec C.1 "Optional", part A).
 */
export interface ShareRule {
  /** Child pubkeys, sorted. */
  children: string[];
  /** `check`: events wait for the guardian ("Let me check each event first", the default). `auto`: "Add every event automatically". */
  mode: 'check' | 'auto';
  /** Oldest first, at most 512. */
  skips: ShareSkip[];
  /**
   * The item id of one of the guardian's own named calendars (`cal.calendar`, part A) new copies are put in; absent puts them in the family calendar. A calendar that is gone, not the
   * guardian's, or shared outside the family by link (part B would publish the copies) is not used: the copy goes in the family calendar (`copyCalendar` in share.ts).
   */
  calendar?: string;
}

export interface PublicFollow extends FollowBase {
  type: 'public';
  publisher: string;
  identifier: string;
}

/** A private calendar followed by its code. The read keys are not here: they are sealed in the profile's meta (`pcal-follow:<id>`, app/private-calendars.ts). */
export interface PrivateFollow extends FollowBase {
  type: 'private';
  /** The calendar key's public key: every event is checked against it. */
  pub: string;
  /** The highest epoch whose read key this profile holds. */
  n: number;
  /** A meta marked stopped was seen: sticky, whatever is signed later (B.6). */
  stopped?: true;
  /** The highest epoch seen in a validly signed meta, when above `n`: the code has changed. */
  seenN?: number;
}

/** A family event copied from a community event, kept on this device only: `{owner, event}` names the family event. */
export interface CopyLink {
  owner: string;
  event: string;
  follow: string;
  /** `31922|31923:publisher:identifier` of the community event. */
  address: string;
  /** The id of the community event as the person last saw or took it. */
  seenId: string;
  /** When the organiser signed that version, when known: an older version than this never counts as a change (a relay that lags can serve one). */
  seenCreatedAt?: number;
  seenAt: number;
  /** The person saw that the community no longer lists this event and kept theirs. The notice stays hidden until the event is listed again with a new version. */
  gone?: boolean;
  /** Fathom made this copy for the children (sharing, C.2), so Fathom may keep it in step and withdraw it. A copy the person made by hand has no `auto`. */
  auto?: true;
  /** The hash of the copy's content as read back after Fathom saved it (C.4 `copiedHash`): a copy whose content still hashes to this is unedited. */
  copiedHash?: string;
  /** The hash of the community event's content when the copy was made or last brought up to date: a different hash is a change worth the guardian's attention. */
  sourceHash?: string;
  /** When the community event ends (seconds): a link whose source has ended may be evicted, no other. */
  endsAt?: number;
}

export interface CommunityState { follows: Follow[]; copies: CopyLink[] }
export interface CommunityView {
  calendar: CommunityCalendar | undefined;
  events: CommunityEvent[];
  /** A private follow's state (spec 09 B.8); absent for a public one. */
  private?: PrivateCalendarState;
}
export interface PrivateCalendarState {
  /** Listed entries that are there but cannot be opened (another key, a bad signature, damage): counted and hidden. */
  unreadable: number;
  /** A validly signed meta names a higher epoch than this profile holds: "This calendar's code has changed." */
  newCode: boolean;
  /** Sticky: "The organiser stopped sharing this calendar". */
  stopped: boolean;
  /** This profile holds no read key for the follow's code (a key lost, for example by a re-key that could not carry it): "Paste this calendar's code again to keep reading it". Never set while the keys cannot be looked at. */
  noKey: boolean;
}
export type FollowResult = { ok: true; follow: Follow; added: boolean } | { ok: false; reason: 'limit' };

export const followId = (publisher: string, identifier: string): string => toHex(sha256(utf8(`31924:${publisher}:${identifier}`))).slice(0, 32);
/** A private follow's id: the first 32 hex of SHA-256(`pcal:<pub>`) (the follow address of spec 09 C.2). */
export const privateFollowId = (pub: string): string => toHex(sha256(utf8(`pcal:${pub}`))).slice(0, 32);
export const communityAddress = (e: Pick<CommunityEvent, 'address'>): string => `${e.address.kind}:${e.address.publisher}:${e.address.identifier}`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const seconds = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

function readFollow(raw: unknown): Follow | undefined {
  if (!isRecord(raw)) return;
  if (raw.type === 'private') return readPrivateFollow(raw);
  if (raw.type !== undefined && raw.type !== 'public') return;
  const { publisher, identifier, title, on, followedAt, readAt, failed, relays } = raw;
  if (typeof publisher !== 'string' || !HEX64.test(publisher) || !text(identifier, 512)) return;
  if (!Array.isArray(relays)) return;
  const kept = canonicalCommunityRelays(relays);
  if (kept.length === 0 || kept.length !== relays.length) return;
  if (typeof on !== 'boolean' || !seconds(followedAt) || !(readAt === null || seconds(readAt))) return;
  const share = readShare(raw.share);
  return {
    type: 'public', id: followId(publisher, identifier), publisher, identifier, relays: kept,
    title: text(title, TITLE_MAX) ? lineText(title) || identifier.slice(0, TITLE_MAX) : identifier.slice(0, TITLE_MAX), on, followedAt, readAt, failed: failed === true,
    ...(share ? { share } : {}),
  };
}

function readPrivateFollow(raw: Record<string, unknown>): PrivateFollow | undefined {
  const { pub, n, title, on, followedAt, readAt, failed, relays, stopped, seenN } = raw;
  if (typeof pub !== 'string' || !HEX64.test(pub) || !isPcalEpoch(n) || !Array.isArray(relays) || relays.length > COMMUNITY_RELAYS_MAX) return;
  const kept = canonicalCommunityRelays(relays);
  if (kept.length === 0 || kept.length !== relays.length) return;
  if (typeof on !== 'boolean' || !seconds(followedAt) || !(readAt === null || seconds(readAt))) return;
  const share = readShare(raw.share);
  // The title comes from the meta once read (B.8); until then it is empty and the screens say "Shared calendar".
  return {
    type: 'private', id: privateFollowId(pub), pub, n, relays: kept, title: text(title, TITLE_MAX) ? lineText(title) : '', on, followedAt, readAt, failed: failed === true,
    ...(stopped === true ? { stopped: true as const } : {}), ...(isPcalEpoch(seenN) && seenN > n ? { seenN } : {}),
    ...(share ? { share } : {}),
  };
}

function readShare(raw: unknown): ShareRule | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.children) || (raw.mode !== 'check' && raw.mode !== 'auto')) return;
  const children = [...new Set(raw.children)].filter((c): c is string => typeof c === 'string' && HEX64.test(c)).sort().slice(0, SHARE_CHILDREN_MAX);
  if (children.length === 0) return;
  const skips: ShareSkip[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.skips)) for (const item of raw.skips.slice(-SKIPS_MAX)) {
    if (isRecord(item) && text(item.address, 1024) && typeof item.hash === 'string' && HEX64.test(item.hash) && !seen.has(item.address)) { seen.add(item.address); skips.push({ address: item.address, hash: item.hash }); }
  }
  return { children, mode: raw.mode, skips, ...(typeof raw.calendar === 'string' && HEX32.test(raw.calendar) ? { calendar: raw.calendar } : {}) };
}

function readCopy(raw: unknown, follows: ReadonlySet<string>): CopyLink | undefined {
  if (!isRecord(raw)) return;
  const { owner, event, follow, address, seenId, seenAt, seenCreatedAt, gone, auto, copiedHash, sourceHash, endsAt } = raw;
  if (!text(owner, 256) || !text(event, 256) || typeof follow !== 'string' || !follows.has(follow)) return;
  if (!text(address, 1024) || typeof seenId !== 'string' || !HEX64.test(seenId) || !seconds(seenAt)) return;
  return {
    owner, event, follow, address, seenId, seenAt, ...(seconds(seenCreatedAt) ? { seenCreatedAt } : {}), ...(gone === true ? { gone: true } : {}),
    ...(auto === true ? { auto: true as const } : {}),
    ...(typeof copiedHash === 'string' && HEX64.test(copiedHash) ? { copiedHash } : {}),
    ...(typeof sourceHash === 'string' && HEX64.test(sourceHash) ? { sourceHash } : {}),
    ...(seconds(endsAt) ? { endsAt } : {}),
  };
}

/** The saved follows and copy links; anything unreadable is dropped, and unreadable as a whole is empty. Reading the links also tells the calendar views which follow each copy came from (`rememberCopyFollows`). */
export async function readCommunities(db: Pick<Settings, 'setting'>, profileId: string): Promise<CommunityState> {
  const state = await readSavedCommunities(db, profileId);
  rememberCopyFollows(profileId, state.copies);
  return state;
}
async function readSavedCommunities(db: Pick<Settings, 'setting'>, profileId: string): Promise<CommunityState> {
  const state: CommunityState = { follows: [], copies: [] };
  try {
    const raw = await db.setting(communitiesKey(profileId));
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.follows) || !Array.isArray(value.copies)) return state;
    const ids = new Set<string>();
    for (const item of value.follows.slice(0, FOLLOWS_MAX)) {
      const follow = readFollow(item);
      if (follow && !ids.has(follow.id)) { ids.add(follow.id); state.follows.push(follow); }
    }
    const taken = new Set<string>();
    for (const item of value.copies.slice(0, COPIES_MAX)) {
      const copy = readCopy(item, ids);
      if (copy && !taken.has(`${copy.owner}\n${copy.event}`)) { taken.add(`${copy.owner}\n${copy.event}`); state.copies.push(copy); }
    }
  } catch { /* unreadable settings follow nothing */ }
  return state;
}

/** Write the follows and copy links (shared with app/private-calendars.ts, inside `serial`). */
export async function writeCommunities(db: Pick<Settings, 'putSetting'>, profileId: string, state: CommunityState): Promise<void> {
  await db.putSetting(communitiesKey(profileId), state.follows.length === 0 && state.copies.length === 0 ? null : JSON.stringify({ v: 1, follows: state.follows, copies: state.copies }));
  rememberCopyFollows(profileId, state.copies);
}

// Writes are read-modify-write over two settings; one queue per store keeps a toggle and a finished read from overwriting each other.
const queues = new WeakMap<object, Promise<unknown>>();
export function serial<T>(db: object, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(db) ?? Promise.resolve()).then(work, work);
  queues.set(db, run.catch(() => undefined));
  return run;
}

/** Follow a calendar from its link: the layer starts on, the title is the link's identifier until a read supplies the real one. An address already followed is returned as it is. */
export function addFollow(db: Settings, profileId: string, link: CommunityLink, now: number): Promise<FollowResult> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    const id = followId(link.publisher, link.identifier);
    const held = state.follows.find((f) => f.id === id);
    if (held) return { ok: true, follow: held, added: false };
    if (state.follows.length >= FOLLOWS_MAX) return { ok: false, reason: 'limit' };
    const relays = canonicalCommunityRelays(link.relays).slice(0, COMMUNITY_RELAYS_MAX);
    const follow: PublicFollow = {
      type: 'public', id, publisher: link.publisher, identifier: link.identifier, relays, title: link.identifier.slice(0, TITLE_MAX),
      on: true, followedAt: now, readAt: null, failed: false,
    };
    await writeCommunities(db, profileId, { ...state, follows: [...state.follows, follow] });
    return { ok: true, follow, added: true };
  });
}

/** Turn one layer on or off. Returns false when that follow is gone. */
export function setLayer(db: Settings, profileId: string, id: string, on: boolean): Promise<boolean> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    const follow = state.follows.find((f) => f.id === id);
    if (!follow) return false;
    if (follow.on !== on) await writeCommunities(db, profileId, { ...state, follows: state.follows.map((f) => (f.id === id ? { ...f, on } : f)) });
    return true;
  });
}

/** Stop following: the follow, its cached events and the copy links that point at it are deleted. A family event already copied is not touched. */
export function stopFollowing(db: Settings, profileId: string, id: string): Promise<void> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    if (state.follows.some((f) => f.id === id)) {
      await writeCommunities(db, profileId, { follows: state.follows.filter((f) => f.id !== id), copies: state.copies.filter((c) => c.follow !== id) });
    }
    const cache = await readCacheFile(db, profileId);
    if (id in cache) { delete cache[id]; await writeCacheFile(db, profileId, cache); }
  });
}

export type CacheFile = Record<string, unknown[]>;

/** The cache file of a profile, every follow's raw events (shared with app/private-calendars.ts). */
export async function readCacheFile(db: Pick<Settings, 'setting'>, profileId: string): Promise<CacheFile> {
  const cache: CacheFile = {};
  try {
    const raw = await db.setting(communityCacheKey(profileId));
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (!isRecord(value) || value.v !== 1 || !isRecord(value.follows)) return cache;
    for (const [id, events] of Object.entries(value.follows).slice(0, FOLLOWS_MAX)) {
      if (Array.isArray(events)) cache[id] = events.slice(0, CACHE_FILE_EVENTS_MAX);
    }
  } catch { /* an unreadable cache is an empty one */ }
  return cache;
}

export async function writeCacheFile(db: Pick<Settings, 'putSetting'>, profileId: string, cache: CacheFile): Promise<void> {
  await db.putSetting(communityCacheKey(profileId), Object.keys(cache).length === 0 ? null : JSON.stringify({ v: 1, follows: cache }));
}

/**
 * What a set of raw signed events says about one followed calendar. The organiser is the follow's publisher alone (C2); everything is verified here, newest first and only as far
 * as needed (the newest valid list, then the newest valid event of each listed member), and a signature that has passed once in this session is not checked again.
 * `only` limits the events to one member's address (the change notice on a copied event needs no more).
 */
export function projectCommunity(follow: Pick<PublicFollow, 'publisher' | 'identifier'>, raw: readonly unknown[], only?: string): CommunityView {
  const list = newestCommunityList(follow, raw);
  const whole = list && communityCalendarOf(list, follow, new Set());
  if (!whole) return { calendar: undefined, events: [] };
  const calendar = only === undefined ? whole : { ...whole, members: whole.members.filter((m) => `${m.kind}:${m.publisher}:${m.identifier}` === only) };
  return { calendar, events: communityEvents(calendar, raw) };
}

/**
 * The events worth keeping: the newest valid list (always, however large), then the newest valid event of each member it names, newest first, within 256 events and 256 KiB
 * serialized in all (the list counts first). Duplicates and superseded versions are dropped before anything is counted. An event that does not verify, is not the publisher's, or is
 * not a member of the newest list is dropped. Callers merge what they know with what they read before calling this, so a relay that lags cannot roll anything back.
 */
export function trimCache(follow: Pick<PublicFollow, 'publisher' | 'identifier'>, raw: readonly unknown[]): unknown[] {
  const list = newestCommunityList(follow, raw);
  const calendar = list && communityCalendarOf(list, follow, new Set());
  if (!list || !calendar) return [];
  const members = [...communityMemberEvents(calendar, raw).values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  const kept: unknown[] = [list];
  let bytes = 2 + JSON.stringify(list).length + 1;
  for (const event of members) {
    const size = JSON.stringify(event).length + 1;
    if (kept.length >= CACHE_EVENTS_MAX || bytes + size > CACHE_BYTES_MAX) continue;
    kept.push(event);
    bytes += size;
  }
  return kept;
}

/** What a finished read hands over: the raw events and how each relay ended (`readCommunity` in ui/calendar/community/read-community.ts). */
export interface CommunityReadResult { events: readonly unknown[]; relays: readonly { outcome: string }[] }

/**
 * A read finished. It counts as complete when at least one relay ended with `eose` (it answered both requests, or the list needed no second): the title and "last updated" move on. A read that ended otherwise is partial: the title moves on if it brought a valid list, "last updated" stays where it was and the layer is marked failed.
 * Either way what was read is merged with what the device holds (union by id; the newest event of each address wins, by `created_at` and NIP-01's tie-break), so a relay that lags and
 * answers with an older list or event changes nothing, and an event is "gone" only when the newest valid list no longer names it. A read with no valid list anywhere changes nothing but that mark.
 * Returns the resulting view, or undefined when there is no valid list to show or the follow is gone.
 */
export function recordRead(db: Settings, profileId: string, id: string, read: CommunityReadResult, now: number): Promise<CommunityView | undefined> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    const follow = state.follows.find((f) => f.id === id);
    if (!follow || follow.type !== 'public') return undefined;
    const complete = read.relays.some((r) => r.outcome === 'eose');
    const cache = await readCacheFile(db, profileId);
    // A read that ended well but brought no valid list found nothing: it is a failed read, and what the device holds is left as it is.
    const found = !complete || newestCommunityList(follow, read.events) !== undefined;
    const kept = found ? trimCache(follow, [...read.events, ...(cache[id] ?? [])]) : [];
    const view = projectCommunity(follow, kept);
    const patch = (change: Partial<Pick<Follow, 'title' | 'readAt' | 'failed'>>): Follow[] => state.follows.map((f) => (f.id === id ? { ...f, ...change } : f));
    if (!view.calendar) {
      if (!follow.failed) await writeCommunities(db, profileId, { ...state, follows: patch({ failed: true }) });
      return undefined;
    }
    cache[id] = kept;
    await writeCacheFile(db, profileId, cache);
    const title = lineText(view.calendar.title).slice(0, TITLE_MAX) || follow.title;
    await writeCommunities(db, profileId, { ...state, follows: patch(complete ? { title, readAt: now, failed: false } : { title, failed: true }) });
    return view;
  });
}

/** A read that got nothing usable: the layer says "Last updated {time}". */
export function recordFailure(db: Settings, profileId: string, id: string): Promise<void> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    if (state.follows.some((f) => f.id === id && !f.failed)) {
      await writeCommunities(db, profileId, { ...state, follows: state.follows.map((f) => (f.id === id ? { ...f, failed: true } : f)) });
    }
  });
}

/** What the cache holds for one follow, projected afresh from its verified events; undefined when nothing usable is cached. */
export async function cachedView(db: Pick<Settings, 'setting'>, profileId: string, follow: Follow | Pick<PublicFollow, 'id' | 'publisher' | 'identifier'>, only?: string): Promise<CommunityView | undefined> {
  if ('type' in follow && follow.type === 'private') return undefined; // a private follow is opened with its keys (app/private-calendars.ts `cachedPrivateView`)
  const cache = await readCacheFile(db, profileId);
  const raw = cache[follow.id];
  if (!raw) return undefined;
  const view = projectCommunity(follow, raw, only);
  return view.calendar ? view : undefined;
}

/** True when a follow is read when Calendar opens: its layer is on, or it is shared with children (C.3). */
export const readsOnOpen = (follow: Pick<Follow, 'on' | 'share'>): boolean => follow.on || follow.share !== undefined;

/** True when a layer that is on, or a calendar shared with children, should read now: never read, or older than the maximum age. */
export const dueForRead = (follow: Pick<Follow, 'on' | 'readAt'> & { share?: ShareRule }, now: number): boolean =>
  readsOnOpen({ on: follow.on, share: follow.share }) && (follow.readAt === null || now - follow.readAt >= READ_MAX_AGE_SECONDS);

export const copyLinkOf = (state: Pick<CommunityState, 'copies'>, owner: string, event: string): CopyLink | undefined =>
  state.copies.find((c) => c.owner === owner && c.event === event);

/** The family event copied from this community event, if any ("Already copied"). */
export const copyOfCommunityEvent = (state: Pick<CommunityState, 'copies'>, follow: string, address: string): CopyLink | undefined =>
  state.copies.find((c) => c.follow === follow && c.address === address);

/** A link whose community event has ended may be evicted when the store is full (C.2); a link whose end is not known, or not yet reached, never is. */
export const evictable = (copy: Pick<CopyLink, 'endsAt'>, now: number): boolean => copy.endsAt !== undefined && copy.endsAt < now;

/** Whether one more link fits: there is room, or an ended one may go. Asked before a copy is made, so a copy is never made that cannot be linked. */
export const hasRoomForLink = (state: Pick<CommunityState, 'copies'>, now: number, replacing?: { owner: string; event: string }): boolean =>
  state.copies.length < COPIES_MAX || state.copies.some((c) => evictable(c, now) || (replacing !== undefined && c.owner === replacing.owner && c.event === replacing.event));

/** How many copies Fathom made for the children from this follow. */
export const autoCopies = (state: Pick<CommunityState, 'copies'>, follow: string): number => state.copies.filter((c) => c.follow === follow && c.auto === true).length;

/**
 * Keep a copy link when a community event is copied into the family calendar. Beyond 1,024 links the oldest link whose source has ended goes first; when none has ended the link is not kept
 * (false), and nothing is evicted that still matters. `now` is seconds. A version skipped or kept back earlier is forgotten with the same write: the copy now goes by another one,
 * so a return to the skipped one is a change again.
 */
export function setCopyLink(db: Settings, profileId: string, link: CopyLink, now: number = Math.floor(Date.now() / 1000)): Promise<boolean> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    if (!state.follows.some((f) => f.id === link.follow) || readCopy(link, new Set([link.follow])) === undefined) return false;
    const others = state.copies.filter((c) => !(c.owner === link.owner && c.event === link.event));
    if (others.length >= COPIES_MAX) {
      const victim = others.filter((c) => evictable(c, now)).sort((a, b) => a.seenAt - b.seenAt)[0];
      if (!victim) return false;
      others.splice(others.indexOf(victim), 1);
    }
    const follows = state.follows.map((f) => (f.id === link.follow && f.share?.skips.some((s) => s.address === link.address) ? { ...f, share: { ...f.share, skips: f.share.skips.filter((s) => s.address !== link.address) } } : f));
    await writeCommunities(db, profileId, { ...state, follows, copies: [...others, link] });
    return true;
  });
}

/** Set, change or (with null) clear how a follow is shared with children. Returns false when that follow is gone. */
export function setShare(db: Settings, profileId: string, id: string, rule: ShareRule | null): Promise<boolean> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    if (!state.follows.some((f) => f.id === id)) return false;
    const next = rule === null ? undefined : readShare(rule);
    if (rule !== null && !next) return false;
    await writeCommunities(db, profileId, { ...state, follows: state.follows.map((f) => {
      if (f.id !== id) return f;
      const { share: _old, ...rest } = f;
      return next ? { ...rest, share: next } : rest;
    }) });
    return true;
  });
}

/** "Skip" on a waiting event: it is not offered again until its content hash changes. The oldest skips go beyond 512. */
export function addSkip(db: Settings, profileId: string, id: string, skip: ShareSkip): Promise<boolean> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    const follow = state.follows.find((f) => f.id === id);
    if (!follow?.share || !text(skip.address, 1024) || !HEX64.test(skip.hash)) return false;
    const skips = [...follow.share.skips.filter((s) => s.address !== skip.address), skip].slice(-SKIPS_MAX);
    await writeCommunities(db, profileId, { ...state, follows: state.follows.map((f) => (f.id === id ? { ...f, share: { ...follow.share!, skips } } : f)) });
    return true;
  });
}

/** "Keep mine" on a community event that is no longer listed: the person has seen it gone, so the notice is hidden. The copy link stays, and "changed" shows again if the event is listed again with a new version. The family event is not touched. */
export function markGone(db: Settings, profileId: string, owner: string, event: string): Promise<boolean> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    if (!copyLinkOf(state, owner, event)) return false;
    await writeCommunities(db, profileId, { ...state, copies: state.copies.map((c) => (c.owner === owner && c.event === event ? { ...c, gone: true } : c)) });
    return true;
  });
}

/** "Keep mine" or "Review the change" taken: the community event as it is now counts as seen. */
export function markSeen(db: Settings, profileId: string, owner: string, event: string, seenId: string, now: number, createdAt?: number): Promise<boolean> {
  return serial(db, async () => {
    const state = await readCommunities(db, profileId);
    if (!HEX64.test(seenId) || !copyLinkOf(state, owner, event)) return false;
    await writeCommunities(db, profileId, {
      ...state,
      copies: state.copies.map((c) => {
        if (c.owner !== owner || c.event !== event) return c;
        const next: CopyLink = { ...c, seenId, seenAt: now };
        delete next.gone;
        delete next.seenCreatedAt;
        if (createdAt !== undefined && seconds(createdAt)) next.seenCreatedAt = createdAt;
        return next;
      }),
    });
    return true;
  });
}

/** Whether the organiser's current version of an event is a newer one than the person last saw. An older version than the one seen (NIP-01: newer wins, then the lower id) is never a change, whatever relay it came from. */
export function versionChanged(copy: Pick<CopyLink, 'seenId' | 'seenCreatedAt'>, current: Pick<CommunityEvent, 'id' | 'createdAt'>): boolean {
  if (current.id === copy.seenId) return false;
  const older = copy.seenCreatedAt !== undefined && (current.createdAt < copy.seenCreatedAt || (current.createdAt === copy.seenCreatedAt && current.id > copy.seenId));
  return !older;
}

export type CommunityChange = 'unchanged' | 'changed' | 'gone' | 'unknown';

/**
 * What the cache says about a copied event, with no network: `unchanged` (the id last seen is still the current one), `changed` (the organiser published it again), `gone`
 * (the list no longer names it, and the person has not yet kept theirs) or `unknown` (nothing usable cached, or the list still names it but its event is missing or no longer valid).
 */
export function changeFor(copy: Pick<CopyLink, 'address' | 'seenId' | 'seenCreatedAt' | 'gone'>, view: CommunityView | undefined): CommunityChange {
  if (!view?.calendar) return 'unknown';
  const current = view.events.find((e) => communityAddress(e) === copy.address);
  if (current) {
    return versionChanged(copy, current) ? 'changed' : 'unchanged';
  }
  if (view.calendar.members.some((m) => `${m.kind}:${m.publisher}:${m.identifier}` === copy.address)) return 'unknown';
  return copy.gone ? 'unchanged' : 'gone';
}
