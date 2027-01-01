import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { canOpen, todo } from '../../../test/fixtures/restored-family';
import { rootKeyName } from '../core';
import { beginRemoveDevice, cancelRemoveDevice, currentCut, DEVICE_REMOVAL_FLOW, readDeviceRemoval, type RemovalWait, runRemoveDevice } from './device-removal';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from './key-names';
import { rootsOwed, stillReading } from './roots-after-restore';
import { currentRootOf } from './tier-rotation';

// Two of a person's own devices are lost, and removing the first waits for a root that the second one made (spec 04 §6): the second can be removed meanwhile, and that finishes both. Whole apps over one relay.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const OWNERS = ['mum', 'sam', 'ada'] as const;
const roots = (f: Family, p: Phone): string[] => { const snap = p.session.snapshot()!; return OWNERS.map((who) => currentRootOf(snap, snap.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[who].vaultId)!)); };
const holds = async (f: Family, p: Phone, fps: readonly string[]): Promise<boolean[]> => Promise.all(fps.map(async (fp, i) => (await p.keys.get(rootKeyName(f.sc.fx.vaults[OWNERS[i]!].vaultId, fp))) !== null));
const some = async (f: Family, n: number): Promise<void> => { for (let k = 0; k < n; k++) { await f.pass(1); await setTimeout(20); } };

/** Mum's tablet removes an older device of hers and makes new roots, which her phone hears of but never gets, as the messages with them are lost; then the tablet and her laptop are lost. Her phone has begun to remove the laptop. */
async function waiting(seed: string) {
  const f = await familyOnRelay(seed, { old: true }); open.push(f); const mum = await f.phone('mum'), tablet = await f.phone('tablet'), laptop = await f.phone('laptop'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
  // The relay takes what the tablet sends her phone and her identity, and loses it before the phone is on again.
  await mum.close(); const before = new Set(f.relay.events.map((e) => e.id)); expect((await removeDevice(f, tablet, f.old[0]!.pubkey, 60)).minutes).not.toBeNull(); await some(f, 10); const its = roots(f, tablet);
  for (const e of f.relay.events.filter((x) => !before.has(x.id) && x.kind === 1059 && (addressedTo(x, mum.key.pubkey) || addressedTo(x, f.mum.pubkey)))) f.relay.events.splice(f.relay.events.indexOf(e), 1);
  await tablet.close(); await laptop.close(); await mum.open(); await some(f, 15); expect(roots(f, mum)).toEqual(its); expect(await holds(f, mum, its)).toEqual([false, false, false]);
  const waits: (RemovalWait | null)[] = [], asked: string[] = [], answer = { yes: true };
  const run = () => mum.session.addHostPending(DEVICE_REMOVAL_FLOW, (h, s) => runRemoveDevice(h, { clock: f.w.clock, rng: f.w.rng, confirm: async (r: unknown) => { asked.push((r as { device: string }).device); return answer.yes; }, waits: (_d: string, w: RemovalWait | null) => void waits.push(w), onError: (e: unknown) => void f.errors.push(String(e)) } as never, s));
  const begin = (device: string) => mum.session.withHost((h) => beginRemoveDevice(h, device)), under = () => mum.session.withHost((h) => readDeviceRemoval(h.keyStore));
  expect(await begin(laptop.key.pubkey)).toEqual({ ok: true }); run(); mum.session.retry(); await some(f, 30); expect(waits.at(-1)).toMatchObject({ kind: 'keys' }); expect(await under()).toMatchObject({ device: laptop.key.pubkey, confirmed: true });
  return { f, mum, tablet, laptop, dad, sam, its, begin, under, run, asked, answer };
}

describe('a second device removed while the first one\'s removal waits for a root of its', { timeout: 900_000 }, () => {
  it('both are finished, and neither opens what is written from then on', async () => {
    const { f, mum, tablet, laptop, dad, sam, its, begin, under, asked } = await waiting('two lost: both end'); const both = [laptop.key.pubkey, tablet.key.pubkey];
    // One more was to stay removed by the first removal, and its own removal hasn't been written or signed yet.
    const kept = f.old[1]!.pubkey, was = (await under())!; await mum.session.withHost((h) => writeSealedJson(h.keyStore, DEVICE_REMOVAL_NAME, { ...was, stay: [{ device: kept, person: f.mum.pubkey, cut: currentCut(mum.session.snapshot()!, kept, f.mum.pubkey) }] })); expect(takes(mum, kept)).toBe('live');
    expect(await begin(tablet.key.pubkey)).toEqual({ ok: true }); mum.session.retry(); for (let k = 0; k < 60 && await under() !== null; k++) await some(f, 1);
    expect(await under()).toBeNull(); expect(asked).toEqual(both); await some(f, 15);
    expect(both.map((d) => [takes(mum, d), takes(dad, d), mum.session.snapshot()!.ledger.identityCuts(d, f.mum.pubkey).length > 0])).toEqual([['removed', 'removed', true], ['removed', 'removed', true]]);
    // That one, and the one that only the tablet had removed, stay removed by her identity's word; the laptop is cut where it was.
    for (const d of [kept, f.old[0]!.pubkey]) expect([takes(mum, d), takes(dad, d), mum.session.snapshot()!.ledger.identityCuts(d, f.mum.pubkey).length > 0]).toEqual(['removed', 'removed', true]);
    expect(mum.session.snapshot()!.ledger.identityCuts(laptop.key.pubkey, f.mum.pubkey)).toEqual([was.cut]);
    expect([rootsOwed(mum.session.snapshot()!, f.mum.pubkey, mum.key.pubkey), [...stillReading(mum.session.snapshot()!, f.mum.pubkey)]]).toEqual([null, []]); expect(roots(f, mum).some((fp) => its.includes(fp))).toBe(false); expect(await holds(f, mum, roots(f, mum))).toEqual([true, true, true]);
    const wrote = [await save(mum, f.mum.pubkey, 1), await todo(mum, f.sam.pubkey, 2), await todo(dad, f.sam.pubkey, 3), await save(sam, f.sam.pubkey, 4, 'own')]; expect(await f.until(() => [mum, dad, sam].every((p) => [1, 2, 3, 4].every((n) => shows(p, n))) && wrote.every((id) => f.relay.events.some((e) => e.id === id)), 60)).toBe(true);
    for (const gone of [laptop, tablet]) expect(await Promise.all(wrote.map((id) => canOpen(f, gone, id)))).toEqual([false, false, false, false]); expect(f.errors).toEqual([]);
  });
  it('a no to the second, or giving it up, or a stop with the question open leaves the first under way as it was; another device can\'t be added to it', async () => {
    const { f, mum, tablet, laptop, begin, under, asked, answer, run } = await waiting('two lost: a no'), first = await under();
    expect(await begin(f.old[1]!.pubkey)).toEqual({ ok: false, reason: 'running' }); expect(await under()).toEqual(first);
    answer.yes = false; expect(await begin(tablet.key.pubkey)).toEqual({ ok: true }); mum.session.retry();
    // What the tablet wrote last lies under the root that is missing, so it is never read to its end and her no is a "Wait" here (02 §4): that doesn't hold up the first one either.
    for (let k = 0; k < 10 && (await under())?.device !== laptop.key.pubkey; k++) await some(f, 1); expect(asked.at(-1)).toBe(tablet.key.pubkey); expect(await under()).toEqual(first); expect(takes(mum, tablet.key.pubkey)).toBe('live');
    await mum.close(); await mum.open(); expect(await begin(tablet.key.pubkey)).toEqual({ ok: true }); await mum.close(); await mum.open(); expect(await under()).toMatchObject({ device: tablet.key.pubkey, confirmed: false });
    expect(await mum.session.withHost((h) => cancelRemoveDevice(h))).toBe(true); expect(await under()).toEqual(first); expect(takes(mum, laptop.key.pubkey)).toBe('removed');
    answer.yes = true; expect(await begin(tablet.key.pubkey)).toEqual({ ok: true }); run(); mum.session.retry(); for (let k = 0; k < 60 && await under() !== null; k++) await some(f, 1); expect(await under()).toBeNull(); expect(takes(mum, tablet.key.pubkey)).toBe('removed');
  });
});
