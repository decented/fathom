import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, save, takes } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, backupOf, canOpen, restoredPhone } from '../../../test/fixtures/restored-family';
import { removeChildDevice } from './child-devices';
import { stillReading } from './roots-after-restore';

// A device is "Removed" on the Devices screen only once nothing this phone writes opens with what that device has (spec 04 §6): whole apps over a relay that holds the other parent's messages back for a while.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

/** What the row of that device says on this phone. */
const says = (p: AnyPhone, device: string): 'in use' | 'not finished' | 'removed' => (takes(p as Phone, device) !== 'removed' ? 'in use' : stillReading(p.session.snapshot()!, p.session.profile.person).has(device) ? 'not finished' : 'removed');
let n = 100;
/** Writes on this phone, and answers what its row said then and whether the removed device opens that, once it is on the relay. */
async function look(f: Family, p: AnyPhone, gone: AnyPhone): Promise<{ said: ReturnType<typeof says>; opens: boolean }> {
  const said = says(p, gone.key.pubkey), id = await save(p as Phone, p.session.profile.person, ++n);
  await f.until(() => f.relay.events.some((e) => e.id === id), 10); return { said, opens: await canOpen(f, gone, id) };
}

describe('the word "Removed"', { timeout: 900_000 }, () => {
  it('for a child\'s phone, on both parents\' phones, with the remover\'s messages and settings held back from the other for a while', async () => {
    const f = await familyOnRelay('removed and reads: a child\'s phone'); open.push(f); const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(20);
    const keepers = mum.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === f.sam.pubkey)!.tiers['keepers']; f.relay.away.for = (e) => e.pubkey === mum.key.pubkey && e.tags.some((t) => t[1] === keepers) || e.kind === 1059;
    mum.session.addHostPending('cut', (h, s) => removeChildDevice(h, { db: mum.db, confirm: async () => true }, { device: sam.key.pubkey }, s)); mum.session.retry();
    const seen: { who: string; said: string; opens: boolean }[] = [];
    const both = async (): Promise<void> => { for (const [who, p] of [['mum', mum], ['dad', dad]] as const) seen.push({ who, ...await look(f, p, sam) }); };
    for (let i = 0; i < 12; i++) { await both(); await f.pass(1); await setTimeout(20); }
    f.relay.away.for = null; expect(await f.until(() => [mum, dad].every((p) => says(p, sam.key.pubkey) === 'removed'), 60)).toBe(true); await both();
    expect(seen.filter((x) => x.said === 'removed' && x.opens)).toEqual([]); expect(seen.slice(-2).map((x) => x.opens)).toEqual([false, false]); expect(seen.some((x) => x.opens), 'the check itself').toBe(true);
  });
  it('for a parent\'s lost phone, on the one they restored on, with the other parent\'s messages held back for a day', async () => {
    const f = await familyOnRelay('removed and reads: a restore', { oneOfDads: true, configured: true }); open.push(f); const old = await f.phone('dad'), mum = await f.phone('mum'); mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    await f.pass(15); const file = await backupOf(f, old); await old.close(); f.relay.away.for = (e) => e.kind === 1059 && !e.tags.some((t) => t[1] === mum.key.pubkey || t[1] === f.mum.pubkey);
    const dad = await restoredPhone(f, 'dad', file); expect(await dad.finish()).not.toBeNull(); const seen = [await look(f, dad, old)];
    for (let i = 0; i < 4; i++) { await f.w.clock.advance(21_600_000); await f.pass(5); seen.push(await look(f, dad, old)); }
    expect(seen).toEqual(seen.map(() => ({ said: 'not finished', opens: true })));
    f.relay.away.for = null; let minutes = 0; for (; minutes < 90 && says(dad, old.key.pubkey) !== 'removed'; minutes++) { await f.pass(1); await setTimeout(20); } expect(minutes).toBeLessThan(90);
    expect(await look(f, dad, old)).toEqual({ said: 'removed', opens: false });
  });
});
