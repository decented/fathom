import { equalBytes, fromBase64 } from '../bytes';
import { decryptFactContent, encryptFactContent, readFactHeader } from '../crypto/fact-cipher';
import { type FactContent, parseFactContent, peekFactVersion, serializeFactContent } from '../facts/content';
import type { Rng } from '../ports';
import { type VerifiedEvent, verifySignedEvent } from './event';
import { type DeviceKey, KIND_FACT, readFactTags, signFactEvent } from './fact-event';

export interface OpenedFact {
  id: string;
  author: string;
  tierId: string;
  epochId: string;
  counter: number;
  createdAt: number;
  content: FactContent;
  /** Only where its epoch id can stand for several keys (`KeyLookup.all`): the full fingerprint of the root it opened with, or `sent` for a key that was delivered. */
  root?: string;
}

export type OpenFailure =
  | 'not-a-fact'
  | 'bad-tags'
  | 'bad-header'
  | 'no-key'
  | 'decrypt-failed'
  | 'newer-version'
  | 'unparseable';

export type OpenResult = { ok: true; fact: OpenedFact } | { ok: false; reason: OpenFailure; version?: number };

/**
 * A tier key for an epoch, or null. The array is a copy the caller owns: `openFact`, `canRead` and the sealer zero it when
 * they are done with it (spec 15 §3-§4: no key copy outlives its use), so a lookup must never hand out its own storage.
 */
export interface KeyLookup {
  (tierId: string, epochId: string): Uint8Array | null;
  /** Spec 04 §6 "Which root serves an epoch": where roots share the 8 hex an epoch id carries, every key the id can stand for, as copies the caller owns, and the one the lookup itself gives first. */
  readonly all?: (tierId: string, epochId: string) => KeysAlike;
}
/** `root`: the full fingerprint of the key's root, or `sent` for one that was delivered. `lacks`: a root with that id is named and isn't here, so what none of these opens wants a key.
 * `several`: more than one root that has a name shares that id, here or not. */
export interface KeysAlike { keys: { root: string; key: Uint8Array }[]; lacks: boolean; several: boolean }

/** Every key an epoch id can stand for here; copies the caller owns. A lookup that throws has none. */
export function keysAlike(keyFor: KeyLookup, tierId: string, epochId: string): KeysAlike {
  try {
    const all = keyFor.all?.(tierId, epochId); if (all) return all;
    const key = keyFor(tierId, epochId); return { keys: key ? [{ root: 'sent', key }] : [], lacks: false, several: false };
  } catch { return { keys: [], lacks: false, several: false }; }
}
/** What several lookups know of an epoch id, each key once: the first one's first. `lacks` where each that can say so does. */
export function joined(lookups: readonly KeyLookup[]): (tierId: string, epochId: string) => KeysAlike {
  return (tierId, epochId) => {
    const out: KeysAlike = { keys: [], lacks: lookups.some((x) => x.all), several: false };
    for (const lookup of lookups) {
      const all = keysAlike(lookup, tierId, epochId); if (lookup.all) out.lacks &&= all.lacks; out.several ||= all.several;
      for (const x of all.keys) if (out.keys.some((y) => equalBytes(x.key, y.key))) x.key.fill(0); else out.keys.push(x);
    }
    return out;
  };
}
/** Whether an epoch id can stand for more than one key, that of each root with a name that shares it: two that differ are then no conflict (spec 04 §6). */
export function standsForSeveral(keyFor: KeyLookup, tierId: string, epochId: string): boolean {
  const all = keyFor.all?.(tierId, epochId); if (!all) return false;
  wipe(all); return all.several;
}
const wipe = (all: KeysAlike): void => { for (const { key } of all.keys) key.fill(0); };
/** Whether an opened fact that was kept still counts: its key is still here, and it is known which it is where there are several. */
export function stillOpens(r: OpenResult, keyFor: KeyLookup): boolean {
  if (!r.ok) return false;
  const all = keysAlike(keyFor, r.fact.tierId, r.fact.epochId); wipe(all);
  const { root } = r.fact, able = all.keys.filter(({ key }) => key.length === 32);
  return able.length === 1 ? root === undefined || root === able[0]!.root : root !== undefined && able.some((x) => x.root === root);
}
/** The one key for an epoch, for whoever can hold only one: that of the root what is accepted of it was first written under (`firstRoot`, model/first-root.ts), else the lookup's own. A copy. */
export function oneKey(keyFor: KeyLookup, tierId: string, epochId: string, root: string | null): Uint8Array | null {
  const first = root === null ? undefined : keyFor.all?.(tierId, epochId); if (!first) return keyFor(tierId, epochId);
  try { const found = first.keys.find((x) => x.root === root); return found ? found.key.slice() : keyFor(tierId, epochId); } finally { wipe(first); }
}

/** Encrypt, tag and sign a fact (spec 04 §2, 06 §2). The one place tier, device and counter are bound together. */
export function sealFact(args: {
  key: DeviceKey;
  tierId: string;
  epochId: string;
  tierKey: Uint8Array;
  content: FactContent;
  counter: number;
  createdAt: number;
  rng: Rng;
}): VerifiedEvent {
  const text = serializeFactContent(args.content);
  if (!parseFactContent(text)) throw new Error('seal: content would not parse');
  const content = encryptFactContent(
    text,
    args.tierKey,
    { kind: KIND_FACT, tierId: args.tierId, epochId: args.epochId, devicePubkey: args.key.pubkey },
    args.rng,
  );
  const signed = signFactEvent({ key: args.key, tierId: args.tierId, counter: args.counter, content, createdAt: args.createdAt });
  const verified = verifySignedEvent(signed);
  if (!verified) throw new Error('seal: produced an event that does not verify');
  return verified;
}

function fail(reason: OpenFailure): OpenResult {
  return { ok: false, reason };
}

/** Open a verified fact event (spec 05 §6 steps 4–5; binding lookup, step 3, is the caller's). Never throws. */
/** Whether `keyFor` still gives a 32-byte key for this tier and epoch; a throwing lookup counts as no key (as in `openFact`). */
export function canRead(keyFor: KeyLookup, tierId: string, epochId: string): boolean {
  const all = keysAlike(keyFor, tierId, epochId);
  try { return all.keys.some(({ key }) => key.length === 32); } finally { wipe(all); } // spec 15 §3-§4: the copies are only checked for their length, then zeroed
}

/**
 * Why a stored fact could not be opened, in a form that depends on nothing but the event's own bytes (so it is a function of
 * the event's verified id) and, for `no-key`, on whether the key lookup answers for the tier and epoch the header names.
 * `no-key` is therefore re-checked against the current keys on every use; the others cannot change within a session.
 */
export type Unreadable =
  | { reason: 'no-key'; tierId: string; epochId: string }
  | { reason: 'bad-header' }
  | { reason: 'newer-version'; version: number };

/** Largest number of verdicts a session keeps (a verdict is about 200 bytes; ids are 64 hex characters). */
export const UNREADABLE_MAX = 100_000;

/**
 * A bounded memo of `Unreadable` verdicts by VERIFIED event id: the caller has already recomputed the id from the row's bytes
 * this time, so a changed row has another id and a row whose id does not match is refused before it gets here. Only failures are
 * kept (successes live in the open cache). Oldest-inserted verdicts go first once `max` is reached.
 */
export class UnreadableMemo {
  private readonly rows = new Map<string, Unreadable>();
  constructor(readonly max: number = UNREADABLE_MAX) {
    if (!Number.isSafeInteger(max) || max < 1) throw new Error('UnreadableMemo: max must be a positive integer');
  }
  get size(): number { return this.rows.size; }
  get(id: string): Unreadable | undefined { return this.rows.get(id); }
  set(id: string, verdict: Unreadable): void {
    this.rows.delete(id);
    this.rows.set(id, verdict);
    while (this.rows.size > this.max) this.rows.delete(this.rows.keys().next().value!);
  }
  delete(id: string): void { this.rows.delete(id); }
  clear(): void { this.rows.clear(); }
}

/**
 * `openFact` with the unreadable-verdict memo. A remembered `no-key` is checked against `keyFor` (a lookup, no decoding): while
 * it still answers null the row is skipped, and when a key has arrived (or the ring changed in any way that lets the lookup
 * answer) the row is opened afresh, so no write path needs to tell this memo that keys changed. `ev` must be verified (its id
 * recomputed from its bytes). Without a memo this is `openFact`.
 */
export function openFactMemo(ev: VerifiedEvent, keyFor: KeyLookup, memo?: UnreadableMemo): OpenResult {
  if (!memo) return openFact(ev, keyFor);
  const known = memo.get(ev.id);
  if (known) {
    if (known.reason === 'bad-header') return fail('bad-header');
    if (known.reason === 'newer-version') return { ok: false, reason: 'newer-version', version: known.version };
    if (!canRead(keyFor, known.tierId, known.epochId)) return fail('no-key');
    memo.delete(ev.id);
  }
  let verdict: Unreadable | undefined;
  const r = openFact(ev, keyFor, (v) => { verdict = v; });
  if (verdict) memo.set(ev.id, verdict);
  return r;
}

/** One of this device's own facts, with the keys kept for those alone (spec 04 §5); null where none of them opens it. */
export function openOwnFact(ev: VerifiedEvent, keys: (tierId: string, epochId: string) => Uint8Array[]): Extract<OpenResult, { ok: true }> | null {
  const tags = readFactTags(ev); if (!tags) return null;
  let kept: Uint8Array[]; try { kept = keys(tags.tierId, readFactHeader(ev.content).epochId); } catch { return null; }
  try {
    for (const key of kept) { const r = openFact(ev, () => key.slice()); if (r.ok) return r; }
    return null;
  } finally { for (const key of kept) key.fill(0); }
}

export function openFact(ev: VerifiedEvent, keyFor: KeyLookup, noteUnreadable?: (verdict: Unreadable) => void): OpenResult {
  if (ev.kind !== KIND_FACT) return fail('not-a-fact');
  const tags = readFactTags(ev);
  if (!tags) return fail('bad-tags');
  // A newer cipher format is parked, never dropped (spec 05 §6 step 5).
  let raw: Uint8Array;
  try {
    raw = fromBase64(ev.content);
  } catch {
    noteUnreadable?.({ reason: 'bad-header' });
    return fail('bad-header');
  }
  const cipherVersion = raw[0];
  if (cipherVersion !== undefined && cipherVersion > 1) {
    noteUnreadable?.({ reason: 'newer-version', version: cipherVersion });
    return { ok: false, reason: 'newer-version', version: cipherVersion };
  }
  let epochId: string;
  try {
    epochId = readFactHeader(raw).epochId;
  } catch {
    noteUnreadable?.({ reason: 'bad-header' });
    return fail('bad-header');
  }
  const noKey = (): OpenResult => {
    noteUnreadable?.({ reason: 'no-key', tierId: tags.tierId, epochId });
    return fail('no-key');
  };
  // The cipher commits to its key, so of several at most one opens the fact.
  const all = keysAlike(keyFor, tags.tierId, epochId), able = all.keys.filter(({ key }) => key.length === 32);
  let text: string | null = null, root: string | undefined;
  try {
    for (const one of able) {
      try { text = decryptFactContent(ev.content, one.key, { kind: KIND_FACT, tierId: tags.tierId, epochId, devicePubkey: ev.pubkey }); if (able.length > 1) root = one.root; break; } catch { /* the next */ }
    }
  } finally {
    wipe(all); // spec 15 §3-§4: the copies are zeroed as soon as they have been used
  }
  if (text === null) return able.length === 0 || all.lacks ? noKey() : fail('decrypt-failed');
  const content = parseFactContent(text);
  if (!content) {
    const version = peekFactVersion(text);
    return version !== null ? { ok: false, reason: 'newer-version', version } : fail('unparseable');
  }
  return {
    ok: true,
    fact: { id: ev.id, author: ev.pubkey, tierId: tags.tierId, epochId, counter: tags.counter, createdAt: ev.created_at, content, ...(root === undefined ? {} : { root }) },
  };
}
