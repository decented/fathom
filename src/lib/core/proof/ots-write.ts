import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromHex, toHex } from '../bytes';
import { MAX_DEPTH, MAX_MESSAGE_BYTES, MAX_OTS_BYTES, MAX_STEPS, MAX_URI_BYTES, MAX_VARBYTES, MAX_WORK_BYTES, type OtsErrorCode } from './ots';

// The writing half of the OpenTimestamps format (M7 finish, D7; docs/m7-timestamps.md "Submission and upgrade"): a tree reader that keeps every
// branch as it was written, a writer that puts it back byte for byte, the batch's blinded tree (D2), and the graft of a calendar's upgrade fragment
// in place of a pending attestation. What it writes is exactly what `parseOts` (ots.ts) reads, and nothing else: append, prepend, SHA-256 and
// RIPEMD-160 operations, forks (`ff`) and attestations. Pure and offline; the stamping service (app/stamp.ts) does the asking.
//
// The tree keeps the file's own order (the reference writer sorts attestations before operations; a file it wrote reads back in that order, so a
// real file round-trips exactly). Attestation payloads are kept raw, so an unknown notary is written back unchanged. A merge or a graft appends
// branches in the order given; `parseOts` reads any order.

export const OTS_FILE_SHA256 = 0x08;
const OP_APPEND = 0xf0;
const OP_PREPEND = 0xf1;
const OP_SHA256 = 0x08;
const OP_RIPEMD160 = 0x03;
const FORK = 0xff;
const MAGIC = new Uint8Array([0x00, 0x4f, 0x70, 0x65, 0x6e, 0x54, 0x69, 0x6d, 0x65, 0x73, 0x74, 0x61, 0x6d, 0x70, 0x73, 0x00, 0x00, 0x50, 0x72, 0x6f, 0x6f, 0x66, 0x00, 0xbf, 0x89, 0xe2, 0xe8, 0x84, 0xe8, 0x92, 0x94]);
export const TAG_BITCOIN = '0588960d73d71901';
export const TAG_PENDING = '83dfe30d2ef90c8e';
const URI_CHARS = /^[A-Za-z0-9._:/-]*$/;
/** Bytes of the blinding nonce appended to the batch id (D2; the reference client's `OpAppend(os.urandom(16))`). */
export const NONCE_BYTES = 16;

export type OtsBranch =
  | { kind: 'attestation'; tag: Uint8Array; payload: Uint8Array }
  | { kind: 'op'; op: number; arg: Uint8Array | null; next: OtsNode };

/** A node: the branches that start from one message. A fork is a node with more than one branch. */
export interface OtsNode {
  branches: OtsBranch[];
}

export type TreeResult<T> = { ok: true; value: T } | { ok: false; error: OtsErrorCode };

class Fail {
  constructor(readonly code: OtsErrorCode) {}
}

class Reader {
  i = 0;
  steps = 0;
  constructor(readonly b: Uint8Array) {}
  byte(): number {
    if (this.i >= this.b.length) throw new Fail('truncated');
    return this.b[this.i++]!;
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.i + n > this.b.length) throw new Fail('truncated');
    const out = this.b.slice(this.i, this.i + n);
    this.i += n;
    return out;
  }
  varuint(): number {
    let value = 0;
    let scale = 1;
    for (let n = 0; n < 7; n++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      scale *= 128;
    }
    throw new Fail('bad-length');
  }
  varbytes(max: number): Uint8Array {
    const n = this.varuint();
    if (n > max) throw new Fail('bad-length');
    return this.take(n);
  }
}

function readBranch(r: Reader, tag: number, depth: number): OtsBranch {
  if (++r.steps > MAX_STEPS) throw new Fail('too-many-steps');
  if (tag === 0x00) return { kind: 'attestation', tag: r.take(8), payload: r.varbytes(MAX_VARBYTES) };
  if (depth + 1 > MAX_DEPTH) throw new Fail('too-deep');
  if (tag === OP_APPEND || tag === OP_PREPEND) {
    const arg = r.varbytes(MAX_VARBYTES);
    if (arg.length === 0) throw new Fail('bad-length');
    return { kind: 'op', op: tag, arg, next: readNode(r, depth + 1) };
  }
  if (tag === OP_SHA256 || tag === OP_RIPEMD160) return { kind: 'op', op: tag, arg: null, next: readNode(r, depth + 1) };
  throw new Fail('unsupported-op');
}

function readNode(r: Reader, depth: number): OtsNode {
  const branches: OtsBranch[] = [];
  let tag = r.byte();
  while (tag === FORK) {
    branches.push(readBranch(r, r.byte(), depth));
    tag = r.byte();
  }
  branches.push(readBranch(r, tag, depth));
  return { branches };
}

function attempt<T>(run: () => T): TreeResult<T> {
  try {
    return { ok: true, value: run() };
  } catch (e) {
    return { ok: false, error: e instanceof Fail ? e.code : 'malformed' };
  }
}

/**
 * A timestamp fragment as a calendar sends it (`POST /digest`, `GET /timestamp/...`): a bare tree with no header, read whole within `maxBytes` and
 * the reader's bounds. Its messages are not known here: they follow from whatever message the caller applies it to (`replay`).
 */
export function readFragment(bytes: Uint8Array, maxBytes: number): TreeResult<OtsNode> {
  if (bytes.length === 0 || bytes.length > maxBytes) return { ok: false, error: 'too-large' };
  return attempt(() => {
    const r = new Reader(bytes);
    const node = readNode(r, 0);
    if (r.i !== bytes.length) throw new Fail('trailing-bytes');
    return node;
  });
}

/** A whole detached proof with a SHA-256 file hash: its starting digest and its tree. */
export interface OtsFile {
  digest: Uint8Array;
  tree: OtsNode;
}

/** Reads a detached proof into its tree (SHA-256 file hash only, the only kind that can commit to a batch). */
export function readOtsFile(bytes: Uint8Array): TreeResult<OtsFile> {
  if (bytes.length > MAX_OTS_BYTES) return { ok: false, error: 'too-large' };
  return attempt(() => {
    const r = new Reader(bytes);
    for (const b of MAGIC) if (r.byte() !== b) throw new Fail('bad-magic');
    if (r.varuint() !== 1) throw new Fail('unsupported-version');
    if (r.byte() !== OTS_FILE_SHA256) throw new Fail('bad-file-op');
    const digest = r.take(32);
    const tree = readNode(r, 0);
    if (r.i !== bytes.length) throw new Fail('trailing-bytes');
    return { digest, tree };
  });
}

class Writer {
  out: number[] = [];
  bytes(b: Uint8Array): void {
    for (const x of b) this.out.push(x);
  }
  varuint(n: number): void {
    let v = n;
    while (v >= 0x80) {
      this.out.push((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    this.out.push(v);
  }
  varbytes(b: Uint8Array): void {
    this.varuint(b.length);
    this.bytes(b);
  }
}

function writeBranch(w: Writer, b: OtsBranch): void {
  if (b.kind === 'attestation') {
    w.out.push(0x00);
    w.bytes(b.tag);
    w.varbytes(b.payload);
    return;
  }
  w.out.push(b.op);
  if (b.arg) w.varbytes(b.arg);
  writeNode(w, b.next);
}

function writeNode(w: Writer, node: OtsNode): void {
  if (node.branches.length === 0) throw new Error('An OpenTimestamps node needs at least one branch');
  node.branches.forEach((b, i) => {
    if (i < node.branches.length - 1) w.out.push(FORK);
    writeBranch(w, b);
  });
}

/** The bytes of a bare tree, as a calendar would send it. */
export function writeFragment(node: OtsNode): Uint8Array {
  const w = new Writer();
  writeNode(w, node);
  return Uint8Array.from(w.out);
}

/** A whole detached proof: magic, version 1, SHA-256 file hash with `digest`, then the tree. */
export function writeOtsFile(file: OtsFile): Uint8Array {
  if (file.digest.length !== 32) throw new Error('A SHA-256 digest is 32 bytes');
  const w = new Writer();
  w.bytes(MAGIC);
  w.varuint(1);
  w.out.push(OTS_FILE_SHA256);
  w.bytes(file.digest);
  writeNode(w, file.tree);
  return Uint8Array.from(w.out);
}

/**
 * D2, the reference client's own blinding (opentimestamps-client `stamp`: "Add a nonce to ensure the timestamp doesn't leak information about the
 * file", `OpAppend(os.urandom(16))` then `OpSHA256()`): the digest a calendar is sent is SHA-256(batch id ‖ nonce), so the calendar never sees the
 * batch id.
 */
export function blindedDigest(batchId: string, nonce: Uint8Array): Uint8Array {
  if (nonce.length !== NONCE_BYTES) throw new Error('The nonce is 16 bytes');
  return sha256(concat(fromHex(batchId, 32), nonce));
}

/** One node holding every branch of the given nodes, in order: the fork into each calendar's branch (D4). */
export function mergeNodes(nodes: readonly OtsNode[]): OtsNode {
  return { branches: nodes.flatMap((n) => n.branches) };
}

/** The proof of a batch (D4): batch id → append nonce → SHA-256 → the calendars' branches, merged. */
export function batchProof(batchId: string, nonce: Uint8Array, calendars: readonly OtsNode[]): Uint8Array {
  if (nonce.length !== NONCE_BYTES) throw new Error('The nonce is 16 bytes');
  const tree: OtsNode = { branches: [{ kind: 'op', op: OP_APPEND, arg: nonce, next: { branches: [{ kind: 'op', op: OP_SHA256, arg: null, next: mergeNodes(calendars) }] } }] };
  return writeOtsFile({ digest: fromHex(batchId, 32), tree });
}

function apply(op: number, arg: Uint8Array | null, msg: Uint8Array): Uint8Array {
  if (op === OP_APPEND) return concat(msg, arg!);
  if (op === OP_PREPEND) return concat(arg!, msg);
  return op === OP_SHA256 ? sha256(msg) : ripemd160(msg);
}

/** An attestation reached by replaying a tree: where it sits (its node and index there, for a graft) and the message it commits to. */
export interface Reached {
  node: OtsNode;
  index: number;
  tag: string;
  payload: Uint8Array;
  message: Uint8Array;
}

/**
 * Replays a tree from `message` and lists every attestation with the message it commits to. Bounded as the reader is (message length, work); a tree
 * the reader would refuse is refused here too, so nothing beyond those bounds is ever computed. `maxWork` lowers the work bound (the stamping service
 * holds a calendar's own fragment to far less than a whole file may cost).
 */
export function replay(tree: OtsNode, message: Uint8Array, maxWork: number = MAX_WORK_BYTES): TreeResult<Reached[]> {
  return attempt(() => {
    const out: Reached[] = [];
    let work = 0;
    const walk = (node: OtsNode, msg: Uint8Array): void => {
      node.branches.forEach((b, index) => {
        if (b.kind === 'attestation') {
          out.push({ node, index, tag: toHex(b.tag), payload: b.payload, message: msg });
          return;
        }
        const length = b.arg ? msg.length + b.arg.length : msg.length;
        if (b.arg && length > MAX_MESSAGE_BYTES) throw new Fail('message-too-long');
        work += length;
        if (work > Math.min(maxWork, MAX_WORK_BYTES)) throw new Fail('too-much-work');
        walk(b.next, apply(b.op, b.arg, msg));
      });
    };
    walk(tree, message);
    return out;
  });
}

/** The calendar address of a pending attestation's payload, or null when it is not one the reader would accept. */
export function pendingUri(a: Pick<Reached, 'tag' | 'payload'>): string | null {
  if (a.tag !== TAG_PENDING) return null;
  const r = new Reader(a.payload);
  try {
    const raw = r.varbytes(MAX_URI_BYTES);
    if (r.i !== a.payload.length) return null;
    const uri = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    return URI_CHARS.test(uri) ? uri : null;
  } catch {
    return null;
  }
}

/** The block height of a Bitcoin attestation whose message is a 32-byte merkle root, or null for anything else (the timeline's own rule, views/anchors.ts). */
export function bitcoinHeight(a: Pick<Reached, 'tag' | 'payload' | 'message'>): number | null {
  if (a.tag !== TAG_BITCOIN || a.message.length !== 32) return null;
  const r = new Reader(a.payload);
  try {
    const h = r.varuint();
    return r.i === a.payload.length && h <= 0xffffffff ? h : null;
  } catch {
    return null;
  }
}

/** Replaces the attestation at `at` (from `replay`) with the branches of `fragment`, the calendar's answer for that attestation's message (D7). */
export function graft(at: Pick<Reached, 'node' | 'index'>, fragment: OtsNode): void {
  const old = at.node.branches[at.index];
  if (!old || old.kind !== 'attestation') throw new Error('Only an attestation is grafted over');
  at.node.branches.splice(at.index, 1, ...fragment.branches);
}
