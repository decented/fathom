import { describe, expect, it } from 'vitest';
import { deviceItemId, itemKey, type LedgerFact, type Snapshot } from '../core';
import { afterRemoval } from './after-removal';

// Who has caught up with a removal, and what the removed device had brought in (spec 02 §4, 04 §6), over accepted facts written out by hand: the whole-app cases are in removed-device.test.ts.

const id = (c: string): string => c.repeat(64), MUM = id('a'), DAD = id('d'), ME = id('1'), GONE = id('2'), HIS = id('3'), HERS = id('4'), NEW = id('5');
const HER_TIER = 'aa'.repeat(16), HIS_TIER = 'dd'.repeat(16), HER_VAULT = 'ab'.repeat(16), R1 = '11'.repeat(32), R2 = '22'.repeat(32), e = (n: number, root = R1): string => `e${n}-${root.slice(0, 8)}`;
interface Written { by: string; l: number; at?: number; epoch?: string; tier?: string; content?: object; as?: string }
function family(written: readonly Written[], o: { listed?: Record<string, string[]>; before?: Record<string, string[]>; boundBy?: Record<string, string>; unbound?: string[]; cut?: string[]; shut?: string[]; /** Named by a removal of their identity's that is kept here. */ kept?: string[]; /** Where the facts that removed another device of Mum's are to be found. */ removed?: Record<string, string[]>; /** Bound by their own fact, as after a recovery. */ self?: string[] } = {}): Snapshot {
  const listed = o.listed ?? { [MUM]: [ME, GONE, HERS], [DAD]: [HIS] }, facts = new Map<string, LedgerFact>();
  const put = (w: Written, name: string): void => { facts.set(name, { id: name, author: w.by, vaultOwner: w.tier === HIS_TIER ? DAD : MUM, tierId: w.tier ?? (w.by === HIS ? HIS_TIER : HER_TIER), epochId: w.epoch ?? e(1), l: String(w.l), createdAt: w.at ?? w.l, content: { v: 1, ...w.content } } as never); };
  const removal: Written = { by: ME, l: 10, content: { type: 'device', item: deviceItemId(GONE), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } };
  [removal, ...written].forEach((w, n) => put(w, w.as ?? `f${n}`));
  const devices = new Map(Object.entries(listed).flatMap(([person, keys]) => keys.filter((key) => !o.unbound?.includes(key)).map((device) => {
    const cut = device === GONE || o.cut?.includes(device) ? '0' : null;
    return [device, { device, person, cut, cuts: cut === null ? [] : [{ cut }], bindingFactId: o.boundBy?.[device] ?? 'none', selfBound: o.self?.includes(device) ?? false }] as const;
  })));
  const vaults = [{ pubkey: MUM, vaultId: HER_VAULT, rootFp: R1, rootN: 1, tiers: { family: HER_TIER } }, { pubkey: DAD, vaultId: 'dc'.repeat(16), rootFp: R1, rootN: 1, tiers: { family: HIS_TIER } }], record = { eventId: 'v2', devices: listed, vaults, guardians: [], children: [] };
  return { records: [{ ...record, eventId: 'v1', devices: o.before ?? listed }, record], model: { items: new Map([[itemKey(MUM, deviceItemId(GONE), 'device'), { result: { state: { factIds: ['f0'] } } }], ...Object.entries(o.removed ?? {}).map(([device, factIds]) => [itemKey(MUM, deviceItemId(device), 'device'), { result: { state: { factIds } } }] as const)]) },
    ledger: { record, facts, devices, conflicts: new Set(), identityCuts: (device: string) => (o.kept?.includes(device) ? ['0'] : []), unopened: () => new Set(o.shut ?? []) } } as unknown as Snapshot;
}
const config = (l: number, set: object): Written => ({ by: ME, l, content: { type: 'vault.config', item: HER_VAULT, op: 'edit', set } });
/** Everybody who hasn't shown yet that they know. */
const behind = (written: readonly Written[], o?: Parameters<typeof family>[1]): readonly string[] => { const after = afterRemoval(family(written, o), GONE, ME); return [...after.behind, ...after.quiet].sort(); };

describe('who has caught up with a removal', () => {
  it('nobody until they write under a key made since: neither what came before, nor something later under a key from before', () => {
    expect(behind([])).toEqual([HIS, HERS]);
    expect(behind([{ by: HIS, l: 5 }, { by: HIS, l: 12 }])).toContain(HIS);
    expect(behind([{ by: HIS, l: 5 }, { by: HIS, l: 12, epoch: e(2) }])).toEqual([HERS]);
    // A later key that was in use before the removal says nothing about it.
    expect(behind([{ by: HIS, l: 5 }, { by: HIS, l: 8, epoch: e(2) }, { by: HIS, l: 12, epoch: e(2) }])).toContain(HIS);
    expect(behind([{ by: HIS, l: 12, epoch: e(2) }])).toContain(HIS);
  });

  it('who has written since and not under one, and who has written nothing since, are told apart: the second may only read', () => {
    const { behind: slow, quiet } = afterRemoval(family([{ by: HIS, l: 5 }, { by: HIS, l: 7, at: 12 }, { by: HERS, l: 6 }]), GONE, ME);
    expect({ slow, quiet }).toEqual({ slow: [HIS], quiet: [HERS] });
  });

  it('where the vault\'s own config can be read it decides: a rotation counts when it answers this removal, a root when it was named since', () => {
    const rotated = (removed?: string[]) => config(11, { tiers: { [HER_TIER]: { epochs: [{ id: e(1), root_fp: R1 }, { id: e(2), root_fp: R1, ...(removed ? { removed } : {}) }] } } });
    expect(behind([rotated([GONE]), { by: HERS, l: 12, epoch: e(2) }])).toEqual([HIS]);
    expect(behind([rotated([GONE]), { by: HERS, l: 12, epoch: e(3) }])).toEqual([HIS]);
    for (const other of [undefined, [id('9')]]) expect(behind([rotated(other), { by: HERS, l: 12, epoch: e(2) }])).toContain(HERS);
    const rerooted = config(11, { roots: { [R1]: { current: false, n: 1 }, [R2]: { current: true, n: 2 } }, tiers: { [HER_TIER]: { epochs: [{ id: e(1), root_fp: R1 }, { id: e(1, R2), root_fp: R2 }] } } });
    expect(behind([rerooted, { by: HERS, l: 12, epoch: e(1, R2) }])).toEqual([HIS]);
    // One that says it is a copied note of the removed device's own root (04 §6) is no new root. Nor is one of a device that hasn't shown that it knew, though who copied the note did: that one may have given the root to
    // the removed device.
    const copied = (by: string) => config(11, { roots: { [R1]: { current: false, n: 1 }, [R2]: { current: true, n: 2, by: [HIS, by] } }, tiers: { [HER_TIER]: { epochs: [{ id: e(1), root_fp: R1 }, { id: e(1, R2), root_fp: R2 }] } } });
    expect([behind([copied(GONE), { by: HERS, l: 12, epoch: e(1, R2) }]), behind([copied(NEW), { by: HERS, l: 12, epoch: e(1, R2) }])]).toEqual([[HIS, HERS], [HIS, HERS]]);
    // The old root is written down in the same step: its keys are still the old ones.
    expect(behind([rerooted, { by: HERS, l: 12 }])).toContain(HERS);
  });

  // Two removals at about the same time: a phone that made new keys for the other one doesn't know of this one, and gave them to the device removed here.
  const OTHER = id('9'), THIRD = id('8');
  const removes = (by: string, l: number, device: string): Written => ({ by, l, content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } });
  const newRoot = (l: number, by: string, root: string): Written => ({ ...config(l, { roots: { [R1]: { current: false, n: 1 }, [root]: { current: true, n: 2 } }, tiers: { [HER_TIER]: { epochs: [{ id: e(1), root_fp: R1 }, { id: e(1, root), root_fp: root }] } } }), by });

  it('another adult\'s new key that another removal can be the reason for: nobody can tell, until there are as many new keys as removals', () => {
    const listed = { [MUM]: [ME, GONE], [DAD]: [HIS, OTHER] }, his = (more: readonly Written[]) => afterRemoval(family([{ by: HIS, l: 5 }, removes(HIS, 11, OTHER), ...more].map((w) => ({ ...w, tier: HIS_TIER })), { listed, cut: [OTHER] }), GONE, ME);
    const cantTell = { behind: [], quiet: [], unknown: [HIS] }, all = { behind: [], quiet: [], unknown: [] };
    expect(his([])).toMatchObject({ behind: [HIS], unknown: [] });
    // His phone removed his own tablet: a next key, or, as it does for a device of his own, a new root.
    expect(his([{ by: HIS, l: 12, epoch: e(2) }])).toMatchObject(cantTell);
    expect(his([{ by: HIS, l: 12, epoch: e(1, R2) }])).toMatchObject(cantTell);
    // The next key on that root answers a device that isn't his own, so this one; and so does a second one on the old root.
    expect(his([{ by: HIS, l: 12, epoch: e(1, R2) }, { by: HIS, l: 14, epoch: e(2, R2) }])).toMatchObject(all);
    expect(his([{ by: HIS, l: 12, epoch: e(2) }, { by: HIS, l: 14, epoch: e(3) }])).toMatchObject(all);
    // One who still writes under the old root doesn't make it a new one.
    expect(his([{ by: HIS, l: 12, epoch: e(1, R2) }, { by: HIS, l: 13 }, { by: HIS, l: 14, epoch: e(1, R2) }])).toMatchObject(cantTell);
  });

  it('a removal from before counts as long as it can still be the reason, also where the key for it was made then and is first used now', () => {
    const listed = { [MUM]: [ME, GONE, OTHER], [DAD]: [HIS] }, his = (...more: Written[]) => afterRemoval(family([{ by: HIS, l: 2 }, removes(ME, 3, OTHER), ...more], { listed, cut: [OTHER], removed: { [OTHER]: ['f2'] } }), GONE, ME);
    expect(his({ by: HIS, l: 12, epoch: e(2) })).toMatchObject({ behind: [], unknown: [HIS] });
    expect(his({ by: HIS, l: 6, epoch: e(2) }, { by: HIS, l: 12, epoch: e(3) })).toMatchObject({ behind: [], unknown: [] });
    expect(his({ by: HIS, l: 6, epoch: e(2) }, { by: HIS, l: 12, epoch: e(2) })).toMatchObject({ behind: [HIS], unknown: [] });
    expect(his({ by: HIS, l: 12, epoch: e(3) })).toMatchObject({ behind: [], unknown: [] });
  });

  it('a new root counts when one that knew named it: a device that had removed this one, or had written under a key made for that', () => {
    const listed = { [MUM]: [ME, GONE, HERS, OTHER, THIRD], [DAD]: [] }, R3 = '33'.repeat(32), o = { listed, cut: [OTHER] };
    // Her other phone made one because it removed her old laptop, and hasn't seen this removal: neither it nor one that writes under it has caught up.
    const hers = [{ by: HERS, l: 5 }, removes(HERS, 11, OTHER), newRoot(12, HERS, R2), { by: HERS, l: 13, epoch: e(1, R2) }, { by: THIRD, l: 14, epoch: e(1, R2) }];
    expect(behind(hers, o)).toEqual([HERS, THIRD].sort());
    // The one that removed this device names the next.
    expect(behind([...hers, newRoot(15, ME, R3), { by: THIRD, l: 16, epoch: e(1, R3) }], o)).toEqual([HERS]);
    // She had this one's keys before she made hers.
    expect(behind([newRoot(11, ME, R2), { by: HERS, l: 12, epoch: e(1, R2) }, newRoot(13, HERS, R3), { by: THIRD, l: 14, epoch: e(1, R3) }], o)).toEqual([]);
  });

  it('a root known only from a copied note counts where every device in use that the note names had shown that it knew, and never where the removed one is among them', () => {
    const o = { listed: { [MUM]: [ME, GONE, HERS, OTHER, THIRD], [DAD]: [] }, cut: [OTHER] }, R3 = '33'.repeat(32), R4 = '44'.repeat(32), under = (by: string, l: number, root: string): Written => ({ by, l, epoch: e(1, root) });
    /** A configuration with the vault's roots in order, the last one current; each copied note with the devices it names. */
    const noted = (l: number, by: string, ...roots: [root: string, copiedFrom?: string[]][]): Written => ({ ...config(l, { roots: Object.fromEntries([[R1] as [string, string[]?], ...roots].map(([root, list], n) => [root, { current: n === roots.length, n: n + 1, ...(list ? { by: list } : {}) }])),
      tiers: { [HER_TIER]: { epochs: [[R1] as [string], ...roots].map(([root]) => ({ id: e(1, root), root_fp: root })) } } }), by });
    const mine = noted(11, ME, [R2]), copy = (...list: string[]) => noted(14, ME, [R2, [ME]], [R3, list]);
    // Her other phone made the third one, and only this device's copy says so.
    expect(behind([mine, copy(HERS), under(THIRD, 15, R3)], o)).toEqual([HERS, THIRD]);
    expect(behind([mine, under(HERS, 12, R2), copy(HERS), under(THIRD, 15, R3)], o)).toEqual([]);
    expect(behind([mine, under(HERS, 12, R2), copy(HERS, GONE), under(THIRD, 15, R3)], o)).toEqual([THIRD]);
    // The device that made it is lost, and its own version never comes: then who copied the note must have shown it, and what it wrote under the root before does.
    const theirs = noted(14, THIRD, [R2, [ME]], [R3, [OTHER]]), everybody = [under(HERS, 15, R3), under(THIRD, 16, R3)];
    expect(behind([mine, under(THIRD, 12, R2), theirs, ...everybody], o)).toEqual([]);
    // Had it written nothing before, nothing shows it: that root's note can have come without the removal. The next root of the device that removed ends it, which that one makes by itself meanwhile (`lostRoots`).
    const unsure = [mine, theirs, ...everybody], next = [under(HERS, 18, R4), under(THIRD, 19, R4)], roots: Parameters<typeof noted>[2][] = [[R2, [ME]], [R3, [OTHER]], [R4]];
    expect(behind(unsure, o)).toEqual([HERS, THIRD]);
    expect(behind([...unsure, noted(17, THIRD, ...roots), ...next], o)).toEqual([HERS, THIRD]);
    expect(behind([...unsure, noted(17, ME, ...roots), ...next], o)).toEqual([]);
  });

  it('a device set up since by one that knew has its keys from then', () => {
    const boundBy = { [NEW]: 'set-up' }, listed = { [MUM]: [ME, GONE, NEW], [DAD]: [] };
    expect(behind([{ by: ME, l: 5 }, { by: HIS, l: 5 }, { by: HIS, l: 12, epoch: e(2), as: 'set-up', tier: HIS_TIER }], { listed, boundBy })).toEqual([]);
    expect(behind([{ by: HIS, l: 5 }, { by: HIS, l: 12, as: 'set-up', tier: HIS_TIER }], { listed, boundBy })).toEqual([NEW]);
  });

  it('how a restored phone introduced itself, with its first batch, says nothing either way: only what else it writes does', () => {
    const o = { listed: { [MUM]: [ME, GONE], [DAD]: [NEW] }, boundBy: { [NEW]: 'intro' }, self: [NEW] }, of = (...more: Written[]) => afterRemoval(family([{ by: HIS, l: 5, epoch: e(1, R2), tier: HIS_TIER }, ...more], o), GONE, ME);
    const intro = (epoch: string): Written[] => [{ by: NEW, l: 12, epoch, as: 'intro', tier: HIS_TIER, content: { type: 'device' } }, { by: NEW, l: 13, epoch, tier: HIS_TIER, content: { type: 'batch' } }];
    // Under a key from long before, or one nobody wrote under before that is here: it isn't said to be behind, nor to know.
    for (const epoch of [e(1, R2), e(1)]) expect(of(...intro(epoch))).toMatchObject({ behind: [], quiet: [NEW] });
    expect(of(...intro(e(1)), { by: NEW, l: 14, epoch: e(1, R2), tier: HIS_TIER })).toMatchObject({ behind: [NEW], quiet: [] });
    expect(of(...intro(e(1, R2)), { by: NEW, l: 14, epoch: e(2, R2), tier: HIS_TIER })).toMatchObject({ behind: [], quiet: [] });
    // Nor where another removal can be the reason for that key, and nor does it stand for a new root that would answer that other one: one new key after it is still only one for the two of them.
    const both = (...more: Written[]) => afterRemoval(family([{ by: HIS, l: 5, epoch: e(1, R2), tier: HIS_TIER }, ...more], { ...o, listed: { [MUM]: [ME, GONE], [DAD]: [HIS, NEW, id('9')] }, cut: [id('9')] }), GONE, ME);
    expect(both({ by: HIS, l: 11, epoch: e(2, R2), tier: HIS_TIER }, ...intro(e(2, R2)))).toMatchObject({ behind: [], quiet: [NEW], unknown: [HIS] });
    expect(both(...intro(e(1)), { by: HIS, l: 14, epoch: e(2, R2), tier: HIS_TIER })).toMatchObject({ behind: [], quiet: [NEW], unknown: [HIS] });
  });

  it('says that it can\'t tell for a device it knows no person of, or whose facts it can\'t open, and leaves out one that was removed itself', () => {
    expect(afterRemoval(family([], { unbound: [HIS] }), GONE, ME)).toMatchObject({ behind: [], quiet: [HERS], unknown: [HIS] });
    expect(afterRemoval(family([], { shut: [HIS] }), GONE, ME)).toMatchObject({ behind: [], quiet: [HERS], unknown: [HIS] });
    expect(afterRemoval(family([], { cut: [HIS, HERS] }), GONE, ME)).toEqual({ behind: [], quiet: [], unknown: [], added: [], others: 0 });
    // Also where nothing binds it here, and only its identity's removal names it (02 §4 "Removed here").
    expect(afterRemoval(family([], { unbound: [HIS], kept: [HIS] }), GONE, ME)).toEqual({ behind: [], quiet: [HERS], unknown: [], added: [], others: 1 });
  });
});

describe('what the removed device had brought in', () => {
  it('the devices it added, and those in a version of the family record it wrote, while they are in use', () => {
    const listed = { [MUM]: [ME, GONE, HERS], [DAD]: [HIS, NEW] }, before = { [MUM]: [ME, GONE, HERS], [DAD]: [HIS] };
    const wrote = (by: string, l: number): Written => ({ by, l, content: { type: 'family', item: 'fa', op: 'edit', set: { record: { id: 'v2' } } } });
    expect(afterRemoval(family([{ by: GONE, l: 3, as: 'add' }], { boundBy: { [HERS]: 'add' } }), GONE, ME).added).toEqual([HERS]);
    expect(afterRemoval(family([wrote(GONE, 3), wrote(ME, 4)], { listed, before }), GONE, ME).added).toEqual([NEW]);
    expect(afterRemoval(family([wrote(ME, 3), wrote(GONE, 4)], { listed, before }), GONE, ME).added).toEqual([]);
    expect(afterRemoval(family([wrote(GONE, 3), wrote(ME, 4)], { listed, before, unbound: [NEW], kept: [NEW] }), GONE, ME).added).toEqual([]);
    expect(afterRemoval(family([{ by: GONE, l: 3, as: 'add' }], { boundBy: { [HERS]: 'add' }, cut: [HERS] }), GONE, ME).added).toEqual([]);
  });
});
