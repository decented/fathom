import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromBase64, fromHex, HEX64, toHex } from '../bytes';

// A pure, offline reader for OpenTimestamps "detached timestamp" proofs (spec 03 §5, 06 §4 `timestamp`; M7 part 3).
// It reads the binary format, replays the proof's hash operations from its starting digest, and reports what each attestation commits to.
// It does NOT talk to any calendar or block explorer, and it does NOT check anything against Bitcoin: a Bitcoin attestation here is a claim
// ("this commitment is in block N"), not a verified fact. Never throws: hostile input comes back as a typed error.
//
// Format (as written by python-opentimestamps / opentimestamps-client; the names there are in brackets):
//   header     00 'OpenTimestamps' 00 00 'Proof' 00 bf 89 e2 e8 84 e8 92 94   (31 bytes of magic)
//   version    varuint, must be 1
//   file hash  one op byte (sha1 02, ripemd160 03, sha256 08, keccak256 67) then the digest (20, 20, 32, 32 bytes); only the length is needed to read it
//   tree       a node reads a tag byte; while the tag is ff (a fork) it reads one branch and the next tag; the last branch has no ff before it
//   branch     00 attestation | f0 append(varbytes) | f1 prepend(varbytes) | 08 sha256 | 03 ripemd160; an op is followed by the node for its result
//              SHA-1 (02), Keccak-256 (67) and any other operation are refused as `unsupported-op` (decision, docs/m7-timestamps.md: they would pull a second hash
//              family into the first page's size budget, calendars that serve a batch id do not use them, and a proof cannot be half read)
//   attestation  8-byte tag, then a varbytes payload (varuint length, then bytes)
//   varuint    little-endian base 128, high bit set means "more"
//
// Byte order: every message here is the raw byte string the operations produce. For a Bitcoin attestation the message is the block's merkle
// root in the byte order of the block header (the "internal", little-endian order). Explorers print that hash reversed, so
// `explorerOrderHex` gives the explorer's form. Nothing in this file compares it with a block.
//
// What is verified: structure and bounds; the starting digest; the hash chain from it to each attestation's message.
// What is not: that the block exists, that its merkle root equals the message, the block's date, or that a pending URI answers.

export const MAX_OTS_BYTES = 49152; // 48 KiB decoded; base64 of this is exactly the 65,536 characters the `timestamp` fact allows
export const MAX_OTS_BASE64 = 65536;
export const MAX_DEPTH = 256; // nested operations on any one path (the reference reader's recursion limit)
export const MAX_STEPS = 4096; // branches read in all: operations and attestations together
export const MAX_VARBYTES = 4096; // an operand or an attestation payload
export const MAX_MESSAGE_BYTES = 4096; // the longest message an operation may produce
export const MAX_WORK_BYTES = 4 * 1024 * 1024; // all the bytes the operations read, added up
export const MAX_URI_BYTES = 1000;
export const MAX_BLOCK_HEIGHT = 0xffffffff;

export type OtsErrorCode =
  | 'too-large'
  | 'bad-base64'
  | 'bad-magic'
  | 'unsupported-version'
  | 'bad-file-op'
  | 'truncated'
  | 'trailing-bytes'
  | 'bad-length'
  | 'unsupported-op'
  | 'message-too-long'
  | 'too-deep'
  | 'too-many-steps'
  | 'too-much-work'
  | 'bad-attestation'
  | 'malformed';

export type HashOp = 'sha1' | 'ripemd160' | 'sha256' | 'keccak256';

export type Attestation =
  /** The proof says `message` is committed in Bitcoin block `height`. Not checked against Bitcoin. */
  | { kind: 'bitcoin'; height: number; message: Uint8Array }
  /** A calendar promised to attest later; `uri` is where an upgrade could be asked for. Nothing here contacts it. */
  | { kind: 'pending'; uri: string; message: Uint8Array }
  /** Any other notary (another chain, a future kind): kept, never interpreted. `tag` is the 8 tag bytes in hex. */
  | { kind: 'unknown'; tag: string; payloadBytes: number; message: Uint8Array };

export interface OtsProof {
  /** How the starting digest was made from the stamped data; Fathom only accepts `sha256` as a batch commitment. */
  hashOp: HashOp;
  /** The starting digest the proof's operations are replayed from. */
  digest: Uint8Array;
  /** Every attestation in the tree, in file order. */
  attestations: Attestation[];
  /** The bytes the operations read in all, at most `MAX_WORK_BYTES`: what replaying this proof cost, for a caller that keeps a budget over many proofs. */
  work: number;
}

export type OtsResult = { ok: true; proof: OtsProof } | { ok: false; error: OtsErrorCode };

/** `commits`: the proof starts from exactly the given batch id (and used sha256 as its file hash). */
export type ProofReading = { ok: true; commits: boolean; attestations: Attestation[]; work: number } | { ok: false; error: OtsErrorCode };

const MAGIC = new Uint8Array([0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00, 0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94]);
const TAG_BITCOIN = '0588960d73d71901';
const TAG_PENDING = '83dfe30d2ef90c8e';
const URI_CHARS = /^[A-Za-z0-9._:/-]*$/;
const FILE_OPS: Record<number, { name: HashOp; length: number }> = {
  0x02: { name: 'sha1', length: 20 },
  0x03: { name: 'ripemd160', length: 20 },
  0x08: { name: 'sha256', length: 32 },
  0x67: { name: 'keccak256', length: 32 },
};

/** Internal: unwinds the parse with the typed reason. Never escapes this module. */
class Fail {
  constructor(readonly code: OtsErrorCode) {}
}

interface State {
  steps: number;
  work: number;
  attestations: Attestation[];
}

class Reader {
  i = 0;
  constructor(readonly b: Uint8Array) {}
  byte(): number {
    if (this.i >= this.b.length) throw new Fail('truncated');
    return this.b[this.i++]!;
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.i + n > this.b.length) throw new Fail('truncated');
    const out = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return out;
  }
  /** Little-endian base 128. At most 7 bytes (49 bits), so the value is always an exact integer (below 2^53); a longer one is refused as malformed. */
  varuint(code: OtsErrorCode = 'bad-length'): number {
    let value = 0;
    let scale = 1;
    for (let n = 0; n < 7; n++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      scale *= 128;
    }
    throw new Fail(code);
  }
  varbytes(max: number): Uint8Array {
    const n = this.varuint();
    if (n > max) throw new Fail('bad-length');
    return this.take(n);
  }
  atEnd(): boolean {
    return this.i === this.b.length;
  }
}

function unary(tag: number, msg: Uint8Array): Uint8Array | null {
  switch (tag) {
    case 0x08:
      return sha256(msg);
    case 0x03:
      return ripemd160(msg);
    default:
      return null;
  }
}

/** Read a known attestation's payload with `read`, which must use all of it; any fault in it is `bad-attestation`. */
function inPayload<T>(payload: Uint8Array, read: (p: Reader) => T): T {
  const p = new Reader(payload);
  let value: T;
  try {
    value = read(p);
  } catch {
    throw new Fail('bad-attestation');
  }
  if (!p.atEnd()) throw new Fail('bad-attestation');
  return value;
}

function attestation(r: Reader, msg: Uint8Array, st: State): void {
  const tag = toHex(r.take(8));
  const payload = r.varbytes(MAX_VARBYTES);
  if (tag === TAG_BITCOIN) {
    // A known tag's payload must be read exactly: a short, long or oversized one is a bad attestation, not an unknown one.
    const height = inPayload(payload, (p) => p.varuint());
    if (height > MAX_BLOCK_HEIGHT) throw new Fail('bad-attestation');
    st.attestations.push({ kind: 'bitcoin', height, message: msg });
  } else if (tag === TAG_PENDING) {
    const uri = inPayload(payload, (p) => new TextDecoder('utf-8', { fatal: true }).decode(p.varbytes(MAX_URI_BYTES)));
    if (!URI_CHARS.test(uri)) throw new Fail('bad-attestation');
    st.attestations.push({ kind: 'pending', uri, message: msg });
  } else {
    st.attestations.push({ kind: 'unknown', tag, payloadBytes: payload.length, message: msg });
  }
}

function branch(r: Reader, tag: number, msg: Uint8Array, depth: number, st: State): void {
  if (++st.steps > MAX_STEPS) throw new Fail('too-many-steps');
  if (tag === 0x00) return attestation(r, msg, st);
  if (depth + 1 > MAX_DEPTH) throw new Fail('too-deep');
  let next: Uint8Array;
  if (tag === 0xf0 || tag === 0xf1) {
    const arg = r.varbytes(MAX_VARBYTES);
    if (arg.length === 0) throw new Fail('bad-length');
    const length = msg.length + arg.length;
    if (length > MAX_MESSAGE_BYTES) throw new Fail('message-too-long');
    st.work += length;
    if (st.work > MAX_WORK_BYTES) throw new Fail('too-much-work');
    next = new Uint8Array(length);
    next.set(tag === 0xf0 ? msg : arg, 0);
    next.set(tag === 0xf0 ? arg : msg, tag === 0xf0 ? msg.length : arg.length);
  } else {
    st.work += msg.length;
    if (st.work > MAX_WORK_BYTES) throw new Fail('too-much-work');
    const out = unary(tag, msg);
    if (out === null) throw new Fail('unsupported-op');
    next = out;
  }
  node(r, next, depth + 1, st);
}

function node(r: Reader, msg: Uint8Array, depth: number, st: State): void {
  let tag = r.byte();
  while (tag === 0xff) {
    branch(r, r.byte(), msg, depth, st);
    tag = r.byte();
  }
  branch(r, tag, msg, depth, st);
}

/** Read a detached OpenTimestamps proof. Always returns; the reason for a refusal is in `error`. */
export function parseOts(bytes: Uint8Array): OtsResult {
  try {
    if (bytes.length > MAX_OTS_BYTES) return { ok: false, error: 'too-large' };
    const r = new Reader(bytes);
    for (let i = 0; i < MAGIC.length; i++) if (r.i >= bytes.length || r.byte() !== MAGIC[i]) return { ok: false, error: 'bad-magic' };
    if (r.varuint('unsupported-version') !== 1) return { ok: false, error: 'unsupported-version' };
    const op = FILE_OPS[r.byte()];
    if (!op) return { ok: false, error: 'bad-file-op' };
    const digest = r.take(op.length);
    const st: State = { steps: 0, work: 0, attestations: [] };
    node(r, digest, 0, st);
    if (!r.atEnd()) return { ok: false, error: 'trailing-bytes' };
    return { ok: true, proof: { hashOp: op.name, digest, attestations: st.attestations, work: st.work } };
  } catch (e) {
    return { ok: false, error: e instanceof Fail ? e.code : 'malformed' };
  }
}

/** A proof as the `timestamp` fact stores it: standard base64 of the whole `.ots` file. */
export function parseOtsBase64(ots: string): OtsResult {
  if (ots.length > MAX_OTS_BASE64) return { ok: false, error: 'too-large' };
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(ots);
  } catch {
    return { ok: false, error: 'bad-base64' };
  }
  return parseOts(bytes);
}

/** Whether the proof starts from exactly this 64-hex batch id, with sha256 as its file hash. A proof that does not is not a proof about the batch. */
export function commitsTo(proof: OtsProof, batchId: string): boolean {
  if (proof.hashOp !== 'sha256' || !HEX64.test(batchId)) return false;
  const want = fromHex(batchId, 32);
  return proof.digest.length === want.length && proof.digest.every((b, i) => b === want[i]);
}

/** Header bytes before the tree for a SHA-256 proof: the magic (31), the version (1), the file-hash op (1) and the digest (32). */
const HEADER_BYTES = MAGIC.length + 1 + 1 + 32;
/** The base64 characters that hold those bytes, rounded up to whole groups of four (no padding, so the prefix decodes on its own). */
// Base64 characters covering HEADER_BYTES (65): ceil(65 / 3) * 4. A literal, because core modules may not run code at load (core-pure).
const HEADER_CHARS = 88;

/**
 * Whether the stored text opens like a proof whose file hash is SHA-256 over exactly this batch id, decided from the first bytes alone.
 * It decodes at most `HEADER_CHARS` characters and replays nothing, so it is the cheap gate before `readProof`: a text that fails it
 * cannot commit to the batch whatever its tree holds. It does not say the rest of the file is well formed.
 */
export function startsFromBatch(ots: string, batchId: string): boolean {
  if (ots.length > MAX_OTS_BASE64 || !HEX64.test(batchId)) return false;
  let head: Uint8Array;
  try {
    head = fromBase64(ots.length > HEADER_CHARS ? ots.slice(0, HEADER_CHARS) : ots);
  } catch {
    return false;
  }
  if (head.length < HEADER_BYTES) return false;
  for (let i = 0; i < MAGIC.length; i++) if (head[i] !== MAGIC[i]) return false;
  if (head[MAGIC.length] !== 1 || head[MAGIC.length + 1] !== 0x08) return false;
  const want = fromHex(batchId, 32);
  return want.every((b, i) => head[MAGIC.length + 2 + i] === b);
}

/** Read a stored proof for one batch: what it attests, and whether it is about this batch at all. */
export function readProof(ots: string, batchId: string): ProofReading {
  const parsed = parseOtsBase64(ots);
  if (!parsed.ok) return parsed;
  return { ok: true, commits: commitsTo(parsed.proof, batchId), attestations: parsed.proof.attestations, work: parsed.proof.work };
}

/** A Bitcoin attestation's message in the byte order block explorers print (the header order reversed). */
export function explorerOrderHex(message: Uint8Array): string {
  return toHex(Uint8Array.from(message).reverse());
}
