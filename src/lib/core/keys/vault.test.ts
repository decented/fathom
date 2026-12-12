import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { fromHex, toHex, utf8 } from '../bytes';
import { insecureSeededRng } from '../ports';
import { epochId, newId, newRoot, parseEpochId, rootFingerprint, tierKey } from './vault';

const ROOT = 'a'.repeat(64);
const TIER = '0123456789abcdef0123456789abcdef';

describe('ids and roots', () => {
  it('makes 32-hex ids and 64-hex roots from the rng', () => {
    const rng = insecureSeededRng('ids');
    expect(newId(rng)).toMatch(/^[0-9a-f]{32}$/);
    expect(newRoot(rng)).toMatch(/^[0-9a-f]{64}$/);
  });
  it('is deterministic per seed and does not repeat within one rng', () => {
    const a = insecureSeededRng('ids');
    const b = insecureSeededRng('ids');
    expect(newId(a)).toBe(newId(b));
    expect(newRoot(a)).toBe(newRoot(b));
    const c = insecureSeededRng('ids');
    expect(newId(c)).not.toBe(newId(c));
  });
  it('fingerprints a root with SHA-256', () => {
    expect(rootFingerprint(ROOT)).toBe(toHex(sha256(fromHex(ROOT))));
  });
});

describe('epoch ids', () => {
  it('formats and parses e<n>-<fp8>', () => {
    const id = epochId(3, ROOT);
    expect(id).toBe(`e3-${rootFingerprint(ROOT).slice(0, 8)}`);
    expect(parseEpochId(id)).toEqual({ n: 3, fp8: rootFingerprint(ROOT).slice(0, 8) });
  });
  it('rejects bad epoch numbers and malformed ids', () => {
    expect(() => epochId(0, ROOT)).toThrow();
    expect(() => epochId(1.5, ROOT)).toThrow();
    expect(parseEpochId('e01-12345678')).toBeNull();
    expect(parseEpochId('e1-1234567')).toBeNull();
    expect(parseEpochId('e1-1234567G')).toBeNull();
  });
  it('pins the epoch number bounds', () => {
    expect(() => epochId(1_000_000_000, ROOT)).toThrow();
    expect(() => epochId(-1, ROOT)).toThrow();
    expect(() => epochId(Number.NaN, ROOT)).toThrow();
    expect(parseEpochId('e1000000000-12345678')).toBeNull();
    expect(parseEpochId('e999999999-12345678')).toEqual({ n: 999_999_999, fp8: '12345678' });
  });
});

describe('tierKey', () => {
  it('equals the documented Dominion HKDF derivation', () => {
    const e = epochId(1, ROOT);
    const expected = hkdf(sha256, fromHex(ROOT), utf8('dominion-ck-v1'), utf8(`epoch:${e}:tier:${TIER}`), 32);
    expect(toHex(tierKey(ROOT, e, TIER))).toBe(toHex(expected));
  });
  it('frozen tier key vector', () => {
    expect(toHex(tierKey(ROOT, epochId(1, ROOT), TIER))).toMatchSnapshot();
  });
  it('rejects an epoch id minted from a different root', () => {
    const rootB = 'b'.repeat(64);
    expect(() => tierKey(ROOT, epochId(1, rootB), TIER)).toThrow(/fingerprint mismatch/);
  });
  it('rejects uppercase tier id and colon in epoch', () => {
    const e = epochId(1, ROOT);
    expect(() => tierKey(ROOT, e, TIER.toUpperCase())).toThrow(/tier id/);
    expect(() => tierKey(ROOT, 'e1:x', TIER)).toThrow(/epoch id/);
    expect(() => tierKey(ROOT.toUpperCase(), e, TIER)).toThrow(/root/);
  });
});
