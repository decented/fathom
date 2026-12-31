import { fromBase64 } from '../bytes';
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
export type KeyLookup = (tierId: string, epochId: string) => Uint8Array | null;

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
  let key: Uint8Array | null = null;
  try {
    key = keyFor(tierId, epochId);
    return key?.length === 32;
  } catch {
    return false;
  } finally {
    key?.fill(0); // spec 15 §3-§4: the copy is only checked for its length, then zeroed
  }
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
  let key: Uint8Array | null;
  try {
    key = keyFor(tags.tierId, epochId);
  } catch {
    return noKey();
  }
  if (!key) return noKey();
  let text: string;
  try {
    if (key.length !== 32) return noKey();
    text = decryptFactContent(ev.content, key, { kind: KIND_FACT, tierId: tags.tierId, epochId, devicePubkey: ev.pubkey });
  } catch {
    return fail('decrypt-failed');
  } finally {
    key.fill(0); // spec 15 §3-§4: the copy is zeroed as soon as it has been used
  }
  const content = parseFactContent(text);
  if (!content) {
    const version = peekFactVersion(text);
    return version !== null ? { ok: false, reason: 'newer-version', version } : fail('unparseable');
  }
  return {
    ok: true,
    fact: { id: ev.id, author: ev.pubkey, tierId: tags.tierId, epochId, counter: tags.counter, createdAt: ev.created_at, content },
  };
}
