import { getEventHash, verifyEvent } from 'nostr-tools/pure';
import { HEX64 } from '../bytes';
import type { SignedEvent } from '../ports';

declare const verifiedBrand: unique symbol;

/**
 * An event whose signature and id this process has checked (only `verifySignedEvent` and `sealFact` create one), or one
 * read back from the device's own store, where `trustStored` recomputes the id and trusts the signature (spec 05 §4).
 */
export type VerifiedEvent = SignedEvent & { readonly [verifiedBrand]: true };

/** Strings only, no holes: a dense array of strings, copied. */
function copyTag(t: unknown): string[] | null {
  if (!Array.isArray(t)) return null;
  const out: string[] = [];
  for (let i = 0; i < t.length; i++) {
    if (!(i in t)) return null;
    const s: unknown = t[i];
    if (typeof s !== 'string') return null;
    out.push(s);
  }
  return out;
}

/** A fresh, plain copy with only the seven NIP-01 fields, or null if any is missing or mistyped. */
export function pickEvent(x: unknown): SignedEvent | null {
  if (typeof x !== 'object' || x === null) return null;
  const e = x as Record<string, unknown>;
  // Read each field exactly once, so a getter cannot show different values to the check and the copy.
  const { id, pubkey, sig, kind, created_at, content, tags } = e;
  if (typeof id !== 'string' || !HEX64.test(id)) return null;
  if (typeof pubkey !== 'string' || !HEX64.test(pubkey)) return null;
  if (typeof sig !== 'string' || !/^[0-9a-f]{128}$/.test(sig)) return null;
  if (typeof kind !== 'number' || !Number.isInteger(kind)) return null;
  if (typeof created_at !== 'number' || !Number.isInteger(created_at)) return null;
  if (typeof content !== 'string') return null;
  if (!Array.isArray(tags)) return null;
  const copiedTags: string[][] = [];
  for (let i = 0; i < tags.length; i++) {
    if (!(i in tags)) return null;
    const t = copyTag(tags[i]);
    if (!t) return null;
    copiedTags.push(t);
  }
  return { id, pubkey, sig, kind, created_at, content, tags: copiedTags };
}

/** Signature checks already passed in this process: entries `${id}:${pubkey}:${sig}` (spec 05 §4, embedded events). */
export type VerifyCache = Set<string>;

/** Frozen at runtime too: a verified event must not change after the check. */
function brand(picked: SignedEvent): VerifiedEvent {
  for (const t of picked.tags) Object.freeze(t);
  Object.freeze(picked.tags);
  return Object.freeze(picked) as VerifiedEvent;
}

/**
 * Verify a fresh copy, never the caller's object (nostr-tools caches results on a hidden symbol).
 * With a `cache`, the id is still recomputed every time (spec 05 §4); only the Schnorr check is skipped, and only when
 * this exact `id:pubkey:sig` already verified. A changed content changes the id and a changed sig misses the cache.
 */
export function verifySignedEvent(x: unknown, cache?: VerifyCache): VerifiedEvent | null {
  const picked = pickEvent(x);
  if (!picked) return null;
  const key = `${picked.id}:${picked.pubkey}:${picked.sig}`;
  if (cache?.has(key)) {
    // spec 05 §4: a cache hit skips only the signature; the id is recomputed from the fields.
    if (getEventHash(picked) !== picked.id) return null;
  } else {
    if (!verifyEvent({ ...picked })) return null;
    cache?.add(key);
  }
  return brand(picked);
}

/**
 * Read back an event from the device's own `events` store: shape check and id recompute, but NO signature check.
 * spec 05 §4 ("Verify on entry"): every event from outside is fully verified before it is stored, and only Fathom writes
 * that store, so re-checking every signature on every start would only repeat work. Anyone who can write the store can
 * also change the app. Use ONLY for rows read from that store; anything from a relay, an import or a peer goes through
 * `verifySignedEvent`. Not exported from the core's public index.
 */
export function trustStored(raw: unknown): VerifiedEvent | null {
  const picked = pickEvent(raw);
  if (!picked) return null;
  // spec 05 §4: the id is recomputed even for a trusted row; the signature is not.
  if (getEventHash(picked) !== picked.id) return null;
  return brand(picked);
}
