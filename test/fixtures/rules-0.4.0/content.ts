// As in the 0.4.0 release, unchanged but for where the imports are: a family's other device may still judge by these rules.
import { HEX32 } from '../../../src/lib/core/bytes';
import { type FactType, isFactType, type Op, opsFor } from '../../../src/lib/core/facts/types';

export interface FactContent {
  v: 1;
  l: string;
  type: FactType;
  item: string;
  op: Op;
  set?: Record<string, unknown>;
  cites?: string[];
  /** `tick` and `untick` only (spec 06 §4 todo row): the original time, whole seconds, when a move re-issues a tick. Range is checked with the fact's `created_at` (fields.ts). */
  at?: number;
}

/** Canonical non-negative decimal, at most 78 digits (spec 05 §3: no ceiling in practice). */
export const L_RE = /^(?:0|[1-9]\d{0,77})$/;

/** Hard cap on the serialised text we are willing to parse (bounds work and memory). */
export const MAX_CONTENT_CHARS = 262144;
/** Maximum nesting of objects/arrays inside `set`; `set` itself is level 1. */
export const MAX_SET_DEPTH = 16;

/** A JSON object (not null, not an array): the one shape check shared by the parsers. */
export function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** True if value nests no deeper than `limit` levels and no object in it has an own `__proto__` key. */
function isSafeSet(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (depth > MAX_SET_DEPTH) return false;
  if (Array.isArray(value)) return value.every((x) => isSafeSet(x, depth + 1));
  if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return false;
  return Object.values(value).every((x) => isSafeSet(x, depth + 1));
}

/**
 * Version of a content object newer than this client understands (a safe integer > 1), else null.
 * Lets callers park newer-version facts instead of dropping them. Total: never throws.
 */
export function peekFactVersion(text: string): number | null {
  if (typeof text !== 'string') return null;
  if (text.length > MAX_CONTENT_CHARS) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const v = raw.v;
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 1 ? v : null;
}

/** Total parser: returns null on anything malformed, never throws (spec 05 §6 step 5). */
export function parseFactContent(text: string): FactContent | null {
  if (typeof text !== 'string') return null;
  if (text.length > MAX_CONTENT_CHARS) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  const { l, type, item, op: rawOp } = raw;
  if (typeof l !== 'string' || !L_RE.test(l)) return null;
  if (typeof type !== 'string' || !isFactType(type)) return null;
  if (typeof item !== 'string' || !HEX32.test(item)) return null;
  if (typeof rawOp !== 'string' || !(opsFor(type) as readonly string[]).includes(rawOp)) return null;
  const op = rawOp as Op;
  const out: FactContent = { v: 1, l, type, item, op };
  if (raw.set !== undefined) {
    if (!isPlainObject(raw.set) || !isSafeSet(raw.set, 1)) return null;
    out.set = raw.set;
  }
  if ((op === 'create' || op === 'edit') && out.set === undefined) return null;
  if (raw.cites !== undefined) {
    if (!Array.isArray(raw.cites) || !raw.cites.every((c) => typeof c === 'string' && HEX32.test(c))) return null;
    out.cites = raw.cites as string[];
  }
  if (raw.at !== undefined) {
    if (typeof raw.at !== 'number') return null;
    out.at = raw.at;
  }
  return out;
}

/** Stable top-level key order (nested `set` keys keep insertion order). */
export function serializeFactContent(c: FactContent): string {
  const o: Record<string, unknown> = { v: c.v, l: c.l, type: c.type, item: c.item, op: c.op };
  if (c.set !== undefined) o.set = c.set;
  if (c.cites !== undefined) o.cites = c.cites;
  if (c.at !== undefined) o.at = c.at;
  return JSON.stringify(o);
}
