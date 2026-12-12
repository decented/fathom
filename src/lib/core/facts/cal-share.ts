import { fromHex, HEX32, HEX64 } from '../bytes';
import { canonicalCommunityRelay, COMMUNITY_RELAYS_MAX } from '../calendar/community-link';
import { isPcalEpoch } from '../calendar/pcal-cipher';
import { pcalPub } from '../calendar/pcal-wire';
import { isPlainObject } from './content';

// Private shared calendars (spec 09 B.1, 06 §3 key material): the `cal.share` fact's exact shape. A create carries every key; an edit changes only `keys`, `n`, `relays`,
// `state` or `publisher` (the calendar and the calendar key are the item's for life: a re-share is a new item). An unknown key refuses the fact.

export type CalShareState = 'on' | 'paused' | 'stopped' | 'compromised';
export const CAL_SHARE_STATES: readonly CalShareState[] = ['on', 'paused', 'stopped', 'compromised'];
/** Read keys kept per share (decided here): a new link past this drops the oldest. */
export const CAL_SHARE_KEYS_MAX = 64;

export interface CalShare {
  /** The item id of the `cal.calendar`. */
  calendar: string;
  /** The calendar secret key, 64 hex. */
  sk: string;
  /** Epoch (decimal string) to 64-hex read key. */
  keys: Record<string, string>;
  n: number;
  relays: string[];
  state: CalShareState;
  /** The device pubkey of the one device that publishes. */
  publisher: string;
}

const CREATE_KEYS = ['calendar', 'sk', 'keys', 'n', 'relays', 'state', 'publisher'] as const;
const EDIT_KEYS = ['keys', 'n', 'relays', 'state', 'publisher'] as const;

function validSk(v: unknown): boolean {
  if (typeof v !== 'string' || !HEX64.test(v)) return false;
  try { pcalPub(fromHex(v)); return true; } catch { return false; }
}
function validKeys(v: unknown): v is Record<string, string> {
  if (!isPlainObject(v)) return false;
  const entries = Object.entries(v);
  return entries.length >= 1 && entries.length <= CAL_SHARE_KEYS_MAX
    && entries.every(([k, key]) => /^[1-9][0-9]*$/.test(k) && isPcalEpoch(Number(k)) && typeof key === 'string' && HEX64.test(key));
}
function validRelays(v: unknown): v is string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > COMMUNITY_RELAYS_MAX) return false;
  return v.every((r, i) => typeof r === 'string' && canonicalCommunityRelay(r) === r && v.indexOf(r) === i);
}

/** The `set` of a `cal.share` create (`create`) or edit, checked exactly. */
export function validCalShareSet(set: Record<string, unknown>, create: boolean): boolean {
  const allowed: readonly string[] = create ? CREATE_KEYS : EDIT_KEYS;
  const keys = Object.keys(set);
  if (keys.some((k) => !allowed.includes(k))) return false;
  if (create ? keys.length !== CREATE_KEYS.length : keys.length === 0) return false;
  if ('calendar' in set && !(typeof set.calendar === 'string' && HEX32.test(set.calendar))) return false;
  if ('sk' in set && !validSk(set.sk)) return false;
  if ('keys' in set && !validKeys(set.keys)) return false;
  if ('n' in set && !isPcalEpoch(set.n)) return false;
  // Where one set carries both, the current epoch has its read key.
  if ('n' in set && 'keys' in set && !Object.hasOwn(set.keys as object, String(set.n))) return false;
  if ('relays' in set && !validRelays(set.relays)) return false;
  if ('state' in set && !CAL_SHARE_STATES.includes(set.state as CalShareState)) return false;
  if ('publisher' in set && !(typeof set.publisher === 'string' && HEX64.test(set.publisher))) return false;
  return true;
}

/** A folded share's fields as a `CalShare`, or undefined when they are not whole (a tombstoned share has none, B.1). */
export function readCalShare(fields: Record<string, unknown>): CalShare | undefined {
  if (!validCalShareSet(Object.fromEntries(CREATE_KEYS.filter((k) => Object.hasOwn(fields, k)).map((k) => [k, fields[k]])), true)) return;
  return {
    calendar: fields.calendar as string, sk: fields.sk as string, keys: { ...(fields.keys as Record<string, string>) }, n: fields.n as number,
    relays: [...(fields.relays as string[])], state: fields.state as CalShareState, publisher: fields.publisher as string,
  };
}
