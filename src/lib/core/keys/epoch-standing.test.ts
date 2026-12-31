import { describe, expect, it } from 'vitest';
import type { Ledger } from '../model/ledger';
import { type EpochBringers, NO_BRINGERS } from './epoch-bringers';
import { noteBringer } from './epoch-bringers-note';
import { keyWait, tierStanding } from './epoch-standing';

// Which soft keys give way, and which go first when there is no room (spec 04 §5), where no device that brought one counts. `core/sync/epoch-firm.test.ts` has the same on a whole phone.

const OWNER = 'a1'.repeat(32), TABLET = 'b1'.repeat(32), LAPTOP = 'b2'.repeat(32), TIER = 'ab'.repeat(16), KEY = 'ee'.repeat(32), tier = { owner: OWNER, tierName: 'family' as const, tierId: TIER };
const e = (n: number): string => `e${n}-0badc0de`;
/** What the rules read of a ledger: accepted facts by epoch, devices bound to two people, devices an identity removed. */
const ledger = (o: { facts?: string[]; contested?: string[]; removed?: string[] } = {}): Ledger => ({
  record: { managing: OWNER, guardians: [{ pubkey: OWNER, name: 'Mum' }], children: [], vaults: [], devices: { [OWNER]: [TABLET, LAPTOP] } },
  facts: new Map((o.facts ?? []).map((epochId, n) => [String(n), { id: String(n), author: TABLET, tierId: TIER, epochId }])), ownApart: new Set(), status: new Map(),
  devices: new Map(), conflicts: new Set(o.contested), identityCuts: (device: string) => (o.removed?.includes(device) ? ['0'] : []),
} as unknown as Ledger);
const brought = (...by: [device: string, ...epochs: number[]][]): EpochBringers => ({ from: by.reduce((from, [device, ...epochs]) => epochs.reduce((all, n) => noteBringer(all, e(n), KEY, device, { setUp: false }), from), NO_BRINGERS.from), held: [] });
const keys = (...epochs: number[]): ReadonlyMap<string, string> => new Map(epochs.map((n) => [e(n), KEY]));

describe('a soft key', () => {
  it('stands while a device that brought it is bound to two people, unless that device is removed', () => {
    const known = brought([TABLET, 2]);
    expect(tierStanding(ledger(), tier, known).givesWay(e(2), KEY)).toBe(true);
    expect(tierStanding(ledger({ contested: [TABLET] }), tier, known).givesWay(e(2), KEY)).toBe(false);
    expect(tierStanding(ledger({ contested: [TABLET], removed: [TABLET] }), tier, known).givesWay(e(2), KEY)).toBe(true);
  });
  it('goes first for want of room where nothing accepted lies under it, whatever its number', () => {
    expect(tierStanding(ledger({ facts: [e(9)] }), tier, brought([TABLET, 7, 8, 9])).firstToGo(keys(7, 8, 9))).toEqual([8, 7, 9].map(e));
  });
  it('then the ones of the device that brought the most, so that another\'s few stay', () => {
    expect(tierStanding(ledger(), tier, brought([TABLET, 3, 4], [LAPTOP, 9])).firstToGo(keys(3, 4, 9))).toEqual([4, 3, 9].map(e));
  });
});

describe('whose keys a save waits for (spec 04 §6)', () => {
  const DAD = 'a2'.repeat(32), SAM = 'a3'.repeat(32), PHONE = 'b3'.repeat(32), PAD = 'b4'.repeat(32);
  const family = (o: { alone?: boolean; unlisted?: boolean } = {}): Ledger => ({
    record: { managing: OWNER, guardians: [{ pubkey: OWNER, name: 'Mum' }, ...(o.alone ? [] : [{ pubkey: DAD, name: 'Dad' }])], children: o.alone ? [] : [{ pubkey: SAM, name: 'Sam', links: [OWNER, DAD].map((guardian) => ({ guardian })) }],
      vaults: [OWNER, ...(o.alone ? [] : [DAD])].map((pubkey) => ({ pubkey, tiers: { private: 'c1', family: 'c2' } })).concat(o.alone ? [] : [{ pubkey: SAM, tiers: { own: 'c3', family: 'c4' } as never }]), devices: { [OWNER]: [TABLET], [DAD]: o.unlisted ? [] : [PHONE], [SAM]: [PAD] } },
    facts: new Map([['f', {}]]), status: new Map([['f', { kind: 'accepted' }]]), conflicts: new Set(), identityCuts: () => [],
    devices: new Map([[TABLET, OWNER], [PHONE, DAD], [PAD, SAM]].map(([device, person]) => [device!, { device, person, cut: null, cuts: [], bindingFactId: 'f' }])),
  } as unknown as Ledger);
  const at = (l: Ledger, owner: string, tierName: 'private' | 'family' | 'own', viewer: string | null) => keyWait(l, { owner, tierName }, viewer);
  it('is another device of their own in a person\'s own calendar, in a family and alone', () => {
    for (const tierName of ['private', 'family'] as const) expect(at(family(), DAD, tierName, DAD)).toEqual({ name: 'Dad', own: true, newPhone: null });
    expect(at(family(), OWNER, 'private', OWNER)).toEqual({ name: 'Mum', own: true, newPhone: null });
    expect(at(family({ alone: true }), OWNER, 'private', OWNER)).toEqual({ name: 'Mum', own: true, newPhone: null });
  });
  it('is that person in anybody else\'s, and a parent in a child\'s, for that parent and for the child too', () => {
    expect(at(family(), DAD, 'family', OWNER)).toEqual({ name: 'Dad', newPhone: null });
    for (const viewer of [OWNER, DAD, SAM, null]) expect(at(family(), SAM, 'own', viewer)).toEqual({ name: 'Mum', newPhone: null });
    expect(at(family(), DAD, 'family', null)).toEqual({ name: 'Dad', newPhone: null });
  });
  it('is the yes to their new phone as before, while no device of theirs is listed', () => {
    expect(at(family({ unlisted: true }), DAD, 'family', DAD)).toEqual({ name: 'Dad', own: true, newPhone: { by: 'Mum' } });
  });
});
