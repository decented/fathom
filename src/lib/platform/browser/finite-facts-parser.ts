import { HEX64, HEX32 } from '../../core/bytes';
import { pickEvent } from '../../core/events/event';
import { readFactTags } from '../../core/events/fact-event';
import { wireJson } from '../../core/events/wire';
import { KIND_REMOVAL_NOTICE } from '../../core/events/notice-shape';
import { MAX_CONTENT_CHARS } from '../../core/facts/content';
import { FACT_IDS_MAX, IDENTITY_WRAP_MAX_IDS, isDeviceWrapFilter, isFactIdsFilter, isNoticeFilter, type FactIdsFilter, type FiniteFactQuery, type IdentityWrapFilter, type NoticeFilter, type SyncFilter, type SyncQuery } from '../../core/sync/finite-receive-types';
import { captureRequestedFactIds } from '../../core/sync/requested-fact-ids';
import { FINITE_RECEIVE_COUNTER, FINITE_RECEIVE_MAX_AUTHORS, FINITE_RECEIVE_MAX_COUNTERS, FINITE_RECEIVE_MAX_TIERS, FINITE_RECEIVE_MAX_QUERY_BYTES, FINITE_RECEIVE_MAX_WIRE_BYTES } from '../../core/sync/finite-receive-types';
export const CONTROL_BYTES = 16384;
/** JSON tokens the pre-parse allows: a relay's control frame is small; an EVENT frame may carry a row with many tags, which is judged after the parse (spec 05 §6). */
const CONTROL_TOKENS = 128, EVENT_TOKENS = 16384;
/** Bounded UTF8 size without retaining a second encoded copy. Native text frames have already passed UTF8 decoding. */
export function wireBytes(value: string, maximum = Number.MAX_SAFE_INTEGER): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes++; else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
    if (bytes > maximum) return bytes;
  }
  return bytes;
}
function shallow(raw: string, maxTokens: number): boolean {
  let quoted = false, escaped = false, depth = 0, tokens = 0;
  for (const char of raw) {
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if ('[{:},]'.includes(char)) { if (++tokens > maxTokens) return false; if (char === '[' || char === '{') { if (++depth > 8) return false; } else if (char === ']' || char === '}') { if (--depth < 0) return false; } }
  }
  return true;
}
/** Classify only a tiny first JSON string; oversized controls never receive the EVENT parse allowance. */
function eventPrefix(raw: string): boolean {
  const prefix = raw.slice(0, 256), match = /^\s*\[\s*("(?:[^"\\]|\\.)*")\s*,/.exec(prefix);
  if (!match) return false;
  try { return JSON.parse(match[1]!) === 'EVENT'; } catch { return false; }
}
export type FactsFrame =
  | { kind: 'event'; subscription: string; wire: string; bytes: number }
  | { kind: 'eose'; subscription: string; hints: { finish: boolean; more: boolean; auth: boolean } }
  | { kind: 'closed'; subscription: string; reason: 'auth-required'|'restricted'|'blocked'|'rate-limited'|'other' }
  | { kind: 'other'; bytes: number }
  | { kind: 'invalid'; reason: 'frame-limit'|'protocol' };
/** `live`: an event outside the REQ's `since`/`until` window is dropped (`other`), not a protocol error. Live REQs keep `since`, but a
 * relay that ignores it (or sends a back-dated event) must not end the standing subscription (spec 05 §6). A finite query stops at a row outside its window.
 * Spec 05 §6, the rule: rows that can be stored go on and count; only filter contradictions, bounds and transport stop. So a signed 4460 that matches the filter's kind and
 * author but has unparsable tags, too many tags, oversize content or an unsafe date goes on to the Core, which drops it: anyone holding a device key in the filter can publish one,
 * and a stop here would stop that relay's catch-up for good. A set-up's read by id stays strict: it asked for those exact rows, and a row like this among them is no setup data.
 * A fact whose counter wasn't asked for (`#c`) goes on too: such a relay overlooks that part of the question, and whoever asked sees it by that (`app/crowded-second.ts`).
 * `skipJunk` (every read of kind 1059): anyone can address a wrap to a device or a person, so a wrap that isn't one of ours is skipped, never a stop. `identity`: an identity read also
 * drops a real wrap outside its window; a device's finite read stops there, as for facts: a relay that ignores `until` can't be paged, and going on would end the sweep falsely. */
export function parseFactsFrame(raw: unknown, filter: SyncFilter, expectedSubscription?: string|null, options: { live?: boolean; skipJunk?: boolean; identity?: boolean } = {}): FactsFrame {
  if (typeof raw !== 'string') return { kind: 'invalid', reason: 'protocol' };
  const event = eventPrefix(raw), maximum = event ? FINITE_RECEIVE_MAX_WIRE_BYTES : CONTROL_BYTES;
  if (raw.length > maximum || wireBytes(raw, maximum) > maximum) return { kind: 'invalid', reason: 'frame-limit' };
  const bytes = wireBytes(raw);
  if (!shallow(raw, event ? EVENT_TOKENS : CONTROL_TOKENS)) return { kind: 'invalid', reason: 'protocol' };
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return { kind: 'invalid', reason: 'protocol' };
    if (value[0] === 'EVENT') {
      if (value.length !== 3 || typeof value[1] !== 'string' || value[1].length > 64 || !value[1]) return { kind: 'invalid', reason: 'protocol' };
      // A pooled socket can deliver an old query's differently scoped event after CLOSE.
      // Correlate after bounded framing, before interpreting it under the current filter.
      if (expectedSubscription !== undefined && value[1] !== expectedSubscription) return { kind: 'other', bytes };
      const rawEvent: unknown = value[2], signed = pickEvent(rawEvent);
      const outside = (at: number): boolean => filter.since !== undefined && at < filter.since || filter.until !== undefined && at > filter.until;
      if (isDeviceWrapFilter(filter)) {
        // A wrap addressed to this device: exactly one recipient tag naming it. Its contents are opened later, never here.
        const recipients = signed?.tags.filter(tag => tag[0] === 'p') ?? [];
        const wrap = !!signed && signed.kind === 1059 && Number.isSafeInteger(signed.created_at) && signed.created_at >= 0;
        const requested = !!signed && (filter.ids === undefined || filter.ids.includes(signed.id));
        if (!wrap || !requested || Object.keys(rawEvent as object).length !== 7 || recipients.length !== 1 || recipients[0]!.length < 2 || !filter['#p'].includes(recipients[0]![1]!)) {
          if (!options.skipJunk) return { kind: 'invalid', reason: 'protocol' };
          // Spec 05 §6: anyone can address a wrap to a person's identity or a device key; junk slows the read, it never stops it for good. A well-formed wrap inside the window
          // is handed on so the page counts it (and pages back past it) before it is skipped (signatures are checked on the page); anything else is dropped here as a control frame.
          return wrap && requested && !outside(signed!.created_at) ? { kind: 'event', subscription: value[1], wire: wireJson(signed!), bytes } : { kind: 'other', bytes };
        }
        if (outside(signed!.created_at)) return options.live || options.identity ? { kind: 'other', bytes } : { kind: 'invalid', reason: 'protocol' };
        return { kind: 'event', subscription: value[1], wire: wireJson(signed!), bytes };
      }
      // A notice of a removal, by a device asked for. What it holds is checked on the page: a removed device can write anything under its own key, and a stop here would hide everybody's.
      if (isNoticeFilter(filter)) {
        if (!signed || Object.keys(rawEvent as object).length !== 7 || signed.kind !== KIND_REMOVAL_NOTICE || !filter.authors.includes(signed.pubkey)) return { kind: 'invalid', reason: 'protocol' };
        if (outside(signed.created_at)) return options.live ? { kind: 'other', bytes } : { kind: 'invalid', reason: 'protocol' };
        return { kind: 'event', subscription: value[1], wire: wireJson(signed), bytes };
      }
      // A set-up's read by id (spec 02 §3): only the named facts, whoever wrote them and whatever their tier; they are checked when the setup data is installed.
      const byIds = isFactIdsFilter(filter);
      if (!signed || Object.keys(rawEvent as object).length !== 7 || signed.kind !== 4460 || !byIds && !filter.authors.includes(signed.pubkey) || filter.ids !== undefined && !filter.ids.includes(signed.id)) return { kind: 'invalid', reason: 'protocol' };
      const tags = readFactTags(signed), junk = !tags || !Number.isSafeInteger(signed.created_at) || signed.created_at < 0 || signed.content.length > MAX_CONTENT_CHARS;
      if (junk ? byIds : !byIds && !filter['#v'].includes(tags.tierId)) return { kind: 'invalid', reason: 'protocol' };
      if (outside(signed.created_at)) return options.live ? { kind: 'other', bytes } : { kind: 'invalid', reason: 'protocol' };
      return { kind: 'event', subscription: value[1], wire: wireJson(signed), bytes };
    }
    if (value[0] === 'EOSE') {
      if ((value.length !== 2 && value.length !== 3) || typeof value[1] !== 'string' || !value[1] || value[1].length > 64) return { kind: 'invalid', reason: 'protocol' };
      const hints = { finish: false, more: false, auth: false };
      if (value.length === 3) {
        if (!Array.isArray(value[2]) || value[2].length > 16 || value[2].some((hint: unknown) => typeof hint !== 'string' || hint.length > 64 || wireBytes(hint, 256) > 256)) return { kind: 'invalid', reason: 'protocol' };
        for (const hint of value[2]) if (hint === 'finish' || hint === 'more' || hint === 'auth') hints[hint as 'finish'|'more'|'auth'] = true;
      }
      return { kind: 'eose', subscription: value[1], hints };
    }
    if (value[0] === 'CLOSED') {
      if (value.length !== 3 || typeof value[1] !== 'string' || !value[1] || value[1].length > 64 || typeof value[2] !== 'string' || value[2].length > 4096 || wireBytes(value[2], 4096) > 4096) return { kind: 'invalid', reason: 'protocol' };
      const prefix = value[2].slice(0, value[2].indexOf(':'));
      return { kind: 'closed', subscription: value[1], reason: prefix === 'auth-required' || prefix === 'restricted' || prefix === 'blocked' || prefix === 'rate-limited' ? prefix : 'other' };
    }
    return { kind: 'other', bytes };
  } catch { return { kind: 'invalid', reason: 'protocol' }; }
}
/** Any closed sync filter, copied before use; anything else is refused. */
export function captureSyncQuery(input: SyncQuery): SyncQuery | null {
  try {
    const kinds = input?.filter?.kinds;
    if (Array.isArray(kinds) && kinds.length === 1 && kinds[0] === 1059) return captureWrapQuery(input as { endpoint: string; filter: IdentityWrapFilter });
    if (Array.isArray(kinds) && kinds.length === 1 && kinds[0] === KIND_REMOVAL_NOTICE) return captureNoticeQuery(input as { endpoint: string; filter: NoticeFilter });
    if (input.filter && typeof input.filter === 'object' && !Object.hasOwn(input.filter, 'authors') && !Object.hasOwn(input.filter, '#v')) return captureFactIdsQuery(input as { endpoint: string; filter: FactIdsFilter });
    return captureFactsQuery(input as FiniteFactQuery);
  } catch { return null; }
}
function captureWrapQuery(input: { endpoint: string; filter: IdentityWrapFilter }): SyncQuery | null {
  try {
    const { endpoint, filter: f } = input;
    if (typeof endpoint !== 'string' || !endpoint.length || endpoint.length > 4096 || !f || Object.keys(f).some(key => !['kinds', '#p', 'ids', 'limit', 'since', 'until'].includes(key))) return null;
    const recipients = f['#p'];
    if (!Array.isArray(recipients) || recipients.length !== 1 || !Object.hasOwn(recipients, 0) || typeof recipients[0] !== 'string' || !HEX64.test(recipients[0])) return null;
    const { limit, since, until } = f;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256 || [since, until].some(at => at !== undefined && (!Number.isSafeInteger(at) || at < 0))
      || since !== undefined && until !== undefined && since > until) return null;
    // `ids` (the identity read's fetch of what a comparison found missing) is accepted here; which message types may carry it is the protocol's (identity reads only).
    let ids: string[] | undefined;
    if (Object.hasOwn(f, 'ids')) {
      const source: unknown = f.ids;
      if (!Array.isArray(source) || source.length < 1 || source.length > IDENTITY_WRAP_MAX_IDS) return null;
      ids = [];
      for (let index = 0; index < source.length; index++) {
        const value: unknown = Object.hasOwn(source, index) ? source[index] : undefined;
        if (typeof value !== 'string' || !HEX64.test(value) || ids.includes(value)) return null;
        ids.push(value);
      }
    }
    const filter: IdentityWrapFilter = { kinds: [1059], '#p': [recipients[0]], ...(ids === undefined ? {} : { ids }), limit, ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }) };
    return { endpoint, filter };
  } catch { return null; }
}
/** Spec 05 §6: notices of removals by author, 1 to 2,048 of them. */
function captureNoticeQuery(input: { endpoint: string; filter: NoticeFilter }): SyncQuery | null {
  try {
    const { endpoint, filter: f } = input, { limit, since, until } = f, source: unknown = f.authors;
    if (typeof endpoint !== 'string' || !endpoint.length || endpoint.length > 4096 || Object.keys(f).some(key => !['kinds', 'authors', 'limit', 'since', 'until'].includes(key))) return null;
    if (!Array.isArray(source) || source.length < 1 || source.length > FINITE_RECEIVE_MAX_AUTHORS) return null;
    const authors = new Set<string>();
    for (let index = 0; index < source.length; index++) {
      const value: unknown = Object.hasOwn(source, index) ? source[index] : undefined;
      if (typeof value !== 'string' || !HEX64.test(value) || authors.has(value)) return null;
      authors.add(value);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256 || [since, until].some(at => at !== undefined && (!Number.isSafeInteger(at) || at < 0))
      || since !== undefined && until !== undefined && since > until) return null;
    const filter: NoticeFilter = { kinds: [KIND_REMOVAL_NOTICE], authors: [...authors], limit, ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }) };
    if (wireBytes(JSON.stringify(['REQ', 'f'.repeat(64), filter]), FINITE_RECEIVE_MAX_QUERY_BYTES) > FINITE_RECEIVE_MAX_QUERY_BYTES) return null;
    return { endpoint, filter };
  } catch { return null; }
}
/** Spec 02 §3 (M4 task 6): a set-up's facts by id alone, `kinds:[4460]`, 1 to 256 distinct ids, `limit` no more than the ids. */
function captureFactIdsQuery(input: { endpoint: string; filter: FactIdsFilter }): SyncQuery | null {
  try {
    const { endpoint, filter: f } = input;
    if (typeof endpoint !== 'string' || !endpoint.length || endpoint.length > 4096 || !f || Object.keys(f).length !== 3 || Object.keys(f).some(key => !['kinds', 'ids', 'limit'].includes(key))) return null;
    const kinds = f.kinds, source: unknown = f.ids, limit = f.limit;
    if (!Array.isArray(kinds) || kinds.length !== 1 || kinds[0] !== 4460 || !Array.isArray(source) || source.length < 1 || source.length > FACT_IDS_MAX) return null;
    const ids: string[] = [];
    for (let index = 0; index < source.length; index++) {
      const value: unknown = Object.hasOwn(source, index) ? source[index] : undefined;
      if (typeof value !== 'string' || !HEX64.test(value) || ids.includes(value)) return null;
      ids.push(value);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > ids.length) return null;
    return { endpoint, filter: { kinds: [4460], ids, limit } };
  } catch { return null; }
}
export function captureFactsQuery(input: FiniteFactQuery): FiniteFactQuery | null {
  try {
    const { endpoint, filter: f } = input;
    if (typeof endpoint !== 'string' || !endpoint.length || endpoint.length > 4096
      || !f || Object.keys(f).some(key => !['kinds', 'authors', '#v', '#c', 'ids', 'limit', 'since', 'until'].includes(key))) return null;
    const kinds = f.kinds;
    if (!Array.isArray(kinds) || kinds.length !== 1 || kinds[0] !== 4460) return null;
    const list = (input: unknown, maximum: number, pattern: RegExp): string[] => {
      if (!Array.isArray(input)) throw Error();
      const length = input.length;
      if (!Number.isSafeInteger(length) || length < 1 || length > maximum) throw Error();
      const values = new Set<string>();
      for (let index = 0; index < length; index++) {
        if (!Object.hasOwn(input, index)) throw Error();
        const value: unknown = input[index];
        if (typeof value !== 'string' || !pattern.test(value) || values.has(value)) throw Error();
        values.add(value);
      }
      return [...values];
    };
    const authors = list(f.authors, FINITE_RECEIVE_MAX_AUTHORS, HEX64), tiers = list(f['#v'], FINITE_RECEIVE_MAX_TIERS, HEX32);
    const ids = captureRequestedFactIds(f.ids, true), counters = Object.hasOwn(f, '#c') ? list(f['#c'], FINITE_RECEIVE_MAX_COUNTERS, FINITE_RECEIVE_COUNTER) : undefined;
    const { limit, since, until } = f;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256 || [since, until].some(at => at !== undefined && (!Number.isSafeInteger(at) || at < 0))
      || since !== undefined && until !== undefined && since > until) return null;
    const filter: FiniteFactQuery['filter'] = { kinds: [4460], authors, '#v': tiers, ...(counters ? { '#c': counters } : {}), limit, ...(ids === undefined ? {} : { ids }), ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }) };
    if (wireBytes(JSON.stringify(['REQ', 'f'.repeat(64), filter]), FINITE_RECEIVE_MAX_QUERY_BYTES) > FINITE_RECEIVE_MAX_QUERY_BYTES) return null;
    return { endpoint, filter };
  } catch { return null; }
}
