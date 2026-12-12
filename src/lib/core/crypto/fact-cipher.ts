import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, equalBytes, fromBase64, fromUtf8, HEX32, HEX64, toBase64, utf8 } from '../bytes';
import { parseEpochId } from '../keys/vault';
import type { Rng } from '../ports';

export interface FactCipherContext {
  kind: number;
  tierId: string;
  epochId: string;
  devicePubkey: string;
}

export class FactFormatError extends Error {
  constructor(message: string) {
    super(`fact format: ${message}`);
    this.name = 'FactFormatError';
  }
}

export class FactDecryptError extends Error {
  constructor(message: string) {
    super(`fact decrypt: ${message}`);
    this.name = 'FactDecryptError';
  }
}

const VERSION = 1;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const COMMIT_LEN = 32;
const TAG_LEN = 16;
const FACT_INFO = utf8('fathom-fact-v1');
const COMMIT_INFO = utf8('fathom-fact-commit-v1');

type FactHeader = {
  epochId: string;
  salt: Uint8Array;
  nonce: Uint8Array;
  commit: Uint8Array;
  ciphertext: Uint8Array;
};

function checkContext(ctx: FactCipherContext): void {
  if (!Number.isInteger(ctx.kind) || ctx.kind < 0 || ctx.kind > 65535) throw new Error('fact cipher: kind must be an integer 0-65535');
  if (!HEX32.test(ctx.tierId)) throw new Error('fact cipher: tier id must be 32 hex chars');
  if (!parseEpochId(ctx.epochId)) throw new Error('fact cipher: invalid epoch id in context');
  if (!HEX64.test(ctx.devicePubkey)) throw new Error('fact cipher: device pubkey must be 64 hex chars');
}

function aadFor(ctx: FactCipherContext): Uint8Array {
  return utf8(`fathom:v1|${ctx.kind}|${ctx.tierId}|${ctx.epochId}|${ctx.devicePubkey}`);
}

export function deriveFactKey(tierKey: Uint8Array, salt: Uint8Array): Uint8Array {
  if (tierKey.length !== 32) throw new Error('fact cipher: tier key must be 32 bytes');
  if (salt.length !== SALT_LEN) throw new Error('fact cipher: salt must be 16 bytes');
  return hkdf(sha256, tierKey, salt, FACT_INFO, 32);
}

function commitmentFor(factKey: Uint8Array): Uint8Array {
  const input = concat(COMMIT_INFO, factKey);
  try { return sha256(input); } finally { input.fill(0); }
}

export function encryptFactContent(plaintext: string, tierKey: Uint8Array, ctx: FactCipherContext, rng: Rng): string {
  checkContext(ctx);
  const salt = rng.bytes(SALT_LEN);
  const nonce = rng.bytes(NONCE_LEN);
  // spec 15 §3-§4, 04 §2: the per-fact key and the plaintext bytes are this function's own copies; neither outlives the seal.
  const factKey = deriveFactKey(tierKey, salt);
  const plain = utf8(plaintext);
  try {
    const ciphertext = gcm(factKey, nonce, aadFor(ctx)).encrypt(plain);
    const epoch = utf8(ctx.epochId);
    return toBase64(concat(Uint8Array.of(VERSION, epoch.length), epoch, salt, nonce, commitmentFor(factKey), ciphertext));
  } finally {
    factKey.fill(0);
    plain.fill(0);
  }
}

/** `content` is the base64 text, or its bytes when the caller has already decoded it (a large row is decoded once, not once per check). */
export function readFactHeader(content: string | Uint8Array): FactHeader {
  let raw: Uint8Array;
  try {
    raw = typeof content === 'string' ? fromBase64(content) : content;
  } catch {
    throw new FactFormatError('not base64');
  }
  if (raw.length < 2) throw new FactFormatError('too short');
  if (raw[0] !== VERSION) throw new FactFormatError('unknown version');
  const len = raw[1]!;
  if (len < 1 || len > 64) throw new FactFormatError('bad epoch length');
  const start = 2 + len;
  if (raw.length < start + SALT_LEN + NONCE_LEN + COMMIT_LEN + TAG_LEN) throw new FactFormatError('too short');
  let epochId: string;
  try {
    epochId = fromUtf8(raw.subarray(2, start));
  } catch {
    throw new FactFormatError('bad epoch id');
  }
  if (!parseEpochId(epochId)) throw new FactFormatError('bad epoch id');
  const saltEnd = start + SALT_LEN;
  const nonceEnd = saltEnd + NONCE_LEN;
  const commitEnd = nonceEnd + COMMIT_LEN;
  return {
    epochId,
    salt: raw.slice(start, saltEnd),
    nonce: raw.slice(saltEnd, nonceEnd),
    commit: raw.slice(nonceEnd, commitEnd),
    ciphertext: raw.slice(commitEnd),
  };
}

function decryptParsed(h: FactHeader, factKey: Uint8Array, ctx: FactCipherContext): string {
  checkContext(ctx);
  if (factKey.length !== 32) throw new Error('fact cipher: fact key must be 32 bytes');
  if (h.epochId !== ctx.epochId) throw new FactFormatError('epoch mismatch');
  if (!equalBytes(h.commit, commitmentFor(factKey))) throw new FactDecryptError('key commitment mismatch');
  let plain: Uint8Array;
  try {
    plain = gcm(factKey, h.nonce, aadFor(ctx)).decrypt(h.ciphertext);
  } catch {
    throw new FactDecryptError('authentication failed');
  }
  try {
    return fromUtf8(plain);
  } catch {
    throw new FactDecryptError('plaintext is not valid UTF-8');
  } finally {
    plain.fill(0); // the string is a copy; the decrypted bytes do not outlive it (spec 15 §3-§4)
  }
}

export function decryptWithFactKey(content: string, factKey: Uint8Array, ctx: FactCipherContext): string {
  return decryptParsed(readFactHeader(content), factKey, ctx);
}

export function decryptFactContent(content: string, tierKey: Uint8Array, ctx: FactCipherContext): string {
  const h = readFactHeader(content);
  const factKey = deriveFactKey(tierKey, h.salt);
  try { return decryptParsed(h, factKey, ctx); } finally { factKey.fill(0); } // this function's own copy (spec 15 §3-§4)
}
