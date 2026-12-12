/**
 * Spec 05 §6 catch-up on a relay without NIP-77 (M4 task 12a, decided here): paged reads back with `until` to the device's last-synced point for that relay
 * (or the family's start), a bounded number of pages a pass, with a durable per-relay cursor so the next pass resumes where this one stopped. The same paging
 * reads the gift wraps addressed to this device beyond the live REQ's 3-day span, on every relay (no relay compares device wraps by NIP-77).
 * The cursor is a `created_at` watermark: a fact published long after it was written can fall below it on a relay without NIP-77 (the overlap below narrows
 * that; any relay with NIP-77 still finds it). Paging assumes NIP-01's order, newest first: a relay answering otherwise can end a sweep with rows unread, and nothing here can tell.
 * A finished sweep is never a completeness claim.
 */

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
const MAX_RELAYS = 16;

/** Per relay: the sweep's lower bound (`since`, the overlap is taken off at read time), the resume point of a sweep that ran out of pages (`until`) and the newest
 * event that sweep saw (`top`); facts also keep when a comparison last failed for want of NIP-77 (`paged`), the filter they were read under (`scope`) and how many
 * comparisons in a row timed out after the relay had answered (`slow`) and, while comparisons of it end at their limits, when such a sweep last finished (`swept`). */
export interface PageCursor { since: number; until?: number; top?: number; paged?: number; scope?: string; slow?: number; swept?: number }
/** Saved in the profile's sealed KeyStore; bounded (16 relays a kind). `device`: the device key (and so the store) it was read into; progress saved for another
 * (a re-key replaced the store) is not this store's and starts afresh, as does the progress a restore finds (it deletes it before its first store write). */
export interface PagingProgress { v: 1; device?: string; facts: Record<string, PageCursor>; wraps: Record<string, PageCursor> }

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const HEX64 = /^[0-9a-f]{64}$/;
function cursors(value: unknown): Record<string, PageCursor> {
  const out: Record<string, PageCursor> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [relay, state] of Object.entries(value as Record<string, unknown>).slice(0, MAX_RELAYS)) {
    if (relay.length > 4096 || state === null || typeof state !== 'object' || Array.isArray(state)) continue;
    const { since, until, top, paged, scope, slow, swept } = state as Record<string, unknown>;
    if (!count(since)) continue;
    out[relay] = { since, ...(count(until) ? { until } : {}), ...(count(top) ? { top } : {}), ...(count(paged) ? { paged } : {}),
      ...(typeof scope === 'string' && scope.length <= 128 ? { scope } : {}), ...(count(slow) && slow > 0 && slow < 1000 ? { slow } : {}), ...(count(swept) ? { swept } : {}) };
  }
  return out;
}
/** The saved progress, bounded and total; with `device`, progress saved for another device (or none) reads as empty, bound to this one. */
export function readPagingProgress(value: unknown, device?: string): PagingProgress {
  const empty = (): PagingProgress => ({ v: 1, ...(device === undefined ? {} : { device }), facts: {}, wraps: {} });
  if (value === null || typeof value !== 'object' || Array.isArray(value) || (value as { v?: unknown }).v !== 1) return empty();
  const raw = value as Record<string, unknown>, saved = typeof raw['device'] === 'string' && HEX64.test(raw['device']) ? raw['device'] : undefined;
  if (device !== undefined && saved !== device) return empty();
  return { v: 1, ...(saved === undefined ? {} : { device: saved }), facts: cursors(raw['facts']), wraps: cursors(raw['wraps']) };
}
/** Only the configured relays are kept (a relay the family dropped starts afresh if it comes back). */
export function keepRelays(progress: PagingProgress, relays: readonly string[]): PagingProgress {
  const pick = (from: Record<string, PageCursor>) => Object.fromEntries(relays.slice(0, MAX_RELAYS).filter(relay => from[relay]).map(relay => [relay, { ...from[relay]! }]));
  return { v: 1, ...(progress.device === undefined ? {} : { device: progress.device }), facts: pick(progress.facts), wraps: pick(progress.wraps) };
}

// `pageStop` and `PageStop` live in ./catch-up-stop (the part of paging the session's first paint needs); they are re-exported here for the paging code.
export { pageStop, type PageStop } from './catch-up-stop';
/** What one page brought: the ids and the oldest and newest `created_at` of the well-formed events it delivered; `cut`: a bound (queue, bytes, frames) ended it
 * short, so it holds fewer events than the relay sent and its size says nothing about what lies below it. */
export interface PageRead { ids: string[]; oldest: number | null; newest: number | null; cut?: boolean }
/** One page read with this span: what the Core took, newest first. A page that ended at EOSE or its event limit, or that a bound (queue, bytes) cut short after
 * the Core took some of it, counts as read down to the oldest event taken; null when nothing was read (refused, stopped, or cut short before any was taken). */
export type ReadPage = (span: { since: number; until?: number; limit: number }) => Promise<PageRead | null>;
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
 * that does not get below its own `until` (every event in it at that one second) moves on to the second before, so a crowded second never ends the sweep early;
 * events at that second past what one page holds cannot be read without NIP-77 (NIP-01 has no offset), and a relay with NIP-77 or repair still finds them. Out
 * of pages it saves where it stopped; at the end the next lower bound is the newest event the sweep saw (never later than `now`).
 * `ceiling`: the `until` a new sweep's first page carries (the facts' sweep and the wraps' both pass one); left out, it has none. A row a page can't count (an unsafe date) sits above any real row, so without a ceiling a page of them
 * holds nothing to count and ends the sweep falsely.
 * Returns 'ended' (the sweep reached its end), 'more' (out of pages; the next pass resumes) or 'stopped' (a page was not read; the cursor keeps its last
 * resume point, so nothing read is lost and nothing unread is skipped).
 */
export async function sweep(cursor: PageCursor, overlap: number, now: number, read: ReadPage, pages = PAGES_PER_PASS, ceiling?: number): Promise<'ended' | 'more' | 'stopped'> {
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
    if (page.oldest === null || page.oldest <= since || fresh === 0 && !crowded || stuck && until! - 1 < since) {
      delete cursor.until; delete cursor.top;
      if (top !== undefined) cursor.since = Math.max(cursor.since, Math.min(top, now));
      return 'ended';
    }
    until = stuck ? until! - 1 : page.oldest!;
  }
  cursor.until = until!; if (top !== undefined) cursor.top = top;
  return 'more';
}
