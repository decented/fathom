import { fromBase64, fromUtf8, HEX64, toBase64, utf8 } from '../bytes';
import { canonicalCommunityRelay, COMMUNITY_RELAYS_MAX } from './community-link';
import { isPcalEpoch } from './pcal-cipher';

// The code of a private shared calendar (spec 09 B.5): the text `fathom-calendar:` + base64url (no padding) of JSON `{v:1, pub, key, n, relays}`. The calendar's title is not
// in it, so a chat preview cannot show it. There is no URL form: the follow screen finds the code in any pasted or scanned text, as community-link.ts finds an naddr.
// Strict: exactly those five keys, `pub` and `key` 64 lowercase hex, `n` from 1 to 999 999 999, and one to three relays, each already canonical `wss://` and distinct.
// A code that breaks any rule is refused whole, never trimmed.

export const PCAL_CODE_PREFIX = 'fathom-calendar:';

export interface PcalLink {
  /** The calendar key's public key. */
  pub: string;
  /** The read key of epoch `n`, 64 hex. */
  key: string;
  n: number;
  /** One to three canonical `wss://` relays, in the code's order. */
  relays: string[];
}

/** `not-a-code`: no calendar code in the text. `invalid`: a code, but damaged or out of bounds. */
export type PcalLinkRefusal = 'not-a-code' | 'invalid';
export type PcalLinkResult = { ok: true; link: PcalLink } | { ok: false; reason: PcalLinkRefusal };

const TEXT_MAX = 8192;
const TOKEN_MAX = 2000;
const CODE = /fathom-calendar:([A-Za-z0-9_-]*)/;

const toBase64Url = (bytes: Uint8Array): string => toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw new Error('base64url: invalid');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return fromBase64(padded); // canonical only, so one code has one spelling
}

/** The link's fields checked strictly; undefined for anything out of shape. */
export function readPcalLink(value: unknown): PcalLink | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const keys = Object.keys(value);
  if (keys.length !== 5 || !['v', 'pub', 'key', 'n', 'relays'].every((k) => keys.includes(k))) return;
  const { v, pub, key, n, relays } = value as Record<string, unknown>;
  if (v !== 1 || typeof pub !== 'string' || !HEX64.test(pub) || typeof key !== 'string' || !HEX64.test(key) || !isPcalEpoch(n)) return;
  if (!Array.isArray(relays) || relays.length < 1 || relays.length > COMMUNITY_RELAYS_MAX) return;
  const kept: string[] = [];
  for (const relay of relays) {
    if (canonicalCommunityRelay(relay) !== relay || kept.includes(relay as string)) return;
    kept.push(relay as string);
  }
  return { pub, key, n, relays: kept };
}

/** The code for a link. Throws for a link that would not read back. */
export function encodePcalLink(link: PcalLink): string {
  const checked = readPcalLink({ v: 1, pub: link.pub, key: link.key, n: link.n, relays: link.relays });
  if (!checked) throw new RangeError('pcal link: invalid');
  return PCAL_CODE_PREFIX + toBase64Url(utf8(JSON.stringify({ v: 1, pub: checked.pub, key: checked.key, n: checked.n, relays: checked.relays })));
}

/** Read a calendar code from `fathom-calendar:…` or any pasted or scanned text that holds one. */
export function parsePcalLink(text: string): PcalLinkResult {
  if (typeof text !== 'string' || text.length > TEXT_MAX) return { ok: false, reason: 'invalid' };
  const match = CODE.exec(text);
  if (!match) return { ok: false, reason: 'not-a-code' };
  const token = match[1]!;
  if (token.length === 0 || token.length > TOKEN_MAX) return { ok: false, reason: 'invalid' };
  let value: unknown;
  try {
    value = JSON.parse(fromUtf8(fromBase64Url(token)));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const link = readPcalLink(value);
  return link ? { ok: true, link } : { ok: false, reason: 'invalid' };
}

/** True when the text holds something that looks like a calendar code (valid or not): the follow screen then reads it as one, not as an naddr. */
export const hasPcalCode = (text: string): boolean => typeof text === 'string' && text.includes(PCAL_CODE_PREFIX);
