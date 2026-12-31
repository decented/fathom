import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, removeDevice, save, takes } from '../../../test/fixtures/family-on-relay';
import { rootKeyName } from '../core';
import { currentRootOf } from './tier-rotation';

// One person removes devices of hers on two others that haven't heard of each other (spec 04 §6), whole app: her own vault ends on one root, and no removed device has a key of it.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const root = (f: Family, p: Phone): { vaultId: string; fp: string; n: number } => {
  const snap = p.session.snapshot()!, entry = snap.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults.mum.vaultId)!;
  return { vaultId: entry.vaultId, fp: currentRootOf(snap, entry), n: entry.rootN };
};
const holds = async (p: Phone, r: { vaultId: string; fp: string }): Promise<boolean> => (await p.keys.get(rootKeyName(r.vaultId, r.fp))) !== null;

describe('two removals by one person, on two devices that hadn\'t heard of each other', { timeout: 600_000 }, () => {
  it('the one that had not heard names the higher number, and yet that root isn\'t the last: the one that did the first removal names the next', async () => {
    const f = await familyOnRelay('both mine', { old: true }); open.push(f);
    const mum = await f.phone('mum'), tablet = await f.phone('tablet'), laptop = await f.phone('laptop'); await f.pass(20);
    const gone = laptop.key.pubkey, before = root(f, mum);
    // The phone removes the laptop where nothing it sends gets out, and is shut; the tablet, which can't have heard of it, removes two older devices. Then the phone is opened again.
    f.relay.away.for = () => true; expect((await removeDevice(f, mum, gone, 30)).minutes).not.toBeNull(); const first = root(f, mum); await mum.close(); f.relay.away.for = null;
    for (const d of f.old) expect((await removeDevice(f, tablet, d.pubkey, 60)).minutes).not.toBeNull();
    const rival = root(f, tablet); expect([first.n, rival.n]).toEqual([before.n + 1, before.n + 2]);
    // The laptop is one of hers to the tablet still, so it is given that root.
    await f.pass(10); expect([takes(tablet, gone), await holds(laptop, rival)]).toEqual(['live', true]);
    await mum.open(); await f.pass(30); await save(tablet, f.mum.pubkey, 1); await save(mum, f.mum.pubkey, 2); await f.pass(20);
    const last = root(f, mum);
    expect([takes(mum, gone), takes(tablet, gone), ...f.old.map((d) => takes(mum, d.pubkey))]).toEqual(['removed', 'removed', 'removed', 'removed']);
    expect(last.n).toBeGreaterThan(rival.n); expect(root(f, tablet).fp).toBe(last.fp); expect([await holds(mum, last), await holds(tablet, last)]).toEqual([true, true]);
    expect(await holds(laptop, last)).toBe(false);
  });
});
