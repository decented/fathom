import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, type Phone, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { type AnyPhone, backupOf, canOpen, restoredPhone, todo } from '../../../test/fixtures/restored-family';
import { readDeviceRemoval, removableDevices, waitsUnnamed } from './device-removal';
import { rootsOwed, stillReading } from './roots-after-restore';
import { stillUnheard } from './unread-guardians';

// After a restore the new roots wait for the other parent's phone and for the servers (spec 04 §6). "Remove this device" on the lost one's row goes past that wait: the new roots come at once, and the other
// parent's phone finds its way to them once it is there. Whole apps over one relay.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const some = async (f: Family, n: number): Promise<void> => { for (let k = 0; k < n; k++) { await f.pass(1); await setTimeout(20); } };
const hours = async (f: Family, n: number): Promise<void> => { for (let k = 0; k < n; k += 6) { await f.w.clock.advance(21_600_000); await some(f, 3); } };
const as = (p: AnyPhone): Phone => p as unknown as Phone;
const numbers = (f: Family, p: AnyPhone): number[] => (['mum', 'dad', 'sam', 'ada'] as const).map((who) => p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === f.sc.fx.vaults[who].vaultId)!.rootN);
const owed = (p: AnyPhone): boolean => rootsOwed(p.session.snapshot()!, p.session.profile.person, p.key.pubkey) !== null;
/** Every phone writes, and a parent for Sam too; each reads all of it, and the lost phone none. */
async function allIsWell(f: Family, parents: AnyPhone[], sam: Phone, old: AnyPhone, from: number): Promise<void> {
  let n = from; const wrote: string[] = [], numbersOf: number[] = [];
  for (const p of parents) { wrote.push(await save(as(p), p.session.profile.person, ++n)); numbersOf.push(n); wrote.push(await todo(p, f.sam.pubkey, ++n)); numbersOf.push(n); }
  wrote.push(await save(sam, f.sam.pubkey, ++n, 'own')); numbersOf.push(n); const all = [...parents.map(as), sam];
  await f.until(() => all.every((p) => numbersOf.every((k) => shows(p, k))) && wrote.every((id) => f.relay.events.some((e) => e.id === id)), 60);
  expect(all.map((p) => numbersOf.map((k) => shows(p, k))), 'each reads all of it').toEqual(all.map(() => numbersOf.map(() => true))); expect(await Promise.all(wrote.map((id) => canOpen(f, old, id))), 'the lost phone').toEqual(wrote.map(() => false));
}

describe('removed by hand while the new roots wait', { timeout: 900_000 }, () => {
  it('for the other parent\'s phone, which is off', async () => {
    const f = await familyOnRelay('by hand: his phone is off', { oneOfDads: true, configured: true, samBy: 'dad' }); open.push(f); const dad = await f.phone('dad'), old = await f.phone('mum'), sam = await f.phone('sam');
    await f.pass(15); await save(dad, f.dad.pubkey, 1); await save(old, f.mum.pubkey, 2); await f.pass(5); const file = await backupOf(f, old); await dad.close(); await old.close();
    const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull(); await hours(f, 12); const before = await save(as(mum), f.mum.pubkey, 3); await f.pass(5);
    expect(stillUnheard(mum.session.snapshot()!, f.mum.pubkey).map((g) => g.name)).toEqual(['Dad']); expect([owed(mum), await canOpen(f, old, before)]).toEqual([true, true]); expect(removableDevices(mum.session.snapshot(), f.mum.pubkey, mum.key.pubkey)).toContain(old.key.pubkey);
    const done = await removeDevice(f, as(mum), old.key.pubkey); expect(done).toMatchObject({ minutes: expect.any(Number) }); await some(f, 5);
    expect([owed(mum), [...stillReading(mum.session.snapshot()!, f.mum.pubkey)], numbers(f, mum)]).toEqual([false, [], [2, 1, 2, 2]]);
    const since = [await save(as(mum), f.mum.pubkey, 4), await todo(mum, f.sam.pubkey, 5)]; await some(f, 5); expect(await Promise.all(since.map((id) => canOpen(f, old, id)))).toEqual([false, false]);
    // Sam's phone hears of her new one only through his, so what Sam writes lies under the keys there were until his phone is on, and the lost phone can read that. The row says so.
    const his = await save(sam, f.sam.pubkey, 6, 'own'); await some(f, 20); expect([takes(sam, old.key.pubkey), await canOpen(f, old, his)]).toEqual(['live', true]);
    await hours(f, 48); await dad.open(); await f.until(() => [1, 2, 3, 4, 5].every((n) => shows(dad, n)) && takes(dad, old.key.pubkey) === 'removed', 90); await some(f, 10);
    expect([1, 2, 3, 4, 5].map((n) => shows(dad, n)), 'what he finds').toEqual(Array(5).fill(true)); expect(numbers(f, dad)).toEqual(numbers(f, mum)); await allIsWell(f, [mum, dad], sam, old, 10);
  });
  it('for the other parent\'s messages, which don\'t come', async () => {
    const f = await familyOnRelay('by hand: her messages', { oneOfDads: true, configured: true }); open.push(f); const old = await f.phone('dad'), mum = await f.phone('mum'), sam = await f.phone('sam'); mum.session.wantListDevices({ clock: f.w.clock, confirm: async () => true } as never);
    await f.pass(15); await save(old, f.dad.pubkey, 1); await save(mum, f.mum.pubkey, 2); await f.pass(5); const file = await backupOf(f, old); await old.close();
    const dad = await restoredPhone(f, 'dad', file); f.relay.away.for = (e) => e.kind === 1059 && !addressedTo(e, f.mum.pubkey) && !addressedTo(e, mum.key.pubkey) && !addressedTo(e, sam.key.pubkey) && !addressedTo(e, f.dad.pubkey);
    expect(await dad.finish()).not.toBeNull(); await hours(f, 12); const state = { listed: dad.session.snapshot()!.records.at(-1)!.devices[f.dad.pubkey]!.includes(dad.key.pubkey), unheard: stillUnheard(dad.session.snapshot()!, f.dad.pubkey).map((g) => g.name), owed: owed(dad) };
    expect(state).toEqual({ listed: true, unheard: ['Mum'], owed: true });
    expect(await removeDevice(f, as(dad), old.key.pubkey)).toMatchObject({ minutes: expect.any(Number) }); const since = [await save(as(dad), f.dad.pubkey, 4), await todo(dad, f.sam.pubkey, 5)]; await some(f, 5); expect(await Promise.all(since.map((id) => canOpen(f, old, id)))).toEqual([false, false]);
    await hours(f, 48); f.relay.away.for = null; await f.until(() => [mum, as(dad)].every((p) => [1, 2, 4, 5].every((n) => shows(p, n))), 90); await some(f, 10); expect(numbers(f, dad)).toEqual(numbers(f, mum)); await allIsWell(f, [mum, dad], sam, old, 10);
  });
  it('for servers that take none of the messages with them', async () => {
    const f = await familyOnRelay('by hand: no server takes them', { oneOfDads: true, configured: true, samBy: 'dad' }); open.push(f); const dad = await f.phone('dad'), old = await f.phone('mum'), sam = await f.phone('sam');
    await f.pass(15); await save(dad, f.dad.pubkey, 1); await save(old, f.mum.pubkey, 2); await f.pass(5); const file = await backupOf(f, old); await old.close(); f.relay.door.takesUnsigned = false;
    const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull(); await some(f, 30); await hours(f, 12); const p = await mum.session.withHost((h) => readDeviceRemoval(h.keyStore)); expect([waitsUnnamed(p, mum.session.snapshot()), p?.vaults.every((v) => v.locked)]).toEqual([true, true]);
    expect(await removeDevice(f, as(mum), old.key.pubkey)).toMatchObject({ minutes: expect.any(Number) }); await some(f, 20);
    const since = [await save(as(mum), f.mum.pubkey, 4), await todo(mum, f.sam.pubkey, 5)]; await some(f, 20);
    // Until a server takes them, he goes on under the keys there were, also for Sam, and doesn't see what she writes under the new ones.
    await todo(dad, f.sam.pubkey, 6); await save(sam, f.sam.pubkey, 7, 'own'); await some(f, 20); expect([shows(as(mum), 6), shows(as(mum), 7), shows(dad, 7), shows(dad, 5)]).toEqual([true, true, true, false]); expect(await Promise.all(since.map((id) => canOpen(f, old, id)))).toEqual([false, false]);
    f.relay.door.takesUnsigned = true; await f.until(() => [as(mum), dad].every((x) => [1, 2, 4, 5].every((n) => shows(x, n))), 90); await some(f, 10); expect(numbers(f, dad)).toEqual(numbers(f, mum)); await allIsWell(f, [mum, dad], sam, old, 10);
  });
});
