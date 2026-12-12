import { HEX64 } from '../bytes';
import { type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import { KIND_FACT } from '../events/fact-event';
import { MAX_CONTENT_CHARS } from '../facts/content';

const KIND_GIFT_WRAP = 1059;

/** spec 06 §1: the only kinds a device stores from outside. Kind 5 (NIP-09) is never acted on or stored (05 §6 step 1). */
export const STORED_KINDS = [KIND_FACT, KIND_GIFT_WRAP] as const;

export interface ReceiveResult {
  stored: string[];
  dropped: { id: string | null; reason: 'deleted' | 'invalid' | 'kind' | 'not-addressed' | 'duplicate' | 'too-large' | 'not-writer' }[];
}

type DropReason = ReceiveResult['dropped'][number]['reason'];

/** The raw object's `id` if it is a string; never throws (a hostile getter or proxy reads as no id). */
function rawId(raw: unknown): string | null {
  try {
    if (typeof raw !== 'object' || raw === null) return null;
    const id = (raw as { id?: unknown }).id;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/** An id worth reporting: 64 lowercase hex, else null (outside input is never echoed back unbounded). */
function reportable(id: string | null): string | null {
  return id !== null && HEX64.test(id) ? id : null;
}

/** The single `p` tag's value, or null when there are none or several. */
function addressee(ev: VerifiedEvent): string | null {
  let found: string | null = null;
  for (const t of ev.tags) {
    if (t[0] !== 'p') continue;
    if (found !== null || t.length < 2) return null;
    found = t[1]!;
  }
  return found;
}

/**
 * The gate before the rebuild (spec 05 §6 receive steps 1-2). Everything here is outside input, so every event is fully
 * verified (`verifySignedEvent`, never `trustStored`). Steps 3-7 happen in the session over the admitted events.
 * Admitted events keep their input order. Never throws.
 */
export function admit(
  raws: readonly unknown[],
  ctx: { deleted: Set<string>; known: Set<string>; addressees: ReadonlySet<string>; verify: VerifyCache },
): { admitted: VerifiedEvent[]; result: ReceiveResult } {
  const admitted: VerifiedEvent[] = [];
  const result: ReceiveResult = { stored: [], dropped: [] };
  if (!Array.isArray(raws)) return { admitted, result };
  const seen = new Set<string>();
  const drop = (id: string | null, reason: DropReason) => result.dropped.push({ id: reportable(id), reason });

  for (let i = 0; i < raws.length; i++) {
    const raw: unknown = raws[i];
    try {
      // spec 05 §6 step 1: the deletion barrier comes before any verification.
      const claimed = rawId(raw);
      if (claimed !== null && ctx.deleted.has(claimed)) {
        drop(claimed, 'deleted');
        continue;
      }
      // spec 05 §6 step 2: full verification of shape, id and signature.
      const ev = verifySignedEvent(raw, ctx.verify);
      if (!ev) {
        drop(claimed, 'invalid');
        continue;
      }
      // The barrier again on the recomputed id (verification guarantees it equals the claimed one; kept as a backstop).
      if (ctx.deleted.has(ev.id)) {
        drop(ev.id, 'deleted');
        continue;
      }
      // spec 06 §1: only 4460 and 1059 are stored; a kind 5 from anyone is dropped (05 §6 step 1).
      if (!(STORED_KINDS as readonly number[]).includes(ev.kind)) {
        drop(ev.id, 'kind');
        continue;
      }
      // spec 05 §6 step 2: deduplicate against stored ids and earlier events in this batch.
      if (ctx.known.has(ev.id) || seen.has(ev.id)) {
        drop(ev.id, 'duplicate');
        continue;
      }
      // spec 06 §1 (1059, `p` = recipient): keep a wrap only when it is addressed to this device or its person.
      if (ev.kind === KIND_GIFT_WRAP) {
        const to = addressee(ev);
        if (to === null || !ctx.addressees.has(to)) {
          drop(ev.id, 'not-addressed');
          continue;
        }
      }
      // spec 05 §6 step 5: the total parser bounds a fact's content (MAX_CONTENT_CHARS); larger is never stored.
      if (ev.kind === KIND_FACT && ev.content.length > MAX_CONTENT_CHARS) {
        drop(ev.id, 'too-large');
        continue;
      }
      seen.add(ev.id);
      admitted.push(ev);
      result.stored.push(ev.id);
    } catch {
      drop(null, 'invalid');
    }
  }
  return { admitted, result };
}

/** The ids a batch of raw inputs claims, for the deletion-barrier lookup before `admit` (spec 05 §6 step 1). Never throws. */
export function claimedIds(raws: readonly unknown[]): string[] {
  if (!Array.isArray(raws)) return [];
  const out: string[] = [];
  for (let i = 0; i < raws.length; i++) {
    const id = rawId(raws[i]);
    if (id !== null) out.push(id);
  }
  return out;
}

/** The result of a `receive` on a read-only session (spec 05 §4 one writer): nothing is stored, every input is dropped as `not-writer`. */
export function notWriter(raws: readonly unknown[]): ReceiveResult {
  const list: readonly unknown[] = Array.isArray(raws) ? raws : [];
  return { stored: [], dropped: list.map((raw) => ({ id: reportable(rawId(raw)), reason: 'not-writer' as const })) };
}
