/**
 * Spec 05 §6 catch-up on a relay without NIP-77 (M4 task 12a, decided here): paged reads back with `until` to the device's last-synced point for that relay
 * (or the family's start), a bounded number of pages a pass, with a durable per-relay cursor so the next pass resumes where this one stopped. The same paging
 * reads the gift wraps addressed to this device beyond the live REQ's 3-day span, on every relay (no relay compares device wraps by NIP-77).
 * The cursor is a `created_at` watermark: a fact published long after it was written can fall below it on a relay without NIP-77 (the overlap below narrows
 * that; any relay with NIP-77 still finds it). Paging assumes NIP-01's order, newest first: a relay answering otherwise can end a sweep with rows unread, and nothing here can tell.
 * A finished sweep is never a completeness claim.
 */

import type { AuthorCursors } from './facts-by-author';

/** Events a page (relays may cap it lower; a short page proves nothing). 32 is one batch of the pool's finite receive, so a whole page sent at once fits its
 * 64-event queue while the Core is still taking the first batch (a page of 128 would end at the queue limit); a page the byte bounds cut short still counts
 * up to the oldest event the Core took. */
export const PAGE_LIMIT = 32;
/** Pages per relay and kind in one pass (512 events); a sweep that needs more saves where it stopped. */
export const PAGES_PER_PASS = 16;
/** Read back this far below the saved point for facts: a device that wrote offline publishes facts carrying their write time. */
export const FACT_PAGE_OVERLAP_SEC = 24 * 3600;
/** A relay whose comparison ended other than in agreement for want of NIP-77 is paged for this long before a comparison is tried again. */
export const NEG_RETRY_SEC = 24 * 3600;
/** After a partial comparison (spec 05 §6, a comparison past its own limits), a sweep that finished is not restarted for this long: what a flood costs is bounded. */
export const PARTIAL_RESTART_SEC = 3600;
/** How far ahead of this device's clock a new sweep (of the wraps, and of the facts) reads. Wraps are dated back, never ahead, and a fact's date is never more than minutes ahead of
 * the latest time seen from a relay, so this allows for a clock that is wrong; a row above it is read by the live REQ, by a comparison, and by a sweep once this device's clock has
 * caught up with it. */
export const PAGE_CEILING_SEC = 24 * 3600;
const MAX_RELAYS = 16, MAX_AUTHORS = 2048;
/** Key deliveries refused for this device's size: kept by id (05 §6), oldest dropped first. Declared here, not beside the wrap router: the set-up and join relay reads load this module on their own, and an
 * import of the router from here brought the whole Core into the desktop build's first page (`npm run size`). */
export const MAX_REFUSED_WRAPS = 256;

/** Per relay: the sweep's lower bound (`since`, the overlap is taken off at read time), the resume point of a sweep that ran out of pages (`until`) and the newest
 * event that sweep saw (`top`); facts also keep when a comparison last failed for want of NIP-77 (`paged`), the filter they were read under (`scope`) and how many
 * comparisons in a row timed out after the relay had answered (`slow`), while comparisons of it end at their limits, when such a sweep last finished (`swept`), and how many rounds in a row
 * didn't come to the end (`rounds`) and when that last was too many (`long`). `owed`: by device, the seconds of which this relay couldn't give all that device wrote (`ReadSecond`); asked for again
 * with each new sweep, and gone with an agreement or a new start from the beginning. */
export interface PageCursor { since: number; until?: number; top?: number; paged?: number; scope?: string; slow?: number; swept?: number; rounds?: number; long?: number; owed?: Owed }
export type Owed = Readonly<Record<string, readonly number[]>>;
/** The seconds kept for one device. One with more has `0` among them, which nothing but a new start takes away. */
const OWED_SECONDS = 16;
function owe(cursor: PageCursor, author: string, at: number, still: boolean): void {
  const { [author]: had = [], ...others } = cursor.owed ?? {}, now = still ? [...new Set([...had, had.length >= OWED_SECONDS ? 0 : at])] : had.filter(second => second !== at);
  const owed: Owed = now.length ? { ...others, [author]: now } : others;
  if (Object.keys(owed).length) cursor.owed = owed; else delete cursor.owed;
}
/** Saved in the profile's sealed KeyStore; bounded (16 relays a kind). `device`: the device key (and so the store) it was read into; progress saved for another
 * (a re-key replaced the store) is not this store's and starts afresh, as does the progress a restore finds (it deletes it before its first store write).
 * `refused`: the ids of the key deliveries this device holds but could not take in because its store is too large (05 §6), tried again at each catch-up: the wrap cursors move past them. */
export interface PagingProgress { v: 1; device?: string; facts: Record<string, PageCursor>; wraps: Record<string, PageCursor>; refused?: string[];
  /** Per relay whose sweep is long: how far each device's own facts are read (spec 04 §5). */
  authors?: Record<string, AuthorCursors>;
  /** Per relay, the devices whose notices of removals are asked for one by one: only how many pages that took without an end, and when those were last too many. They are read from the beginning each time. */
  notices?: Record<string, Record<string, PageCursor>>;
  /** The relays that gave facts and no notices: in how many passes, and when that was last too often. */
  mute?: Record<string, PageCursor> }

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const HEX64 = /^[0-9a-f]{64}$/;
function owedOf(value: unknown): Owed | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const kept = Object.entries(value as Record<string, unknown>).slice(0, MAX_AUTHORS).filter((entry): entry is [string, number[]] => HEX64.test(entry[0]) && Array.isArray(entry[1]) && entry[1].length > 0 && entry[1].length <= OWED_SECONDS + 1 && entry[1].every(count));
  return kept.length ? Object.fromEntries(kept) : null;
}
function cursors(value: unknown, most = MAX_RELAYS): Record<string, PageCursor> {
  const out: Record<string, PageCursor> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [relay, state] of Object.entries(value as Record<string, unknown>).slice(0, most)) {
    if (relay.length > 4096 || state === null || typeof state !== 'object' || Array.isArray(state)) continue;
    const { since, until, top, paged, scope, slow, swept, rounds, long, owed } = state as Record<string, unknown>, debts = owedOf(owed);
    if (!count(since)) continue;
    out[relay] = { since, ...(count(until) ? { until } : {}), ...(count(top) ? { top } : {}), ...(count(paged) ? { paged } : {}),
      ...(typeof scope === 'string' && scope.length <= 128 ? { scope } : {}), ...(count(slow) && slow > 0 && slow < 1000 ? { slow } : {}), ...(count(swept) ? { swept } : {}), ...(count(rounds) && rounds > 0 && rounds < 1000 ? { rounds } : {}), ...(count(long) ? { long } : {}), ...(debts ? { owed: debts } : {}) };
  }
  return out;
}
function byAuthor(value: unknown): Record<string, AuthorCursors> {
  const out: Record<string, AuthorCursors> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [relay, state] of Object.entries(value as Record<string, unknown>).slice(0, MAX_RELAYS)) {
    const { tiers, read } = (state ?? {}) as Record<string, unknown>;
    if (relay.length <= 4096 && typeof tiers === 'string' && tiers.length <= 128) out[relay] = { tiers, read: Object.fromEntries(Object.entries(cursors(read, MAX_AUTHORS)).filter(([author]) => HEX64.test(author))) };
  }
  return out;
}
function noticeRounds(value: unknown): Record<string, Record<string, PageCursor>> {
  const out: Record<string, Record<string, PageCursor>> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [relay, state] of Object.entries(value as Record<string, unknown>).slice(0, MAX_RELAYS)) {
    if (relay.length <= 4096) out[relay] = Object.fromEntries(Object.entries(cursors(state, MAX_AUTHORS)).filter(([author]) => HEX64.test(author)).map(([author, { rounds, long }]) => [author, { since: 0, ...(rounds === undefined ? {} : { rounds }), ...(long === undefined ? {} : { long }) }]));
  }
  return out;
}
/** The saved progress, bounded and total; with `device`, progress saved for another device (or none) reads as empty, bound to this one. */
export function readPagingProgress(value: unknown, device?: string): PagingProgress {
  const empty = (): PagingProgress => ({ v: 1, ...(device === undefined ? {} : { device }), facts: {}, wraps: {} });
  if (value === null || typeof value !== 'object' || Array.isArray(value) || (value as { v?: unknown }).v !== 1) return empty();
  const raw = value as Record<string, unknown>, saved = typeof raw['device'] === 'string' && HEX64.test(raw['device']) ? raw['device'] : undefined;
  if (device !== undefined && saved !== device) return empty();
  const refused = Array.isArray(raw['refused']) ? raw['refused'].slice(0, MAX_REFUSED_WRAPS).filter((id): id is string => typeof id === 'string' && HEX64.test(id)) : [];
  return { v: 1, ...(saved === undefined ? {} : { device: saved }), facts: cursors(raw['facts']), wraps: cursors(raw['wraps']), ...(refused.length ? { refused } : {}), ...(raw['authors'] === undefined ? {} : { authors: byAuthor(raw['authors']) }), ...(raw['notices'] === undefined ? {} : { notices: noticeRounds(raw['notices']) }), ...(raw['mute'] === undefined ? {} : { mute: cursors(raw['mute']) }) };
}
/** Only the configured relays are kept (a relay the family dropped starts afresh if it comes back). */
export function keepRelays(progress: PagingProgress, relays: readonly string[]): PagingProgress {
  const pick = (from: Record<string, PageCursor>) => Object.fromEntries(relays.slice(0, MAX_RELAYS).filter(relay => from[relay]).map(relay => [relay, { ...from[relay]! }]));
  return { v: 1, ...(progress.device === undefined ? {} : { device: progress.device }), facts: pick(progress.facts), wraps: pick(progress.wraps), ...(progress.refused?.length ? { refused: [...progress.refused] } : {}),
    ...(progress.authors ? { authors: Object.fromEntries(relays.slice(0, MAX_RELAYS).filter(relay => progress.authors![relay]).map(relay => { const { tiers, read } = progress.authors![relay]!; return [relay, { tiers, read: Object.fromEntries(Object.entries(read).map(([author, cursor]) => [author, { ...cursor }])) }]; })) } : {}),
    ...(progress.notices ? { notices: Object.fromEntries(relays.slice(0, MAX_RELAYS).filter(relay => progress.notices![relay]).map(relay => [relay, Object.fromEntries(Object.entries(progress.notices![relay]!).map(([author, cursor]) => [author, { ...cursor }]))])) } : {}), ...(progress.mute ? { mute: pick(progress.mute) } : {}) };
}

// `pageStop` and `PageStop` live in ./catch-up-stop (the part of paging the session's first paint needs); they are re-exported here for the paging code.
export { pageStop, type PageStop } from './catch-up-stop';
/** What one page brought: the ids and the oldest and newest `created_at` of the well-formed events it delivered; `cut`: a bound (queue, bytes, frames) ended it
 * short, so it holds fewer events than the relay sent and its size says nothing about what lies below it. */
export interface PageRead { ids: string[]; oldest: number | null; newest: number | null; cut?: boolean }
/** One page read with this span: what the Core took, newest first. A page that ended at EOSE or its event limit, or that a bound (queue, bytes) cut short after
 * the Core took some of it, counts as read down to the oldest event taken; null when nothing was read (refused, stopped, or cut short before any was taken). */
export type ReadPage = (span: { since: number; until?: number; limit: number }) => Promise<PageRead | null>;
/** Asked when a page is full with one second alone, so that more of it may lie there: every device by itself, or `only` this one, for that second (`crowded-second.ts`). `cap`: the longest page this
 * relay gave whole. The devices of which not all could be had, and how many questions it took; null when the relay stopped answering. */
export type ReadSecond = (at: number, cap: number, only?: string) => Promise<{ readonly owed: readonly string[]; readonly asked: number } | null>;
/** The id and `created_at` a page counts, read from each delivered wire without trusting anything else in it (the pipeline checks the event). */
export function pageEntry(wire: string): { id: string; at: number } | null {
  try {
    const value: unknown = JSON.parse(wire);
    if (value === null || typeof value !== 'object') return null;
    const { id, created_at: at } = value as { id?: unknown; created_at?: unknown };
    return typeof id === 'string' && HEX64.test(id) && count(at) ? { id, at } : null;
  } catch { return null; }
}
/** Folds delivered wires into a page's summary. */
export function notePage(page: PageRead, wires: readonly string[]): void {
  for (const wire of wires) {
    const entry = pageEntry(wire);
    if (!entry) continue;
    page.ids.push(entry.id);
    page.oldest = page.oldest === null ? entry.at : Math.min(page.oldest, entry.at);
    page.newest = page.newest === null ? entry.at : Math.max(page.newest, entry.at);
  }
}

/**
 * One pass of a paged sweep over one relay (mutates `cursor`): from the top, or the saved resume point, back with `until` = the oldest seen, to the lower bound
 * (`since` less `overlap`), until a page brings nothing this sweep has not seen (a relay may cap `limit`, `until` is inclusive) or reaches the bound. A page
 * that does not get below its own `until` (every event in it at that one second) moves on to the second before, so a crowded second never ends the sweep early.
 * What such a page has no room for can't be asked for as a next page (NIP-01 has no offset). With `second` (the facts) it is asked for in other ways before the sweep goes on, and what can't be had is
 * written down in `cursor.owed`: only with none of that has a sweep that ended read all there is. Without it (the wraps) such events stay unread. Out
 * of pages it saves where it stopped; at the end the next lower bound is the newest event the sweep saw (never later than `now`).
 * `ceiling`: the `until` a new sweep's first page carries (the facts' sweep and the wraps' both pass one); left out, it has none. A row a page can't count (an unsafe date) sits above any real row, so without a ceiling a page of them
 * holds nothing to count and ends the sweep falsely.
 * Returns 'ended' (the sweep reached its end), 'more' (out of pages; the next pass resumes) or 'stopped' (a page was not read; the cursor keeps its last
 * resume point, so nothing read is lost and nothing unread is skipped).
 */
export async function sweep(cursor: PageCursor, overlap: number, now: number, read: ReadPage, pages = PAGES_PER_PASS, ceiling?: number, second?: ReadSecond): Promise<'ended' | 'more' | 'stopped'> {
  if (second && cursor.until === undefined) for (const [author, seconds] of Object.entries(cursor.owed ?? {})) for (const at of seconds) {
    if (at === 0) continue;
    const got = await second(at, 0, author);
    if (!got) return 'stopped';
    if (!got.owed.length) owe(cursor, author, at, false);
  }
  const since = Math.max(0, cursor.since - overlap), seen = new Set<string>();
  let until = cursor.until ?? ceiling, top = cursor.until === undefined ? undefined : cursor.top, cap = 0;
  for (let n = 0; n < pages; n++) {
    const page = await read({ since, ...(until === undefined ? {} : { until }), limit: PAGE_LIMIT });
    if (!page) {
      if (n > 0) { cursor.until = until!; if (top !== undefined) cursor.top = top; }
      return 'stopped';
    }
    let fresh = 0;
    for (const id of page.ids) if (!seen.has(id)) { seen.add(id); fresh++; }
    if (page.newest !== null) top = top === undefined ? page.newest : Math.max(top, page.newest);
    // A page that did not get below its `until`: a crowded second when it is as full as any page this relay gave in this pass, else nothing is left below.
    // A page a bound cut short is smaller than the relay's page whatever lies below, so it never supports "nothing older": stuck at `until`, it steps to the
    // second before like a crowded one (it cannot loop; at worst the events at that one second past what was taken are not read, as for a crowded second).
    const stuck = page.oldest !== null && page.oldest === until, crowded = stuck && (page.cut === true || page.ids.length >= cap);
    if (!page.cut) cap = Math.max(cap, page.ids.length);
    if (second && stuck && (page.cut || page.ids.length > 1)) {
      const all = page.ids.length, stop = (): 'stopped' => { cursor.until = until!; if (top !== undefined) cursor.top = top; return 'stopped'; };
      let full = page.cut === true || all >= PAGE_LIMIT;
      // As long as any page so far, yet shorter than was asked for: the second may hold no more, or the relay may give no more. One question for more than that, from below, tells.
      if (!full && all >= cap) {
        const below = until! > 0 ? await read({ since: 0, until: until! - 1, limit: all + 1 }) : { ids: [] };
        if (!below) return stop();
        n++; full = below.ids.length <= all;
      }
      if (full) {
        const got = await second(until!, cap);
        if (!got) return stop();
        n += got.asked; for (const author of got.owed) owe(cursor, author, until!, true);
      }
    }
    // A full page that ends at the lower bound's own second may not have all of that second.
    const bottom = page.oldest !== null && (page.oldest < since || page.oldest === since && !(second && !stuck && (page.cut || page.ids.length >= PAGE_LIMIT)));
    if (page.oldest === null || bottom || fresh === 0 && !crowded || stuck && until! - 1 < since) {
      delete cursor.until; delete cursor.top;
      if (top !== undefined) cursor.since = Math.max(cursor.since, Math.min(top, now));
      return 'ended';
    }
    until = stuck ? until! - 1 : page.oldest!;
  }
  cursor.until = until!; if (top !== undefined) cursor.top = top;
  return 'more';
}
