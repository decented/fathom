import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, equalBytes, fromBase64, fromUtf8, HEX32, HEX64, toBase64, toHex, utf8 } from '../bytes';
import { parseEpochId } from '../keys/vault';
import type { Rng } from '../ports';

// The seal of a private shared calendar's events (spec 09 B.3): a parameterised sibling of crypto/fact-cipher.ts, which is not shared or edited. The layout is the fact seal's:
//   version 0x01 | epoch id length | epoch id `e<n>-<first 8 hex of SHA-256(read key)>` | salt (16) | nonce (12) | commitment (32) | AES-256-GCM ciphertext and tag
// The per-entry key is HKDF-SHA-256(read key of epoch n, salt, "fathom-pcal-v1"); the commitment is SHA-256("fathom-pcal-commit-v1" || per-entry key); the AAD is
// `fathom:pcal:v1|<kind>|<calendar pubkey hex>|<d>|<n>`, so a sealed body cannot be moved to another kind, calendar, address or epoch. The reader also refuses a body whose
// header epoch differs from the event's `n` tag (`openPcal` takes the tag's `n` in its context).

export interface PcalCipherContext {
  /** 30871 (entry) or 30872 (meta). */
  kind: number;
  /** The calendar key's public key, 64 hex. */
  pub: string;
  /** The event's `d` tag, 32 hex. */
  d: string;
  /** The epoch from the event's `n` tag. */
  n: number;
}

export interface PcalHeader {
  epochId: string;
  n: number;
  /** First 8 hex of SHA-256(read key). */
  fp8: string;
  salt: Uint8Array;
  nonce: Uint8Array;
  commit: Uint8Array;
  ciphertext: Uint8Array;
}

export class PcalFormatError extends Error {
  constructor(message: string) {
    super(`pcal format: ${message}`);
    this.name = 'PcalFormatError';
  }
}

export class PcalDecryptError extends Error {
  constructor(message: string) {
    super(`pcal decrypt: ${message}`);
    this.name = 'PcalDecryptError';
  }
}

const VERSION = 1;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const COMMIT_LEN = 32;
const TAG_LEN = 16;
const PCAL_INFO = utf8('fathom-pcal-v1');
const COMMIT_INFO = utf8('fathom-pcal-commit-v1');
/** The highest epoch: the epoch id allows nine digits (keys/vault.ts `parseEpochId`). */
export const PCAL_N_MAX = 999_999_999;

/** True for an epoch number the wire format can carry: an integer from 1 to 999 999 999. */
export const isPcalEpoch = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= PCAL_N_MAX;

/** First 8 hex of SHA-256(read key). */
export function pcalKeyPrint(readKey: Uint8Array): string {
  if (readKey.length !== 32) throw new Error('pcal cipher: read key must be 32 bytes');
  return toHex(sha256(readKey)).slice(0, 8);
}

/** The epoch id a body sealed under `readKey` for epoch `n` carries: `e<n>-<first 8 hex of SHA-256(read key)>`. */
export function pcalEpochId(n: number, readKey: Uint8Array): string {
  if (!isPcalEpoch(n)) throw new Error('pcal cipher: epoch must be 1-999999999');
  return `e${n}-${pcalKeyPrint(readKey)}`;
}

function checkContext(ctx: PcalCipherContext): void {
  if (!Number.isInteger(ctx.kind) || ctx.kind < 0 || ctx.kind > 65535) throw new Error('pcal cipher: kind must be an integer 0-65535');
  if (typeof ctx.pub !== 'string' || !HEX64.test(ctx.pub)) throw new Error('pcal cipher: pub must be 64 hex chars');
  if (typeof ctx.d !== 'string' || !HEX32.test(ctx.d)) throw new Error('pcal cipher: d must be 32 hex chars');
  if (!isPcalEpoch(ctx.n)) throw new Error('pcal cipher: epoch must be 1-999999999');
}

const aadFor = (ctx: PcalCipherContext): Uint8Array => utf8(`fathom:pcal:v1|${ctx.kind}|${ctx.pub}|${ctx.d}|${ctx.n}`);

/** Per-entry key: HKDF-SHA-256(read key, salt, "fathom-pcal-v1"), 32 bytes. */
export function derivePcalKey(readKey: Uint8Array, salt: Uint8Array): Uint8Array {
  if (readKey.length !== 32) throw new Error('pcal cipher: read key must be 32 bytes');
  if (salt.length !== SALT_LEN) throw new Error('pcal cipher: salt must be 16 bytes');
  return hkdf(sha256, readKey, salt, PCAL_INFO, 32);
}

function commitmentFor(entryKey: Uint8Array): Uint8Array {
  const input = concat(COMMIT_INFO, entryKey);
  try { return sha256(input); } finally { input.fill(0); }
}

/** Seal `plaintext` for one event: base64 of the sealed bytes, the event's `content`. A fresh salt and nonce come from `rng`. */
export function sealPcal(plaintext: string, readKey: Uint8Array, ctx: PcalCipherContext, rng: Rng): string {
  checkContext(ctx);
  const epoch = utf8(pcalEpochId(ctx.n, readKey));
  const salt = rng.bytes(SALT_LEN);
  const nonce = rng.bytes(NONCE_LEN);
  const entryKey = derivePcalKey(readKey, salt);
  const plain = utf8(plaintext);
  try {
    const ciphertext = gcm(entryKey, nonce, aadFor(ctx)).encrypt(plain);
    return toBase64(concat(Uint8Array.of(VERSION, epoch.length), epoch, salt, nonce, commitmentFor(entryKey), ciphertext));
  } finally {
    entryKey.fill(0);
    plain.fill(0);
  }
}

/** The clear header of a sealed body. Throws `PcalFormatError` for anything malformed. */
export function readPcalHeader(content: string): PcalHeader {
  let raw: Uint8Array;
  try {
    raw = fromBase64(content);
  } catch {
    throw new PcalFormatError('not base64');
  }
  if (raw.length < 2) throw new PcalFormatError('too short');
  if (raw[0] !== VERSION) throw new PcalFormatError('unknown version');
  const len = raw[1]!;
  if (len < 1 || len > 64) throw new PcalFormatError('bad epoch length');
  const start = 2 + len;
  if (raw.length < start + SALT_LEN + NONCE_LEN + COMMIT_LEN + TAG_LEN) throw new PcalFormatError('too short');
  let epochId: string;
  try {
    epochId = fromUtf8(raw.subarray(2, start));
  } catch {
    throw new PcalFormatError('bad epoch id');
  }
  const parsed = parseEpochId(epochId);
  if (!parsed) throw new PcalFormatError('bad epoch id');
  const saltEnd = start + SALT_LEN;
  const nonceEnd = saltEnd + NONCE_LEN;
  const commitEnd = nonceEnd + COMMIT_LEN;
  return {
    epochId,
    n: parsed.n,
    fp8: parsed.fp8,
    salt: raw.slice(start, saltEnd),
    nonce: raw.slice(saltEnd, nonceEnd),
    commit: raw.slice(nonceEnd, commitEnd),
    ciphertext: raw.slice(commitEnd),
  };
}

/**
 * Open one event's `content` with the read key of the epoch its `n` tag names. Refuses (`PcalFormatError`) a header epoch that differs from `ctx.n` or a body that
 * is not this format, and (`PcalDecryptError`) a key that is not the one it was sealed under, a failed commitment, or any change to the body or to the AAD's parts.
 */
export function openPcal(content: string, readKey: Uint8Array, ctx: PcalCipherContext): string {
  checkContext(ctx);
  if (readKey.length !== 32) throw new Error('pcal cipher: read key must be 32 bytes');
  const h = readPcalHeader(content);
  if (h.n !== ctx.n) throw new PcalFormatError('epoch mismatch');
  if (h.fp8 !== pcalKeyPrint(readKey)) throw new PcalDecryptError('not sealed under this read key');
  const entryKey = derivePcalKey(readKey, h.salt);
  let plain: Uint8Array;
  try {
    if (!equalBytes(h.commit, commitmentFor(entryKey))) throw new PcalDecryptError('key commitment mismatch');
    try {
      plain = gcm(entryKey, h.nonce, aadFor(ctx)).decrypt(h.ciphertext);
    } catch {
      throw new PcalDecryptError('authentication failed');
    }
  } finally {
    entryKey.fill(0);
  }
  try {
    return fromUtf8(plain);
  } catch {
    throw new PcalDecryptError('plaintext is not valid UTF-8');
  } finally {
    plain.fill(0);
  }
}
