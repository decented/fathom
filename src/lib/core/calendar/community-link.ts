import * as nip19 from 'nostr-tools/nip19';
import { HEX64 } from '../bytes';

// A follow link (C2, spec 09 §13): an NIP-19 `naddr` for a kind-31924 calendar, found anywhere in pasted text. The link names the
// organiser (the naddr's author), the calendar's identifier and the relays to ask. Nothing in it is trusted: every part is bounded.

export interface CommunityLink {
  publisher: string;
  identifier: string;
  /** One to three canonical `wss://` relay addresses, in the order the link gave them. */
  relays: string[];
}

/** `not-a-calendar`: no calendar address in the text, or one for something else. `no-relays`: a calendar, but no usable relay. `invalid`: damaged or out of bounds. */
export type CommunityLinkRefusal = 'not-a-calendar' | 'no-relays' | 'invalid';
export type CommunityLinkResult = { ok: true; link: CommunityLink } | { ok: false; reason: CommunityLinkRefusal };

export const COMMUNITY_RELAYS_MAX = 3;
const TEXT_MAX = 8192;
const TOKEN_MAX = 2000;
const IDENTIFIER_MAX = 512;
const RELAY_MAX = 512;
/** How many relay hints are looked at; the rest are ignored unread. */
const HINTS_MAX = 16;
const CALENDAR_KIND = 31924;
// Bech32 characters are `qpzry9x8gf2tvdw0s3jn54khce6mua7l`: the lowercase letters and digits without 1, b, i and o.
const NADDR = /naddr1[02-9ac-hj-np-z]+/;

/** A relay address as the device keeps it: `wss:` only, no credentials or fragment, root path spelled without the slash. Anything else is undefined. */
export function canonicalCommunityRelay(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > RELAY_MAX) return;
  if (raw.trim() !== raw || /[\u0000- \u007f]/.test(raw) || raw.includes('#')) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.hash) return;
    const query = url.search || (url.href.endsWith('?') ? '?' : '');
    return url.origin + (url.pathname === '/' ? '' : url.pathname) + query;
  } catch {
    return;
  }
}

/** Canonical, de-duplicated relays: the first three that qualify. */
export function canonicalCommunityRelays(raws: readonly unknown[]): string[] {
  const kept: string[] = [];
  for (const raw of raws.slice(0, HINTS_MAX)) {
    const relay = canonicalCommunityRelay(raw);
    if (relay && !kept.includes(relay)) kept.push(relay);
    if (kept.length === COMMUNITY_RELAYS_MAX) break;
  }
  return kept;
}

/** Read a follow link from `nostr:naddr1…`, a bare `naddr1…`, or any pasted text or address that holds one. */
export function parseCommunityLink(text: string): CommunityLinkResult {
  if (typeof text !== 'string' || text.length > TEXT_MAX) return { ok: false, reason: 'invalid' };
  const token = NADDR.exec(text)?.[0];
  if (!token) return { ok: false, reason: 'not-a-calendar' };
  if (token.length > TOKEN_MAX) return { ok: false, reason: 'invalid' };
  let decoded: ReturnType<typeof nip19.decode>;
  try {
    decoded = nip19.decode(token);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (decoded.type !== 'naddr') return { ok: false, reason: 'not-a-calendar' };
  const { kind, pubkey, identifier, relays } = decoded.data;
  if (kind !== CALENDAR_KIND) return { ok: false, reason: 'not-a-calendar' };
  if (!HEX64.test(pubkey) || !identifier || identifier.length > IDENTIFIER_MAX) return { ok: false, reason: 'invalid' };
  const kept = canonicalCommunityRelays(Array.isArray(relays) ? relays : []);
  if (kept.length === 0) return { ok: false, reason: 'no-relays' };
  return { ok: true, link: { publisher: pubkey, identifier, relays: kept } };
}
