import { gcm } from '@noble/ciphers/aes.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, HEX64, utf8 } from '../bytes';

// The `.fathom` container (spec 05 §9 "Container"): magic, header length, header JSON, then the body in encrypted chunks.

export const EXPORT_FORMAT = 1;
export const MAGIC = utf8('FATHOM1\n');
export const CHUNK_SIZE = 1024 * 1024;
const TAG_SIZE = 16;
const FULL_CHUNK = CHUNK_SIZE + TAG_SIZE;
const AAD_PREFIX = utf8('fathom-export-v1');
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_KEYS = 4096;
const HEX16 = /^[0-9a-f]{16}$/;

export interface ExportHeader {
  from: string;
  nonce: string;
  keys: { p: string; k: string }[];
}

// spec 05 §9: nonce = the header's 8 random bytes then the chunk index as a big-endian uint32.
function chunkNonce(nonce8: Uint8Array, index: number): Uint8Array {
  const n = new Uint8Array(12);
  n.set(nonce8);
  new DataView(n.buffer).setUint32(8, index);
  return n;
}

// spec 05 §9: associated data is "fathom-export-v1", the SHA-256 of the header JSON bytes, then one byte: 1 on the last chunk, else 0.
function chunkAad(headerHash: Uint8Array, last: boolean): Uint8Array {
  return concat(AAD_PREFIX, headerHash, Uint8Array.of(last ? 1 : 0));
}

/** The header JSON exactly as written into the file (spec 05 §9 file layout). */
export function encodeHeader(header: ExportHeader): Uint8Array {
  return utf8(JSON.stringify({ v: EXPORT_FORMAT, from: header.from, nonce: header.nonce, keys: header.keys.map(({ p, k }) => ({ p, k })) }));
}

/** SHA-256 of the header JSON bytes as written, which every chunk's associated data binds (spec 05 §9). */
export function headerHashOf(header: ExportHeader): Uint8Array {
  return sha256(encodeHeader(header));
}

/** Seals one chunk of the body under `exportKey` (spec 05 §9); the key is the caller's to zero. */
export function chunkSealer(exportKey: Uint8Array, nonce8: Uint8Array, headerHash: Uint8Array): (piece: Uint8Array, index: number, last: boolean) => Uint8Array {
  return (piece, index, last) => gcm(exportKey, chunkNonce(nonce8, index), chunkAad(headerHash, last)).encrypt(piece);
}

/** Opens one chunk of the body; throws if its tag does not hold, so no byte of an unauthenticated chunk comes out (spec 05 §9). The key is the caller's to zero. */
export function chunkOpener(exportKey: Uint8Array, nonce8: Uint8Array, headerHash: Uint8Array): (sealed: Uint8Array, index: number, last: boolean) => Uint8Array {
  return (sealed, index, last) => gcm(exportKey, chunkNonce(nonce8, index), chunkAad(headerHash, last)).decrypt(sealed);
}

/**
 * Takes the pack as pieces of any size and hands out sealed chunks in order (spec 05 §9). It holds at most one chunk's plaintext: a full chunk waits until the next byte
 * arrives, because whether it is the last is only then known. So the output is byte for byte `encryptBody`'s, and the pack's total length need not be known first.
 */
export interface BodyWriter {
  push(bytes: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  /** The write has failed: what is held of the pack is zeroed. */
  discard(): void;
}
export function bodyWriter(seal: (piece: Uint8Array, index: number, last: boolean) => Uint8Array, out: (sealed: Uint8Array) => void | Promise<void>): BodyWriter {
  const held = new Uint8Array(CHUNK_SIZE);
  let fill = 0;
  let index = 0;
  let finished = false;
  const emit = async (last: boolean): Promise<void> => {
    if (index > 0xffffffff) throw new Error('export: body too large');
    await out(seal(held.subarray(0, fill), index, last));
    index += 1;
    fill = 0;
  };
  return {
    async push(bytes) {
      if (finished) throw new Error('export: the body is finished');
      let off = 0;
      while (off < bytes.length) {
        if (fill === CHUNK_SIZE) await emit(false);
        const n = Math.min(CHUNK_SIZE - fill, bytes.length - off);
        held.set(bytes.subarray(off, off + n), fill);
        fill += n;
        off += n;
      }
    },
    async finish() {
      if (finished) return;
      finished = true;
      try {
        await emit(true);
      } finally {
        held.fill(0);
      }
    },
    discard() {
      finished = true;
      held.fill(0);
    },
  };
}

/**
 * Encrypt the pack in 1 MiB plaintext chunks (spec 05 §9). Every chunk but the last holds exactly 1 MiB; the last holds
 * 1..1 MiB. An empty body is still one chunk (empty plaintext, tag only, last = 1), so "no chunks" is never a valid body
 * and a truncation to nothing can't pass (decided here).
 */
export function encryptBody(plain: Uint8Array, exportKey: Uint8Array, nonce8: Uint8Array, headerHash: Uint8Array): Uint8Array {
  const count = Math.max(1, Math.ceil(plain.length / CHUNK_SIZE));
  if (count > 0xffffffff) throw new Error('export: body too large');
  const seal = chunkSealer(exportKey, nonce8, headerHash);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i++) parts.push(seal(plain.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE), i, i === count - 1));
  return concat(...parts);
}

/**
 * Where each sealed chunk of a body of `bodySize` bytes starts and ends (spec 05 §9): only the final chunk may be short, so the body's own length decides which is last. Null if
 * no chunk layout fits. Only the canonical shape opens (the opener's caller refuses an empty last chunk that is not the only one).
 */
export function chunkCount(bodySize: number): number | null {
  if (!Number.isSafeInteger(bodySize) || bodySize < TAG_SIZE) return null;
  const full = Math.floor((bodySize - 1) / FULL_CHUNK);
  if (bodySize - full * FULL_CHUNK < TAG_SIZE || full + 1 > 0x1_0000_0000) return null;
  return full + 1;
}

/** The plaintext bytes in a well-formed body of `bodySize` bytes. */
export function plainSize(bodySize: number, chunks: number): number {
  return bodySize - chunks * TAG_SIZE;
}

/** Reads sealed chunk `index` of `chunks` from `read(offset, size)` and opens it; throws on a short read, a bad tag, or an empty last chunk that is not the only one. */
export async function readChunk(read: (offset: number, size: number) => Promise<Uint8Array>, open: (sealed: Uint8Array, index: number, last: boolean) => Uint8Array, bodySize: number, chunks: number, index: number): Promise<{ sealed: Uint8Array; plain: Uint8Array }> {
  const last = index === chunks - 1;
  const size = last ? bodySize - index * FULL_CHUNK : FULL_CHUNK;
  const sealed = await read(index * FULL_CHUNK, size);
  if (sealed.length !== size) throw new Error('export: short read');
  const plain = open(sealed, index, last);
  if (last && plain.length === 0 && index > 0) throw new Error('export: empty last chunk');
  return { sealed, plain };
}

/**
 * Decrypt a chunked body under the header's hash (spec 05 §9); null on any failure, never throws. Exactly the final chunk must carry last = 1 (spec 05 §9), so a
 * dropped, added or altered chunk fails. Only the canonical shape opens: the last chunk is empty only when it is the
 * only chunk, so the writer's output is the single accepted encoding of a given plaintext.
 */
export function decryptBody(body: Uint8Array, exportKey: Uint8Array, nonce8: Uint8Array, headerHash: Uint8Array): Uint8Array | null {
  try {
    if (body.length < TAG_SIZE) return null;
    const open = chunkOpener(exportKey, nonce8, headerHash);
    const parts: Uint8Array[] = [];
    let off = 0;
    for (let i = 0; off < body.length; i++) {
      const remaining = body.length - off;
      const last = remaining <= FULL_CHUNK;
      const size = last ? remaining : FULL_CHUNK;
      if (size < TAG_SIZE) return null;
      const plain = open(body.subarray(off, off + size), i, last);
      if (last && plain.length === 0 && i > 0) return null;
      parts.push(plain);
      off += size;
    }
    return concat(...parts);
  } catch {
    return null;
  }
}

/** File = magic ‖ uint32 BE header length ‖ header JSON ‖ encrypted body (spec 05 §9). */
export function buildContainer(header: ExportHeader, body: Uint8Array): Uint8Array {
  const json = encodeHeader(header);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, json.length);
  return concat(MAGIC, len, json, body);
}

/** The most a file's start can take up before its body: magic, header length, header (spec 05 §9 file layout). `parseContainer` needs no more than this. */
export const MAX_PREFIX_BYTES = 12 + MAX_HEADER_BYTES;

/** Whether a header says it is of a format number higher than this version knows. Never throws. */
export function newerContainer(file: Uint8Array): boolean {
  try {
    if (MAGIC.some((b, i) => file[i] !== b)) return false;
    const len = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(MAGIC.length);
    const start = MAGIC.length + 4;
    if (len > MAX_HEADER_BYTES || start + len > file.length) return false;
    const h = JSON.parse(new TextDecoder().decode(file.subarray(start, start + len))) as { v?: unknown } | null;
    return isNewerFormat(h?.v);
  } catch {
    return false;
  }
}

/** A format number above this version's: a whole number, so that anything else stays a file that cannot be read. */
export const isNewerFormat = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > EXPORT_FORMAT;

/** The header and where the body starts; null for anything that isn't a well-formed container. Never throws. */
export function parseContainer(file: Uint8Array): { header: ExportHeader; bodyStart: number; headerHash: Uint8Array } | null {
  try {
    if (!(file instanceof Uint8Array) || file.length < MAGIC.length + 4) return null;
    for (let i = 0; i < MAGIC.length; i++) if (file[i] !== MAGIC[i]) return null;
    const len = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(MAGIC.length);
    const start = MAGIC.length + 4;
    if (len > MAX_HEADER_BYTES || start + len > file.length) return null;
    const headerBytes = file.subarray(start, start + len);
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const h = raw as Record<string, unknown>;
    if (h.v !== EXPORT_FORMAT || typeof h.from !== 'string' || !HEX64.test(h.from)) return null;
    if (typeof h.nonce !== 'string' || !HEX16.test(h.nonce)) return null;
    if (!Array.isArray(h.keys) || h.keys.length > MAX_KEYS) return null;
    const keys: { p: string; k: string }[] = [];
    for (const e of h.keys) {
      if (typeof e !== 'object' || e === null) return null;
      const { p, k } = e as Record<string, unknown>;
      if (typeof p !== 'string' || !HEX64.test(p) || typeof k !== 'string' || k.length === 0) return null;
      keys.push({ p, k });
    }
    return { header: { from: h.from, nonce: h.nonce, keys }, bodyStart: start + len, headerHash: sha256(headerBytes) };
  } catch {
    return null;
  }
}
