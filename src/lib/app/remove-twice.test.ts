import { setImmediate, setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, finishRemoval, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { newRoot, readRootsIndex, rootFingerprint, rootKeyName, storeRoot } from '../core';
import { beginRemoveDevice, DEVICE_REMOVAL_FLOW, readDeviceRemoval, type RemovalWait, rootNamed, runRemoveDevice, successorConfig } from './device-removal';
import { currentRootOf } from './tier-rotation';

// Both parents remove a device (spec 04 §6), whole app: however far apart, every vault ends on one root, and neither removed device has a key of it. Nobody presses anything after the yes.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
/** Days go by with every phone shut. */
const days = async (f: Family, n: number, phones: readonly Phone[]): Promise<void> => { for (const p of phones) await p.close(); for (let h = 0; h < n * 24; h++) await f.w.clock.advance(3_600_000); await setImmediate(); };
const root = (f: Family, p: Phone, child: 'sam' | 'ada'): { vaultId: string; fp: string } => {
  const snap = p.session.snapshot()!, entry = snap.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[child].vaultId)!;
  return { vaultId: entry.vaultId, fp: currentRootOf(snap, entry) };
};
const holds = async (p: Phone, r: { vaultId: string; fp: string }): Promise<boolean> => (await p.keys.get(rootKeyName(r.vaultId, r.fp))) !== null;
async function family(seed: string) {
  const f = await familyOnRelay(seed); open.push(f);
  const mum = await f.phone('mum'), dad = await f.phone('dad'), dadLaptop = await f.phone('dadLaptop'), laptop = await f.phone('laptop'), sam = await f.phone('sam');
  await f.pass(20);
  return { f, mum, dad, dadLaptop, laptop, sam };
}
async function ends(w: Awaited<ReturnType<typeof family>>): Promise<void> {
  const { f, mum, dad, dadLaptop, laptop, sam } = w;
  expect([takes(mum, dadLaptop.key.pubkey), takes(dad, dadLaptop.key.pubkey), takes(mum, laptop.key.pubkey), takes(dad, laptop.key.pubkey)]).toEqual(['removed', 'removed', 'removed', 'removed']);
  for (const child of ['sam', 'ada'] as const) {
    const r = root(f, mum, child);
    expect(root(f, dad, child)).toEqual(r); expect([await holds(mum, r), await holds(dad, r)]).toEqual([true, true]);
    expect([await holds(laptop, r), await holds(dadLaptop, r)]).toEqual([false, false]);
  }
  await save(sam, f.sam.pubkey, 1, 'own'); expect(await f.until(() => shows(mum, 1) && shows(dad, 1), 60)).toBe(true);
}

describe('both parents remove a device of their own', { timeout: 600_000 }, () => {
  it('two days apart, on a phone that was shut and hasn\'t read the first removal', async () => {
    const w = await family('two days apart'), { f, mum, dad, dadLaptop, laptop, sam } = w; await dad.close();
    expect((await removeDevice(f, mum, laptop.key.pubkey)).minutes).not.toBeNull(); await f.pass(10);
    await days(f, 2, [mum, dadLaptop, laptop, sam]); // the two laptops are lost from here on
    await dad.open(); expect((await removeDevice(f, dad, dadLaptop.key.pubkey, 120)).minutes).not.toBeNull();
    await mum.open(); await sam.open(); await f.pass(40); await ends(w);
  });
  it('five minutes apart', async () => {
    const w = await family('five minutes apart'), { f, mum, dad, dadLaptop, laptop } = w;
    expect((await removeDevice(f, mum, laptop.key.pubkey)).minutes).not.toBeNull(); await laptop.close(); await f.pass(5);
    expect((await removeDevice(f, dad, dadLaptop.key.pubkey, 120)).minutes).not.toBeNull(); await dadLaptop.close();
    await f.pass(40); await ends(w);
  });
  it('at the same moment', async () => {
    const w = await family('at the same moment'), { f, mum, dad, dadLaptop, laptop } = w;
    for (const [p, gone] of [[mum, laptop], [dad, dadLaptop]] as const) expect((await p.session.withHost((h) => beginRemoveDevice(h, gone.key.pubkey))).ok).toBe(true);
    void finishRemoval(f, mum, 0); await finishRemoval(f, dad, 0); await laptop.close(); await dadLaptop.close();
    await f.pass(60);
    for (const p of [mum, dad]) expect(await p.session.withHost((h) => readDeviceRemoval(h.keyStore))).toBeNull();
    await ends(w);
  });
});

describe('a removal on a phone that can\'t read the family yet', { timeout: 600_000 }, () => {
  it('signs it, makes no new root, says what it waits for, and goes on by itself after the app was closed', async () => {
    const f = await familyOnRelay('not read yet'); open.push(f);
    const dad = await f.phone('dad'), vault = f.sc.fx.vaults.sam.vaultId, waits: (RemovalWait | null)[] = [];
    await dad.close(); f.relay.slow('facts'); await dad.open();
    expect((await dad.session.withHost((h) => beginRemoveDevice(h, f.dadLaptop.pubkey))).ok).toBe(true);
    const register = () => dad.session.addHostPending(DEVICE_REMOVAL_FLOW, (h, s) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, confirm: async () => true, onError: (e: unknown) => void f.errors.push(String(e)), waits: (_d: string, wait: RemovalWait | null) => void waits.push(wait) } as never, s));
    register(); for (let m = 0; m < 10; m++) { await f.pass(1); await setTimeout(100); } // what the app loads on first use takes real time
    expect(takes(dad, f.dadLaptop.pubkey)).toBe('removed'); expect(dad.session.snapshot()!.ledger.identityCuts(f.dadLaptop.pubkey, f.dad.pubkey)).not.toEqual([]);
    expect(waits.at(-1)).toEqual({ kind: 'family' }); expect(await readRootsIndex(dad.keys, vault)).toHaveLength(1);
    const shut = dad.close(); f.relay.answer('facts'); await shut; await dad.open(); register(); // the made-up relay lets go of what it held back only once it answers
    const left = () => dad.session.withHost((h) => readDeviceRemoval(h.keyStore));
    for (let m = 0; m < 30 && await left() !== null; m++) { await f.pass(1); await setTimeout(100); }
    expect([await left(), waits.at(-1)]).toEqual([null, null]); expect(await readRootsIndex(dad.keys, vault)).toHaveLength(2);
  });
});

describe('a removal that is done', { timeout: 600_000 }, () => {
  it('makes the next root by itself where the other parent\'s phone, which hadn\'t heard of it, names one with the same number that wins', async () => {
    const w = await family('done, then a rival'), { f, mum, dad, dadLaptop, laptop } = w, sam = f.sc.fx.vaults.sam.vaultId; await laptop.close(); await mum.close();
    expect((await removeDevice(f, dad, dadLaptop.key.pubkey)).minutes).not.toBeNull(); await dadLaptop.close(); await f.pass(5);
    const first = root(f, dad, 'sam').fp, rival = newRoot(f.w.rng), theirs = rootFingerprint(rival);
    // Mum's phone is opened where the relay gives it nothing yet. It writes a good deal, so that what it says last wins, and names a root of its own.
    f.relay.slow('facts'); await mum.open();
    for (let n = 100; n < 160; n++) await save(mum, f.mum.pubkey, n);
    await mum.session.withHost(async (h) => {
      await storeRoot(h.keyStore, sam, rival); expect((await h.fathom().storeRerootLocks({ vaultId: sam, rootFp: theirs, exclude: [] })).ok).toBe(true);
      const snap = h.fathom().snapshot()!, entry = snap.records.at(-1)!.vaults.find((v) => v.vaultId === sam)!;
      expect((await h.fathom().saveMany([successorConfig(snap, entry, theirs, 2, '2026-01-01T00:00:00.000Z').req])).ok).toBe(true);
    });
    expect(root(f, mum, 'sam').fp).toBe(theirs); f.relay.answer('facts');
    const named = (p: Phone, fp: string) => { const at = p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === sam)!; return rootNamed(p.session.snapshot()!, at.pubkey, sam, fp); };
    await f.until(() => [dad, mum].every((p) => ![first, theirs].includes(root(f, p, 'sam').fp)), 60);
    expect(BigInt(named(dad, theirs)!.l)).toBeGreaterThan(BigInt(named(dad, first)!.l)); // hers did win over his
    const last = root(f, dad, 'sam'); expect([first, theirs]).not.toContain(last.fp); expect(root(f, mum, 'sam')).toEqual(last);
    expect(named(dad, last.fp)).toMatchObject({ author: dad.key.pubkey }); expect(await f.until(() => false, 5)).toBe(false);
    expect([await holds(mum, last), await holds(dad, last), await holds(dadLaptop, last)]).toEqual([true, true, false]);
    expect(await dad.session.withHost((h) => readDeviceRemoval(h.keyStore))).toBeNull(); expect(root(f, dad, 'sam')).toEqual(last);
  });
});
