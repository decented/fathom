import { deepFreeze } from '../../core/bytes';
import type { FiniteFactQuery } from '../../core/sync/finite-receive-types';
import { captureFactsQuery, wireBytes } from './finite-facts-parser';
import type { NegentropyQueryScope } from './finite-negentropy-types';
export const NEG_FRAME_BYTES = 32768, NEG_TOTAL_BYTES = 4194304, NEG_MAX_TURNS = 64;
/** Spec 05 §6 (task 12c): how long a NEG-OPEN waits for its first reply. Relays with NIP-77 answered in 12-130 ms in the October public-relay runs (the slowest
 * relay's OK latency peaked under 5 s); a relay that never answers is then read by paging after this, not after the whole comparison bound. The same 15 s as
 * a publication's OK and the AUTH wait. */
export const NEG_FIRST_REPLY_MS = 15000;
const MAX_RAW = 73728, MAX_CONTROL = 16384;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Own the existing bounded conjunctive scope, with no finite-REQ limit or unknown fields. */
export function captureNegentropyScope(input: NegentropyQueryScope): NegentropyQueryScope | null {
  try {
    if (!object(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'endpoint') || !Object.hasOwn(input, 'filter')) return null;
    const endpoint = input.endpoint, source = input.filter as unknown as Record<string, unknown>;
    // Spec 05 §6 identity inbox: exactly `kinds:[1059]` and one `#p`, windowless (no since, until or limit); which connection it may run on is the caller's role.
    if (object(source) && Array.isArray(source.kinds) && source.kinds.length === 1 && source.kinds[0] === 1059) {
      const recipients: unknown = source['#p'];
      if (Object.keys(source).length !== 2 || !Object.hasOwn(source, '#p') || typeof endpoint !== 'string' || !endpoint.length || endpoint.length > 4096
        || !Array.isArray(recipients) || recipients.length !== 1 || !Object.hasOwn(recipients, 0) || typeof recipients[0] !== 'string' || !/^[0-9a-f]{64}$/.test(recipients[0])) return null;
      return deepFreeze({ endpoint, filter: { kinds: [1059] as const, '#p': [recipients[0]] as const } });
    }
    if (!object(source) || Object.keys(source).some(key => !['kinds','authors','#v','ids','since','until'].includes(key))
      || !['kinds','authors','#v'].every(key => Object.hasOwn(source, key))) return null;
    const captured = captureFactsQuery({ endpoint, filter: {
      get kinds() { return source['kinds']; }, get authors() { return source['authors']; }, get ['#v']() { return source['#v']; },
      get ids() { return Object.hasOwn(source, 'ids') ? source['ids'] : undefined; }, limit: 256,
      get since() { return Object.hasOwn(source, 'since') ? source['since'] : undefined; },
      get until() { return Object.hasOwn(source, 'until') ? source['until'] : undefined; },
    } as FiniteFactQuery['filter'] });
    if (!captured) return null;
    const { limit: _limit, ...filter } = captured.filter;
    return deepFreeze({ endpoint: captured.endpoint, filter });
  } catch { return null; }
}
/** Intrinsic fixed nonshared range ownership; caller slice/species/getters are not trusted. */
export function captureNegentropyFrame(input: unknown): Uint8Array | null {
  try {
    if (!(input instanceof Uint8Array)) return null;
    const typed = Object.getPrototypeOf(Uint8Array.prototype) as object;
    const length = Object.getOwnPropertyDescriptor(typed, 'byteLength')!.get!.call(input) as number;
    const buffer = Object.getOwnPropertyDescriptor(typed, 'buffer')!.get!.call(input) as unknown;
    if (!(buffer instanceof ArrayBuffer) || length < 1 || length > NEG_FRAME_BYTES
      || Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get?.call(buffer) === true) return null;
    const owned = new Uint8Array(length); Uint8Array.prototype.set.call(owned, input);
    return owned[0] === 0x61 ? owned : null;
  } catch { return null; }
}
export function negentropyHex(frame: Uint8Array): string {
  const owned = captureNegentropyFrame(frame); if (!owned) throw Error('Invalid NEG frame');
  let hex = ''; for (let i = 0; i < owned.byteLength; i++) hex += owned[i]!.toString(16).padStart(2, '0'); return hex;
}
function shallow(raw: string): boolean {
  let quoted = false, escaped = false, depth = 0, tokens = 0;
  for (const char of raw) {
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if ('[{:},]'.includes(char)) {
      if (++tokens > 64) return false;
      if (char === '[' || char === '{') { if (++depth > 4) return false; } else if (char === ']' || char === '}') { if (--depth < 0) return false; }
    }
  }
  return true;
}
export type NegentropyFrame =
  | { kind: 'message'; frame: Uint8Array }
  | { kind: 'refused'; reason: 'blocked'|'closed'|'auth-required'|'restricted'|'rate-limited'|'other' }
  | { kind: 'other'; bytes: number }
  | { kind: 'invalid'; reason: 'frame-limit'|'protocol' };
/** Correlate after bounded framing and before interpreting a peer payload. No server text is returned. */
export function parseNegentropyFrame(raw: unknown, subscription: string | null): NegentropyFrame {
  if (typeof raw !== 'string') return { kind: 'invalid', reason: 'protocol' };
  if (raw.length > MAX_RAW || wireBytes(raw, MAX_RAW) > MAX_RAW) return { kind: 'invalid', reason: 'frame-limit' };
  if (!shallow(raw)) return { kind: 'invalid', reason: 'protocol' };
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return { kind: 'invalid', reason: 'protocol' };
    if (value[0] !== 'NEG-MSG' && value[0] !== 'NEG-ERR') return raw.length > MAX_CONTROL || wireBytes(raw, MAX_CONTROL) > MAX_CONTROL
      ? { kind: 'invalid', reason: 'frame-limit' } : { kind: 'other', bytes: wireBytes(raw) };
    if ((value.length !== 3 && value.length !== 4) || typeof value[1] !== 'string' || value[1].length < 1 || value[1].length > 64) return { kind: 'invalid', reason: 'protocol' };
    if (value[1] !== subscription) return { kind: 'other', bytes: wireBytes(raw) };
    if (value[0] === 'NEG-MSG') {
      const hex: unknown = value[2];
      if (typeof hex === 'string' && hex.length > 2 * NEG_FRAME_BYTES) return { kind: 'invalid', reason: 'frame-limit' };
      if (value.length !== 3 || typeof hex !== 'string' || hex.length < 2 || hex.length % 2 || /[^0-9a-fA-F]/.test(hex)) return { kind: 'invalid', reason: 'protocol' };
      const frame = new Uint8Array(hex.length / 2);
      for (let i = 0; i < frame.byteLength; i++) frame[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
      return frame[0] === 0x61 ? { kind: 'message', frame } : { kind: 'invalid', reason: 'protocol' };
    }
    if (typeof value[2] !== 'string' || value[2].length > 4096 || wireBytes(value[2],4096) > 4096) return { kind: 'invalid', reason: 'protocol' };
    const prefix = /^([a-z-]+):/.exec(value[2])?.[1];
    if (value.length === 4 && (prefix !== 'blocked' || !Number.isSafeInteger(value[3]) || value[3] < 0)) return { kind: 'invalid', reason: 'protocol' };
    return { kind: 'refused', reason: prefix === 'blocked' || prefix === 'closed' || prefix === 'auth-required' || prefix === 'restricted' || prefix === 'rate-limited' ? prefix : 'other' };
  } catch { return { kind: 'invalid', reason: 'protocol' }; }
}

const NAMES_NEGENTROPY = /\bnegentropy\b|\bnip-?77\b|\bneg-(?:open|msg|close)\b/i;
const UNKNOWN_COMMAND = /\b(?:unknown|unsupported|unrecogni[sz]ed)\s+(?:command|cmd|message type|msg type)\b/i;
/** Spec 05 §6 (task 12c): a NOTICE that refuses a NEG-OPEN. Some relays without NIP-77 answer it with a NOTICE instead of NEG-ERR (relay.primal.net:
 * `ERROR: bad msg: negentropy disabled`). Only a well-formed NOTICE whose text names Negentropy (negentropy, NIP-77, NEG-OPEN/NEG-MSG/NEG-CLOSE) or says the
 * command is unknown or unsupported counts; anything else (a generic "could not parse", a note about another request) does not. The match is on text only: a rate-limit NOTICE that names Negentropy or
 * says "unknown command" also counts (the relay is then paged for a day). The caller
 * applies it only while its NEG-OPEN waits for a first reply on that connection. */
export function negentropyRefusalNotice(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length > MAX_CONTROL) return false;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length !== 2 || value[0] !== 'NOTICE' || typeof value[1] !== 'string' || value[1].length > 4096) return false;
    return NAMES_NEGENTROPY.test(value[1]) || UNKNOWN_COMMAND.test(value[1]);
  } catch { return false; }
}
