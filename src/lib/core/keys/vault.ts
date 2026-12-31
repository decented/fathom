import { sha256 } from '@noble/hashes/sha2.js';
import { deriveContentKey } from 'dominion-protocol';
import { fromHex, HEX32, HEX64, toHex } from '../bytes';
import type { Rng } from '../ports';

/** Random 16-byte id (vault, tier, item), as 32 lowercase hex. */
export function newId(rng: Rng): string {
  return toHex(rng.bytes(16));
}

/** Random 32-byte vault root, as 64 lowercase hex. */
export function newRoot(rng: Rng): string {
  return toHex(rng.bytes(32));
}

/** A new root whose epoch ids none of the roots with these fingerprints shares: `named` are the ones the vault has had, here or not (spec 04 §6). */
export function newRootApart(rng: Rng, named: Iterable<string>): string {
  const taken = new Set([...named].map((fp) => fp.slice(0, 8)));
  for (let tries = 0; tries < 64; tries++) { const root = newRoot(rng); if (!taken.has(rootFingerprint(root).slice(0, 8))) return root; }
  throw new Error('new root: the random source keeps giving the same');
}

/** SHA-256 of the root bytes, as 64 lowercase hex. */
export function rootFingerprint(rootHex: string): string {
  if (!HEX64.test(rootHex)) throw new Error('root: expected 64 lowercase hex');
  return toHex(sha256(fromHex(rootHex, 32)));
}

const EPOCH_RE = /^e([1-9]\d{0,8})-([0-9a-f]{8})$/;

/** Epoch id `e<n>-<first 8 hex of SHA-256(root)>` (spec 04 §1). */
export function epochId(n: number, rootHex: string): string {
  if (!Number.isInteger(n) || n < 1 || n > 999_999_999) throw new Error('epoch id: n must be a positive integer');
  return `e${n}-${rootFingerprint(rootHex).slice(0, 8)}`;
}

/** Parse `e<n>-<fp8>` (n without leading zeros, 1..999999999); null if malformed. */
export function parseEpochId(id: string): { n: number; fp8: string } | null {
  const m = EPOCH_RE.exec(id);
  if (!m) return null;
  return { n: Number(m[1]), fp8: m[2]! };
}

/** Tier content key for an epoch: Dominion's deriveContentKey with Fathom's id checks first. The epoch id carries only 8 hex of the root's fingerprint, so this proves a prefix and no more: the caller picks the root by its full fingerprint (`ring-load.ts`). */
export function tierKey(rootHex: string, epoch: string, tierId: string): Uint8Array {
  if (!HEX64.test(rootHex)) throw new Error('root: expected 64 lowercase hex');
  const parsed = parseEpochId(epoch);
  if (!parsed) throw new Error('epoch id: malformed');
  if (!HEX32.test(tierId)) throw new Error('tier id: expected 32 lowercase hex');
  if (parsed.fp8 !== rootFingerprint(rootHex).slice(0, 8)) throw new Error('epoch id: root fingerprint mismatch');
  return deriveContentKey(rootHex, epoch, tierId);
}
