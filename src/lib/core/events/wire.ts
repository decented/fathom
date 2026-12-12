import type { SignedEvent } from '../ports';

/**
 * The canonical wire text of an event: JSON of exactly `id, pubkey, created_at, kind, tags, content, sig`, in that
 * order (spec 05 §4 "Wire form"). Stored, resent and exported byte for byte.
 */
export function wireJson(ev: SignedEvent): string {
  const { id, pubkey, created_at, kind, tags, content, sig } = ev;
  return JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig });
}

/** Parse stored or received wire text; never throws, and returns null on bad JSON (spec 05 §4). The result is untrusted. */
export function parseWire(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
