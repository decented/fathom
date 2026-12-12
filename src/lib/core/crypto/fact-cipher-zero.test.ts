import { describe, expect, it, vi } from 'vitest';
import { epochId, tierKey } from '../keys/vault';
import { insecureSeededRng } from '../ports';
import { decryptFactContent, decryptWithFactKey, deriveFactKey, encryptFactContent, type FactCipherContext, readFactHeader } from './fact-cipher';

// Every per-fact key `hkdf` hands the cipher, and every plaintext buffer that goes into or comes out of AES-GCM, so the test can look at them afterwards.
const seen = vi.hoisted(() => ({ keys: [] as Uint8Array[], plain: [] as Uint8Array[] }));
vi.mock('@noble/hashes/hkdf.js', async (orig) => {
  const m = await orig<typeof import('@noble/hashes/hkdf.js')>();
  return { ...m, hkdf: (...a: Parameters<typeof m.hkdf>) => { const k = m.hkdf(...a); seen.keys.push(k); return k; } };
});
vi.mock('@noble/ciphers/aes.js', async (orig) => {
  const m = await orig<typeof import('@noble/ciphers/aes.js')>();
  return { ...m, gcm: (...a: Parameters<typeof m.gcm>) => {
    const c = m.gcm(...a);
    return { encrypt: (p: Uint8Array) => { seen.plain.push(p); return c.encrypt(p); }, decrypt: (ct: Uint8Array) => { const p = c.decrypt(ct); seen.plain.push(p); return p; } };
  } };
});

const ROOT = '11'.repeat(32), TIER = '22'.repeat(16), EPOCH = epochId(1, ROOT);
const CTX: FactCipherContext = { kind: 4460, tierId: TIER, epochId: EPOCH, devicePubkey: '33'.repeat(32) };
const KEY = tierKey(ROOT, EPOCH, TIER);
const PLAIN = '{"v":1,"type":"entry","set":{"text":"Built a bridge"}}';
const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
const reset = (): void => { seen.keys.length = 0; seen.plain.length = 0; };

describe('fact cipher zeroes what it owns (spec 15 §3-§4, 04 §2)', () => {
  it('zeroes the per-fact key and the plaintext bytes once a fact is sealed', () => {
    reset();
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('zero-seal'));
    expect(seen.keys.length).toBe(1);
    expect(seen.plain.length).toBe(1);
    for (const b of [...seen.keys, ...seen.plain]) expect(isZero(b)).toBe(true);
    expect(decryptFactContent(content, KEY, CTX)).toBe(PLAIN);
  });

  it('zeroes the per-fact key it derives and the decrypted bytes once a fact is opened', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('zero-open'));
    reset();
    expect(decryptFactContent(content, KEY, CTX)).toBe(PLAIN);
    expect(seen.keys.length).toBe(1);
    expect(seen.plain.length).toBe(1);
    for (const b of [...seen.keys, ...seen.plain]) expect(isZero(b)).toBe(true);
  });

  it('never touches a per-fact key or a tier key the caller passed in', () => {
    const content = encryptFactContent(PLAIN, KEY, CTX, insecureSeededRng('zero-caller'));
    const factKey = deriveFactKey(KEY, readFactHeader(content).salt);
    reset();
    expect(decryptWithFactKey(content, factKey, CTX)).toBe(PLAIN);
    expect(isZero(factKey)).toBe(false);
    expect(isZero(KEY)).toBe(false);
    for (const b of seen.plain) expect(isZero(b)).toBe(true);
    expect(decryptWithFactKey(content, factKey, CTX)).toBe(PLAIN);
  });
});
