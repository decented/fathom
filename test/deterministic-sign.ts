import { schnorr } from '@noble/curves/secp256k1.js';
import { getEventHash } from 'nostr-tools/pure';
import { fromHex, toHex } from '../src/lib/core/bytes';
import { type VerifiedEvent, verifySignedEvent } from '../src/lib/core/events/event';
import type { EventTemplate } from '../src/lib/core/ports';

/**
 * Sign with BIP-340 and fixed (zero) aux randomness, so the same template and key always give the same bytes.
 * nostr-tools' finalizeEvent draws fresh randomness. The signature is real and verifies. Tests only.
 */
export function signDeterministic(t: EventTemplate, secretKey: Uint8Array): VerifiedEvent {
  const pubkey = toHex(schnorr.getPublicKey(secretKey));
  const unsigned = { kind: t.kind, created_at: t.created_at, tags: t.tags.map((x) => [...x]), content: t.content, pubkey };
  const id = getEventHash(unsigned);
  const sig = toHex(schnorr.sign(fromHex(id, 32), secretKey, new Uint8Array(32)));
  const ev = verifySignedEvent({ ...unsigned, id, sig });
  if (!ev) throw new Error('deterministic sign: event did not verify');
  return ev;
}
