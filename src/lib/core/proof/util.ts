import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toHex } from '../bytes';

// Small copies of helpers from facts/fields and facts/order (spec 02 §4 cuts, 06 §4 device item ids, 05 §3 order). The proof modules are loaded apart from the first page;
// importing those two modules from here made the bundler split the first page's chunk that holds them, which costs first-page bytes (spec 16 §9 budget).

/** spec 02 §4: a cut is `0` or `<n>:<batch id>`. */
export const PROOF_CUT_RE = /^(?:0|[1-9]\d{0,8}:[0-9a-f]{64})$/;

export const cutN = (cut: string): number => (cut === '0' ? 0 : Number(cut.slice(0, cut.indexOf(':'))));

/** spec 06 §4: a device fact's item is the first 32 hex of SHA-256(device pubkey). */
export const deviceItem = (device: string): string => toHex(sha256(fromHex(device, 32))).slice(0, 32);

/** spec 05 §3: by `l` (a canonical decimal), then event id. */
export function byL(a: { l: string; id: string }, b: { l: string; id: string }): number {
  const la = BigInt(a.l);
  const lb = BigInt(b.l);
  if (la !== lb) return la < lb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
