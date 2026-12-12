import { describe, expect, it } from 'vitest';
import { rerootRootCurrency } from './reroot-currency';
import { decodeRerootProof, rerootProofName, type RerootProof } from './reroot-publication-evidence';

// spec 04 §6, 06 §5 (c), §6: which re-root wraps are still to publish, and which a later root replaced for good.
const VAULT = 'a'.repeat(32), TIER = 'b'.repeat(32);
const fp = (c: string) => c.repeat(64);
const record = (rootFp: string, rootN: number) => ({ vaults: [{ vaultId: VAULT, pubkey: fp('9'), rootFp, rootN, tiers: { family: TIER } }] }) as never;
const configs = (roots: Record<string, { current: boolean; n: number }>) => new Map<string, unknown>([[VAULT, { vault: VAULT, tiers: {}, roots }]]);

describe('re-root root currency', () => {
  it('is current for the record\'s root, or the successor the config names', () => {
    expect(rerootRootCurrency(record(fp('1'), 1), new Map(), VAULT, fp('1'), 'device')).toBe('current');
    const named = configs({ [fp('1')]: { current: false, n: 1 }, [fp('2')]: { current: true, n: 2 } });
    expect(rerootRootCurrency(record(fp('1'), 1), named, VAULT, fp('2'), 'owner-identity')).toBe('current');
    expect(rerootRootCurrency(record(fp('1'), 1), named, VAULT, fp('2'), 'root-hello')).toBe('current');
  });

  it('is superseded once a later successor replaced a named root, or the record already lists a hello\'s root', () => {
    const second = configs({ [fp('1')]: { current: false, n: 1 }, [fp('2')]: { current: false, n: 2 }, [fp('3')]: { current: true, n: 3 } });
    expect(rerootRootCurrency(record(fp('1'), 1), second, VAULT, fp('2'), 'device')).toBe('superseded');
    expect(rerootRootCurrency(record(fp('2'), 2), second, VAULT, fp('2'), 'guardian-identity')).toBe('superseded');
    expect(rerootRootCurrency(record(fp('2'), 2), configs({ [fp('2')]: { current: true, n: 2 } }), VAULT, fp('2'), 'root-hello')).toBe('superseded');
  });

  it('is unknown while nothing names the root yet, for a tie, or for a vault the record does not list', () => {
    expect(rerootRootCurrency(record(fp('1'), 1), configs({ [fp('1')]: { current: true, n: 1 } }), VAULT, fp('4'), 'device')).toBe('unknown');
    const tie = configs({ [fp('2')]: { current: true, n: 2 }, [fp('3')]: { current: true, n: 2 } });
    expect(rerootRootCurrency(record(fp('1'), 1), tie, VAULT, fp('2'), 'device')).toBe('unknown');
    expect(rerootRootCurrency(record(fp('1'), 1), new Map(), 'c'.repeat(32), fp('1'), 'device')).toBe('unknown');
  });
});

describe('re-root local origin', () => {
  const key = new Uint8Array(32).fill(7);
  const proof = (role: RerootProof['tuple'][7], senderBinding: string | null): string => JSON.stringify({ v: 1, tuple: ['re-root', 1, 'c'.repeat(32), VAULT, fp('1'), fp('2'), fp('3'), role, fp('4')],
    wrapId: fp('5'), wireDigest: fp('6'), senderBinding, recipientBinding: role === 'device' ? fp('7') : null });
  it('names the sender binding, except for a root hello stored before this device was bound live', () => {
    const name = rerootProofName(key, fp('5'));
    expect(decodeRerootProof(proof('root-hello', null), key, name).senderBinding).toBeNull();
    expect(decodeRerootProof(proof('root-hello', fp('8')), key, name).senderBinding).toBe(fp('8'));
    expect(() => decodeRerootProof(proof('owner-identity', null), key, name)).toThrow();
    expect(() => decodeRerootProof(proof('device', null), key, name)).toThrow();
  });
});
