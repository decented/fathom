import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../core';
import { unreadGuardians } from './unread-guardians';

// Whom a restored phone can't read yet (spec 02 §2, 05 §5), over a ledger written out by hand. The way to it over a relay is in recovery-situations.test.ts.

const id = (c: string): string => c.repeat(64), MUM = id('a'), DAD = id('d'), GRAN = id('e'), NEW = id('1'), OLD = id('2'), HIS = id('3'), LAPTOP = id('4'), HERS = id('5');
type Bound = Record<string, { person: string; by?: 'identity' | 'device'; also?: 'device' }>;
function family(bound: Bound, o: { listed?: Record<string, string[]>; mode?: number } = {}): Snapshot {
  const devices = new Map(Object.entries(bound).map(([device, { person, by, also }]) => [device, { device, person, by: by ?? null, cut: by ? '0' : null, cuts: [by, also].flatMap((x) => (x ? [{ cut: '0', by: x }] : [])) }]));
  const guardians = [{ pubkey: MUM, name: 'Mum' }, { pubkey: DAD, name: 'Dad' }, { pubkey: GRAN, name: 'Gran' }];
  return { ledger: { devices, record: { storage: { mode: o.mode ?? 2 }, guardians, devices: o.listed ?? { [MUM]: [OLD, NEW], [DAD]: [HIS, LAPTOP], [GRAN]: [HERS] } } } } as unknown as Snapshot;
}
const restored: Bound = { [NEW]: { person: MUM }, [OLD]: { person: MUM, by: 'identity' } };

describe('the guardians a restored phone can\'t read yet', () => {
  it('those whose devices it can\'t read the binding of, and whether their phone waits for a press', () => {
    expect(unreadGuardians(family(restored), MUM, NEW)).toEqual([{ name: 'Dad', several: true }, { name: 'Gran', several: false }]);
    expect(unreadGuardians(family({ ...restored, [LAPTOP]: { person: DAD } }), MUM, NEW)).toEqual([{ name: 'Gran', several: false }]);
  });
  it('nobody on a phone that was never restored, one the family doesn\'t list yet, or without sync', () => {
    expect(unreadGuardians(family({ [NEW]: { person: MUM } }), MUM, NEW)).toEqual([]);
    expect(unreadGuardians(family({ ...restored, [OLD]: { person: MUM, by: 'identity', also: 'device' } }), MUM, NEW)).toEqual([]);
    expect(unreadGuardians(family(restored, { listed: { [MUM]: [OLD], [DAD]: [HIS] } }), MUM, NEW)).toEqual([]);
    expect(unreadGuardians(family(restored, { mode: 1 }), MUM, NEW)).toEqual([]);
  });
  it('a guardian who has no device in the family yet isn\'t waited for', () => {
    expect(unreadGuardians(family(restored, { listed: { [MUM]: [OLD, NEW], [DAD]: [HIS], [GRAN]: [] } }), MUM, NEW)).toEqual([{ name: 'Dad', several: false }]);
  });
});
