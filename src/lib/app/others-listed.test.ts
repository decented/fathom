import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../core';
import { othersListed } from './backup';

// Whether a restore may say that another phone of the family may still hold what a relay lost (spec 02 §2), over a ledger written out by hand.

const id = (c: string): string => c.repeat(64), MUM = id('a'), DAD = id('d'), NEW = id('1'), OLD = id('2'), HIS = id('3');

/** The record lists the old phone and one of the other parent's; this phone and the old one are left out of the question. */
function others(o: { cut?: string; kept?: string[]; unbound?: true } = {}): boolean {
  const cut = o.cut ?? null, record = { devices: { [MUM]: [OLD, NEW], [DAD]: [HIS] } };
  const devices = new Map(o.unbound ? [] : [[HIS, { device: HIS, person: DAD, cut, by: cut === null ? null : 'device', cuts: cut === null ? [] : [{ cut, by: 'device' }] }]]);
  return othersListed({ records: [record], ledger: { record, devices, identityCuts: (device: string) => (device === HIS ? o.kept ?? [] : []) } } as unknown as Snapshot, [OLD, NEW]);
}

describe('another phone of the family that may still hold what a relay lost', () => {
  it('is one the record lists, also where nothing binds it here yet', () => {
    expect(others()).toBe(true);
    expect(others({ unbound: true })).toBe(true);
  });
  it('isn\'t one that is removed here: by a cut, or by the identity\'s removal alone, bound here or not', () => {
    expect(others({ cut: '1:x' })).toBe(false);
    expect(others({ kept: ['1:x'] })).toBe(false);
    expect(others({ unbound: true, kept: ['1:x'] })).toBe(false);
  });
});
