import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, HEX64, toHex } from '../bytes';

// The pure half of the online block check on /verify (spec 10 §5; docs/m7-timestamps.md "The online check"). A person presses "Check online with {host}"; for each distinct block
// height their evidence file's proofs name, the screen asks that one explorer for the block's hash and its 80-byte header (the fetching is platform/browser/block-fetch.ts). This
// file decides what a pair of answers means. It touches no network, reads no clock and never throws: hostile input comes back as a typed refusal.
//
// What it checks, and what it cannot: the header must hash to the block hash the same explorer gave (double SHA-256, bytes reversed, the way explorers print it), and its merkle root
// (bytes 36 to 68, in header order) must be the message the proof's Bitcoin attestation commits to. Both answers come from one explorer, so this tests the proof against that explorer's
// copy of the chain. It checks no proof of work and compares no chain: it is not Bitcoin checked independently, and the screen says so.

/** Most distinct heights asked of an explorer in one press (decided with the check, 7 December 2026); the rest keep their offline line. */
export const MAX_CHECK_HEIGHTS = 64;
/** The largest block height a proof can name (the reader's own bound, ots.ts MAX_BLOCK_HEIGHT). */
export const MAX_HEIGHT = 0xffffffff;
export const HEADER_BYTES = 80;
const HEADER_HEX = /^[0-9a-f]{160}$/;
const MERKLE_ROOT_AT = 36;
const TIME_AT = 68;

/** Whether this is a block height a request may name: an integer from 0 to 2^32 - 1. Anything else from an evidence file never reaches a URL. */
export function isHeight(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= MAX_HEIGHT;
}

/**
 * The heights one press asks about: each distinct valid height once, lowest first, at most MAX_CHECK_HEIGHTS of them. `rest` holds the valid heights left unasked, so the screen can say
 * they were not checked. Invalid values are dropped without a trace: they could not have come from a reader that bounds heights, and none may reach a URL.
 */
export function heightsToCheck(heights: Iterable<unknown>): { check: number[]; rest: number[] } {
  const distinct = [...new Set([...heights].filter(isHeight))].sort((a, b) => a - b);
  return { check: distinct.slice(0, MAX_CHECK_HEIGHTS), rest: distinct.slice(MAX_CHECK_HEIGHTS) };
}

/** What a proof says about one block: the height, and the distinct merkle roots (64 hex, header order, sorted) its attestations at that height commit to. */
export interface BlockClaim {
  height: number;
  roots: string[];
}

/** Every claim an anchor makes, lowest height first: the one it shows (`height`, `roots`), then its `higher` ones. */
export const claimsOf = (a: BlockClaim & { higher?: BlockClaim[] }): BlockClaim[] => [{ height: a.height, roots: a.roots }, ...(a.higher ?? [])];

/** An explorer's block-hash answer as the hash itself: 64 lowercase hex characters, with at most the line ending a text answer may carry. Null when it is anything else. */
export function readHash(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const hash = text.trim();
  return HEX64.test(hash) ? hash : null;
}

export type BlockFault =
  /** The block-hash answer was not 64 lowercase hex. */
  | 'bad-hash'
  /** The header answer was not 160 lowercase hex (80 bytes). */
  | 'bad-header'
  /** The header does not hash to the hash the same explorer gave. */
  | 'hash-mismatch';

/** What a header says: the block's merkle root in header order (what an attestation commits to) and its time, in seconds since 1970. */
export interface BlockFacts {
  /** 64 lowercase hex: bytes 36 to 68 of the header, as stored. Explorers print this reversed. */
  root: string;
  time: number;
}

export type BlockReading = { ok: true; block: BlockFacts } | { ok: false; error: BlockFault };

/** What asking an explorer about one height came to: a block it described consistently, or nothing usable (any failure to ask, any answer `readBlock` refused). */
export type BlockAnswer = { kind: 'block'; block: BlockFacts } | { kind: 'failed' };

/** The double SHA-256 of a header, reversed into the form explorers print as the block hash. */
function blockHash(header: Uint8Array): string {
  return toHex(sha256(sha256(header)).reverse());
}

/** Read an explorer's pair of answers: the block hash and the header. Nothing is trusted: both must be well formed and agree with each other. */
export function readBlock(hashText: unknown, headerText: unknown): BlockReading {
  const hash = readHash(hashText);
  if (hash === null) return { ok: false, error: 'bad-hash' };
  const hex = typeof headerText === 'string' ? headerText.trim() : '';
  if (!HEADER_HEX.test(hex)) return { ok: false, error: 'bad-header' };
  const header = fromHex(hex, HEADER_BYTES);
  if (blockHash(header) !== hash) return { ok: false, error: 'hash-mismatch' };
  const time = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(TIME_AT, true);
  return { ok: true, block: { root: toHex(header.subarray(MERKLE_ROOT_AT, MERKLE_ROOT_AT + 32)), time } };
}

/**
 * Whether the proofs' claims for one block are all the block's. `roots` are the distinct 64-hex messages the attestations at this height commit to (header order); there is at least one,
 * and every one must be the header's merkle root, so a file cannot hide a false claim behind a true one at the same height, and the order of the file decides nothing. (Claims at other
 * heights are other questions: the screen asks the explorer about every distinct height, `heightsToCheck`, so a false claim at a higher height is not hidden either.)
 */
export function rootsMatch(block: BlockFacts, roots: readonly string[]): boolean {
  return roots.length > 0 && roots.every((r) => HEX64.test(r) && r === block.root);
}
