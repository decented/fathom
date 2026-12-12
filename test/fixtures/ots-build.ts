import { fromBase64, fromHex, toBase64 } from '../../src/lib/core/bytes';

// Builds OpenTimestamps proof files for tests, straight from the format (see src/lib/core/proof/ots.ts), so a proof can start from a batch id made at run time.

/** The 31 magic bytes and version 1. */
export const OTS_HEADER = fromBase64('AE9wZW5UaW1lc3RhbXBzAABQcm9vZgC/ieLohOiSlAE=');
export const hexBytes = (h: string): Uint8Array => fromHex(h);
export const cat = (...parts: (Uint8Array | number[])[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
export const varuint = (n: number): number[] => {
  const out: number[] = [];
  do {
    const low = n % 128;
    n = Math.floor(n / 128);
    out.push(n > 0 ? low | 0x80 : low);
  } while (n > 0);
  return out;
};
export const varbytes = (b: Uint8Array | number[]): number[] => [...varuint(b.length), ...b];
export const BITCOIN_TAG = hexBytes('0588960d73d71901');
export const PENDING_TAG = hexBytes('83dfe30d2ef90c8e');
export const bitcoinLeaf = (height: number): number[] => [0x00, ...BITCOIN_TAG, ...varbytes(varuint(height))];
export const pendingLeaf = (uri = 'https://calendar.invalid'): number[] => [0x00, ...PENDING_TAG, ...varbytes(varbytes([...uri].map((c) => c.charCodeAt(0))))];
/** A proof file: the sha256 file hash over `digest`, then the tree bytes. */
export const otsFile = (tree: Uint8Array | number[], digest: Uint8Array, fileOp = 0x08): Uint8Array => cat(OTS_HEADER, [fileOp], digest, tree);
/** The same as base64, the way a `timestamp` fact stores it. */
export const otsBase64 = (tree: Uint8Array | number[], digestHex: string): string => toBase64(otsFile(tree, hexBytes(digestHex)));
