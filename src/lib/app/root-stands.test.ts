import { describe, expect, it } from 'vitest';
import { deviceItemId, itemKey, type Snapshot } from '../core';
import { rootStands } from './device-removal';
import { lostRoots } from './settle-removal';

// Whether a root a removal made still stands beside one that another device named (spec 04 §6), over a ledger written out by hand.

const id = (c: string): string => c.repeat(64), MUM = id('a'), HIS = id('3'), VAULT = 'ab'.repeat(16), [OLD, MADE, LATER] = [id('1'), id('2'), id('4')];

/** The vault's config names `LATER`, by the phone `HIS`, as the one that is current now. */
function family(n: number, o: { cut?: string; contested?: true; unbound?: true; kept?: string[] } = {}): Snapshot {
  const roots = { [OLD]: { current: false, n: 1 }, [MADE]: { current: false, n: 2 }, [LATER]: { current: true, n } };
  const vaults = [{ pubkey: MUM, vaultId: VAULT, rootFp: OLD, rootN: 1, tiers: {} }], record = { vaults, devices: { [MUM]: [HIS] } };
  const cut = o.cut ?? null, devices = new Map(o.unbound ? [] : [[HIS, { device: HIS, person: MUM, cut, cuts: cut === null ? [] : [{ cut }] }]]);
  return { records: [record], model: { items: new Map([[itemKey(MUM, VAULT, 'vault.config'), { result: { state: { tombstoned: false, fields: { vault: VAULT, tiers: {}, roots } } } }]]) },
    ledger: { record, devices, facts: new Map([['named', { id: 'named', author: HIS, vaultOwner: MUM, l: '9', content: { type: 'vault.config', item: VAULT, set: { roots } } }]]),
      conflicts: new Set(o.contested ? [HIS] : []), identityCuts: (device: string) => (device === HIS ? o.kept ?? [] : []) } } as unknown as Snapshot;
}
const stands = (n: number, o?: Parameters<typeof family>[1]): boolean => rootStands(family(n, o), { vaultId: VAULT, owner: MUM, fp: MADE, n: 2 });

describe('a root that a removal made, once another device has named one (04 §6)', () => {
  it('is well followed by a later one of a device that hasn\'t been removed here, and by nothing else', () => {
    expect(stands(3)).toBe(true);
    expect(stands(2)).toBe(false);
  });
  it('isn\'t by one of a device that has: by a cut, or by the identity\'s removal alone, also where nothing binds it here', () => {
    expect(stands(3, { cut: '1:x' })).toBe(false);
    expect(stands(3, { kept: ['1:x'] })).toBe(false);
    expect(stands(3, { unbound: true, kept: ['1:x'] })).toBe(false);
  });
  it('isn\'t by one of a device that two people are said to have', () => {
    expect(stands(3, { contested: true })).toBe(false);
  });
});

describe('a removal that has ended (04 §6)', () => {
  const [ME, GONE, E] = [id('5'), id('6'), 'cc'.repeat(16)];
  /** The record has come to name the removed device's root `LATER` (n 5), which her other phone `HIS` had copied; `next`: this phone's next root (n 6) is there. Her other phone writes under the new keys already. */
  function ended(o: { by?: string[]; next?: true } = {}): Snapshot {
    const roots = (now: string, n: number, by?: string[]) => ({ [OLD]: { current: false, n: 1 }, [now]: { current: true, n, ...(by ? { by } : {}) } }), NEXT = id('7');
    const written: [string, string, object, string][] = [[ME, '10', { type: 'device', item: deviceItemId(GONE), set: { removal: { cut: '0', by: 'device' } } }, OLD], [ME, '11', { type: 'vault.config', item: VAULT, set: { roots: roots(MADE, 2) } }, OLD],
      [HIS, '12', { type: 'vault.config', item: VAULT, set: { roots: roots(LATER, 5, o.by ?? [GONE]) } }, OLD], [HIS, '13', { type: 'entry', item: E }, MADE], ...(o.next ? [[ME, '14', { type: 'vault.config', item: VAULT, set: { roots: roots(NEXT, 6) } }, OLD] as [string, string, object, string]] : [])];
    const facts = new Map(written.map(([author, l, content, root]) => [`f${l}`, { id: `f${l}`, author, vaultOwner: MUM, tierId: E, epochId: `e1-${root.slice(0, 8)}`, l, createdAt: Number(l), content }]));
    const vaults = [{ pubkey: MUM, vaultId: VAULT, rootFp: LATER, rootN: 5, tiers: { family: E } }], record = { vaults, devices: { [MUM]: [ME, HIS] }, guardians: [{ pubkey: MUM }], children: [] };
    const devices = new Map([ME, HIS, GONE].map((device) => [device, { device, person: MUM, cut: device === GONE ? '0' : null, cuts: device === GONE ? [{ cut: '0' }] : [], bindingFactId: 'none' }]));
    return { records: [record], model: { items: new Map<string, unknown>([[itemKey(MUM, VAULT, 'vault.config'), { result: { state: { tombstoned: false, fields: { vault: VAULT, tiers: {}, roots: o.next ? roots(NEXT, 6) : roots(LATER, 5, o.by ?? [GONE]) } } } }], [itemKey(MUM, deviceItemId(GONE), 'device'), { result: { state: { factIds: ['f10'] } } }]]) },
      ledger: { record, devices, facts, conflicts: new Set(), identityCuts: () => [], unopened: () => new Set() } } as unknown as Snapshot;
  }
  it('goes on once more where the current root is the removed device\'s own by another phone\'s copy, also when everybody has caught up; then no more, and never on the phone that copied', () => {
    expect(lostRoots(ended(), MUM, ME)).toMatchObject({ device: GONE, cut: '0', vaults: [{ vaultId: VAULT, fp: null }] });
    expect(lostRoots(ended({ next: true }), MUM, ME)).toBeNull(); expect([lostRoots(ended(), MUM, HIS), lostRoots(ended({ next: true }), MUM, HIS)]).toEqual([null, null]);
  });
  it('doesn\'t where it is another\'s and everybody has caught up', () => {
    expect(lostRoots(ended({ by: [id('8')] }), MUM, ME)).toBeNull();
  });
});
