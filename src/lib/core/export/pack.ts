import { fromHex, toHex } from '../bytes';

// The pack (spec 05 §9 "Container"): what sits inside the encryption. Records, each a type byte (1 manifest, 2 events,
// 3 blob), for a blob its 32-byte SHA-256, then the payload length as a big-endian uint64 and the payload. The manifest
// comes first and once, then the events once, then the blobs in ascending hash order, each hash once. No entry-count or
// size limit beyond what a JS number can hold (lengths above Number.MAX_SAFE_INTEGER are refused).

const T_MANIFEST = 1 as const;
const T_EVENTS = 2 as const;
const T_BLOB = 3 as const;
const HASH_BYTES = 32;
const TWO32 = 0x1_0000_0000;
const MAX_HI = 0x1fffff; // hi word of Number.MAX_SAFE_INTEGER (2^53 - 1)

export type PackRecordType = 1 | 2 | 3;
export const PACK_MANIFEST = T_MANIFEST;
export const PACK_EVENTS = T_EVENTS;
export const PACK_BLOB = T_BLOB;

export interface Pack {
  manifest: Uint8Array;
  events: Uint8Array;
  /** Hash (lowercase hex) to bytes, in ascending hash order. */
  blobs: Map<string, Uint8Array>;
}

function lengthField(n: number): Uint8Array {
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, Math.floor(n / TWO32));
  dv.setUint32(4, n % TWO32);
  return out;
}

/** A record's head: its type byte, a blob's hash, then the payload length (spec 05 §9). */
export function recordHead(type: PackRecordType, length: number, sha256?: string): Uint8Array {
  const hashed = type === T_BLOB;
  const out = new Uint8Array(1 + (hashed ? HASH_BYTES : 0) + 8);
  out[0] = type;
  if (hashed) out.set(fromHex(sha256!, HASH_BYTES), 1);
  out.set(lengthField(length), out.length - 8);
  return out;
}

/** Write a pack. `blobs` must be in strictly ascending hash order (lowercase hex), which also rules out duplicates; throws otherwise. */
export function writePack(manifest: Uint8Array, events: Uint8Array, blobs: readonly { sha256: string; bytes: Uint8Array }[]): Uint8Array {
  let prev = '';
  let total = 9 + manifest.length + 9 + events.length;
  for (const b of blobs) {
    if (b.sha256 <= prev) throw new Error('pack: blobs must be in strictly ascending hash order');
    prev = b.sha256;
    total += 1 + HASH_BYTES + 8 + b.bytes.length;
  }
  // One buffer, filled in place: no spreading of an unbounded number of parts.
  const out = new Uint8Array(total);
  let off = 0;
  const put = (...parts: Uint8Array[]): void => {
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
  };
  put(recordHead(T_MANIFEST, manifest.length), manifest, recordHead(T_EVENTS, events.length), events);
  for (const b of blobs) put(recordHead(T_BLOB, b.bytes.length, b.sha256), b.bytes);
  return out;
}

/** What a pack reader is told, in file order. `data` pieces are valid only during the call, and add up to the record's `length`. */
export interface PackHandler {
  record(type: PackRecordType, length: number, hash: string): void;
  data(piece: Uint8Array): void;
  end(): void;
}

/**
 * Reads a pack strictly as it arrives, in pieces of any size (spec 05 §9). Known types only, in order (manifest, events, then blobs with strictly ascending hashes), every length
 * within `total` (the pack's whole size), nothing left over. `feed` and `finish` throw at the first deviation; a record's head is checked before a byte of its payload is passed on.
 */
export function packReader(total: number, h: PackHandler): { feed(bytes: Uint8Array): void; finish(): void } {
  const fail = (why: string): never => {
    throw new Error(`pack: ${why}`);
  };
  const head = new Uint8Array(HASH_BYTES + 8);
  let consumed = 0;
  let seen = 0; // records begun
  let prev = '';
  let type: PackRecordType = T_MANIFEST;
  let need = 0; // head bytes after the type byte
  let got = 0;
  let body = -1; // payload bytes left; -1 between records or in a head
  let inHead = false;
  const closeHead = (): void => {
    const dv = new DataView(head.buffer);
    const lengthAt = need - 8;
    const hash = type === T_BLOB ? toHex(head.subarray(0, HASH_BYTES)) : '';
    const hi = dv.getUint32(lengthAt);
    if (hi > MAX_HI) fail('length too large');
    const length = hi * TWO32 + dv.getUint32(lengthAt + 4);
    if (length > total - consumed) fail('length beyond the end');
    if (type === T_BLOB) {
      if (hash <= prev) fail('blobs out of order');
      prev = hash;
    }
    inHead = false;
    h.record(type, length, hash);
    body = length;
    if (body === 0) {
      body = -1;
      h.end();
    }
  };
  return {
    feed(bytes) {
      let off = 0;
      while (off < bytes.length) {
        if (body > 0) {
          const n = Math.min(body, bytes.length - off);
          h.data(bytes.subarray(off, off + n));
          off += n;
          consumed += n;
          body -= n;
          if (body === 0) {
            body = -1;
            h.end();
          }
        } else if (inHead) {
          const n = Math.min(need - got, bytes.length - off);
          head.set(bytes.subarray(off, off + n), got);
          off += n;
          consumed += n;
          got += n;
          if (got === need) closeHead();
        } else {
          const t = bytes[off]!;
          const want = seen === 0 ? T_MANIFEST : seen === 1 ? T_EVENTS : T_BLOB;
          if (t !== want) fail('unexpected record type');
          type = want;
          seen += 1;
          off += 1;
          consumed += 1;
          need = (want === T_BLOB ? HASH_BYTES : 0) + 8;
          got = 0;
          inHead = true;
        }
      }
    },
    finish() {
      if (inHead || body > 0 || seen < 2) fail('truncated');
      if (consumed !== total) fail('size mismatch');
    },
  };
}

/**
 * Read a pack strictly (spec 05 §9); null on any deviation, never throws. Each record consumes at least nine bytes, so the
 * loop is bounded by the input. Payloads are views into `pack`.
 */
export function readPack(pack: Uint8Array): Pack | null {
  try {
    if (!(pack instanceof Uint8Array)) return null;
    let manifest: Uint8Array | null = null;
    let events: Uint8Array | null = null;
    const blobs = new Map<string, Uint8Array>();
    const empty = pack.subarray(0, 0);
    let current: { type: PackRecordType; hash: string; bytes: Uint8Array } = { type: T_MANIFEST, hash: '', bytes: empty };
    const reader = packReader(pack.length, {
      record: (type, _length, hash) => {
        current = { type, hash, bytes: empty };
      },
      data: (piece) => {
        current.bytes = piece; // one `feed`, so one piece: a view of the whole payload
      },
      end: () => {
        if (current.type === T_MANIFEST) manifest = current.bytes;
        else if (current.type === T_EVENTS) events = current.bytes;
        else blobs.set(current.hash, current.bytes);
      },
    });
    reader.feed(pack);
    reader.finish();
    if (manifest === null || events === null) return null;
    return { manifest, events, blobs };
  } catch {
    return null;
  }
}
