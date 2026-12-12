import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { HEX32 } from '../bytes';
import type { Rng, SignedEvent } from '../ports';
import { pickEvent } from './event';

export const KIND_FACT = 4460;

export interface DeviceKey {
  secretKey: Uint8Array;
  pubkey: string;
}

const MAX_KEY_ATTEMPTS = 8;

export function newDeviceKey(rng: Rng): DeviceKey {
  for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS; attempt++) {
    const secretKey = rng.bytes(32);
    if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
      throw new Error('device key: rng failed to produce a valid key');
    }
    try {
      return { secretKey, pubkey: getPublicKey(secretKey) };
    } catch {
      // Out-of-range scalar (probability ~2^-128): draw again.
    }
  }
  throw new Error('device key: rng failed to produce a valid key');
}

declare const clientKeyBrand: unique symbol;
/**
 * A NIP-46 client key: the one key a signer relay may see beside the identity (spec 01 §2, 05 §10). An adult's is the signing session key, a guardian's child sessions use `client:links`.
 * A type apart, so a device key does not compile where a client key is wanted (the brand exists only for the type checker). `secretKey` is the holder's to zero.
 */
export interface ClientKey {
  readonly secretKey: Uint8Array;
  readonly pubkey: string;
  readonly [clientKeyBrand]: true;
}
/** The client key behind these 32 bytes, which it holds rather than copies. Throws for an out-of-range scalar. */
export function clientKeyFromSecret(secretKey: Uint8Array): ClientKey {
  return { secretKey, pubkey: getPublicKey(secretKey) } as ClientKey;
}
export function newClientKey(rng: Rng): ClientKey {
  return newDeviceKey(rng) as ClientKey;
}

const COUNTER_RE = /^[1-9]\d{0,15}$/;

export function signFactEvent(args: {
  key: DeviceKey;
  tierId: string;
  counter: number;
  content: string;
  createdAt: number;
}): SignedEvent {
  if (!HEX32.test(args.tierId)) throw new Error('fact event: bad tier id');
  if (!Number.isSafeInteger(args.counter) || args.counter < 1) throw new Error('fact event: counter must be >= 1');
  if (!Number.isSafeInteger(args.createdAt) || args.createdAt < 0) throw new Error('fact event: bad created_at');
  const template = {
    kind: KIND_FACT,
    created_at: args.createdAt,
    tags: [
      ['v', args.tierId],
      ['c', String(args.counter)],
    ],
    content: args.content,
  };
  const signed = pickEvent(finalizeEvent(template, args.key.secretKey));
  if (!signed) throw new Error('fact event: signing produced an invalid event');
  return signed;
}

/** Exactly `[["v", tier], ["c", counter]]`, in that order. */
export function readFactTags(ev: SignedEvent): { tierId: string; counter: number } | null {
  if (ev.tags.length !== 2) return null;
  const [v, c] = ev.tags;
  if (!v || v.length !== 2 || v[0] !== 'v' || !HEX32.test(v[1]!)) return null;
  if (!c || c.length !== 2 || c[0] !== 'c' || !COUNTER_RE.test(c[1]!)) return null;
  const counter = Number(c[1]);
  if (!Number.isSafeInteger(counter)) return null;
  return { tierId: v[1]!, counter };
}

/** `created_at` is a display hint: never more than 300 s after the latest time seen from a relay. */
export function clampCreatedAt(deviceNowSec: number, latestRelaySec: number | null): number {
  if (latestRelaySec === null) return deviceNowSec;
  return Math.min(deviceNowSec, latestRelaySec + 300);
}
