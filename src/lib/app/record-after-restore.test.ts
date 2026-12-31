import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { addressedTo, type Family, familyOnRelay, type Phone, recordIn, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { backupOf, restoredPhone } from '../../../test/fixtures/restored-family';
import type { DeviceKey } from '../core';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';

// The parent who manages the family restores on a new phone, and the family's details change again before that phone has made its first copy of the version that lists it (spec 05 §5 "No version goes
// missing"), whole app: the other parent's phone still learns of the new phone, takes both versions and reads what it writes.

/** `held`: the new phone doesn't get to making copies of the newest version. Nor does it make new roots by itself (spec 04 §6), so that the change tested here is the only one. */
const now = vi.hoisted(() => ({ held: false }));
vi.mock('../core/sync/record-fanout', async (load) => { const real = await load<typeof import('../core/sync/record-fanout')>(); return { ...real, stageRecordFanout: (...a: Parameters<typeof real.stageRecordFanout>) => now.held ? Promise.resolve({ kind: 'refused' as const, reason: 'busy' as const }) : real.stageRecordFanout(...a) }; });
vi.mock('./roots-after-restore', async (load) => ({ ...(await load<typeof import('./roots-after-restore')>()), makeOwedRoots: async () => false }));

const open: Family[] = [];
afterEach(async () => { now.held = false; for (const f of open.splice(0)) await f.close(); });

/** Mum has restored, her new phone is listed, and no copy of that version is made yet. `two`: Dad uses a laptop beside his phone. */
async function restored(seed: string, two = false) {
  const f = await familyOnRelay(seed, two ? {} : { oneOfDads: true }); open.push(f);
  const dad = await f.phone('dad'), old = await f.phone('mum'); await f.pass(15); await save(dad, f.dad.pubkey, 1); await save(old, f.mum.pubkey, 2); await f.pass(5);
  const file = await backupOf(f, old), was = version(dad); await old.close(); now.held = true;
  const mum = await restoredPhone(f, 'mum', file); expect(await mum.finish()).not.toBeNull(); await f.until(() => mum.session.snapshot()!.records.at(-1)!.devices[f.mum.pubkey]!.includes(mum.key.pubkey), 20);
  expect([version(mum), version(dad)]).toEqual([was + 1, was]);
  return { f, dad, old, mum, was };
}
const version = (p: { session: Phone['session'] }): number => p.session.snapshot()!.records.at(-1)!.version;
/** The versions of the record sent to this key so far. */
const sent = (f: Family, key: DeviceKey): number[] => [...new Set(f.relay.events.filter((e) => addressedTo(e, key.pubkey)).map((e) => recordIn(e, key)).filter((v) => v !== null))].sort((a, b) => a - b);
/** Settings, Sync: "Open them with My Signet". What it needs takes real time, so the minutes go by in small steps. */
async function press(f: Family, p: { session: Phone['session'] }): Promise<void> { p.session.openMessages(); for (let n = 0; n < 150; n++) { await f.w.clock.advance(200); await setTimeout(20); } }
async function relays(f: Family, p: { session: Phone['session'] }): Promise<void> {
  const head = latestRecordEvent(p.session.snapshot()!)!, ev = await signRecord(fakeSigner({ key: f.sc.fx.people.mum.key, clock: f.w.clock }), nextRecord(head, { storage: { mode: 2, relays: ['wss://relay.example', 'wss://second.example'], media: [] } } as never), f.w.clock.nowSeconds());
  const saved = await p.session.fathom().saveMany([familyFact(ev)]); if (!saved.ok) throw new Error(JSON.stringify(saved));
}
/** Both parents write, and each has what the other wrote. */
async function together({ f, dad, mum }: Awaited<ReturnType<typeof restored>>): Promise<void> {
  now.held = false; await save(mum as never, f.mum.pubkey, 50); await save(dad, f.dad.pubkey, 51);
  await f.until(() => shows(dad, 50) && shows(mum as never, 51), 40); await setTimeout(20);
  expect({ knows: takes(dad, mum.key.pubkey), version: version(dad), hers: shows(dad, 50), his: shows(mum as never, 51), old: [shows(mum as never, 1), shows(mum as never, 2)] }).toEqual({ knows: 'live', version: version(mum), hers: true, his: true, old: [true, true] });
}

describe('the family\'s details change right after the managing parent\'s restore', { timeout: 600_000 }, () => {
  it('a device is removed by hand', async () => {
    const r = await restored('removed by hand'); expect((await removeDevice(r.f, r.mum as never, r.old.key.pubkey)).minutes).not.toBeNull(); expect(version(r.mum)).toBe(r.was + 2); await together(r);
  });
  it('the relays are changed', async () => {
    const r = await restored('other relays'); await relays(r.f, r.mum); expect(version(r.mum)).toBe(r.was + 2); await together(r);
  });
  it('and Dad uses two devices: Mum\'s new phone can\'t tell whether one of them was removed, so both versions go to him alone, and his press brings them in', async () => {
    const r = await restored('uses two', true), { f, dad, was } = r, before = sent(f, dad.key); await relays(f, r.mum); expect(version(r.mum)).toBe(was + 2); now.held = false;
    await f.until(() => sent(f, f.sc.fx.people.dad.key).includes(was + 2), 30); await f.pass(10);
    expect({ phone: sent(f, dad.key), laptop: sent(f, f.dadLaptop).filter((v) => v > was), himself: sent(f, f.sc.fx.people.dad.key).filter((v) => v > was) }).toEqual({ phone: before, laptop: [], himself: [was + 1, was + 2] });
    if (version(dad) === was) await press(f, dad); await f.until(() => version(dad) === was + 2, 60); await together(r);
  });
  it('the relays are changed and the app is closed before it has made any copy', async () => {
    const r = await restored('closed in between'); await relays(r.f, r.mum); await r.mum.close(); await r.f.pass(30); now.held = false; await r.mum.open(); expect(version(r.mum)).toBe(r.was + 2); await together(r);
  });
});

describe('both parents restore on the same day, and the version that lists the one new phone is followed by the one that lists the other before either is copied', { timeout: 900_000 }, () => {
  const lists = (p: { session: Phone['session'] }, device: string): boolean => Object.values(p.session.snapshot()!.records.at(-1)!.devices).flat().includes(device);
  /** Mum's new phone has signed both versions and copied neither. */
  async function both(seed: string, o: { oneOfDads?: true } = {}) {
    const f = await familyOnRelay(seed, o.oneOfDads ? { oneOfDads: true } : {}); open.push(f);
    const oldDad = await f.phone('dad'), old = await f.phone('mum'); await f.pass(15); await save(oldDad, f.dad.pubkey, 1); await save(old, f.mum.pubkey, 2); await f.pass(5);
    const files = { mum: await backupOf(f, old), dad: await backupOf(f, oldDad) }, was = version(old); expect(version(oldDad)).toBe(was); await old.close(); await oldDad.close(); now.held = true;
    const dad = await restoredPhone(f, 'dad', files.dad, 'dad anew'); expect(await dad.finish()).not.toBeNull(); await f.pass(5);
    const mum = await restoredPhone(f, 'mum', files.mum, 'mum anew'); expect(await mum.finish()).not.toBeNull(); await f.until(() => lists(mum, mum.key.pubkey), 20);
    expect([version(mum), lists(mum, dad.key.pubkey)]).toEqual([was + 1, false]);
    mum.session.wantListDevices({ ...mum.w.familyPorts, confirm: async () => true, onError: (e) => void f.errors.push(String(e)) }); await f.until(() => lists(mum, dad.key.pubkey), 150);
    expect({ mum: version(mum), dad: version(dad), phone: sent(f, dad.key), lists: lists(mum, dad.key.pubkey) }).toEqual({ mum: was + 2, dad: was, phone: [], lists: true });
    now.held = false; return { f, mum, dad, was };
  }
  /** Both parents write, and each has what the other wrote, before and now. */
  async function readEachOther({ f, mum, dad }: Awaited<ReturnType<typeof both>>): Promise<void> {
    await save(mum as never, f.mum.pubkey, 50); await save(dad as never, f.dad.pubkey, 51); await f.until(() => shows(dad as never, 50) && shows(mum as never, 51), 60); await setTimeout(20);
    expect({ knows: [takes(dad as never, mum.key.pubkey), takes(mum as never, dad.key.pubkey)], dad: [1, 2, 50, 51].map((n) => shows(dad as never, n)), mum: [1, 2, 50, 51].map((n) => shows(mum as never, n)) }).toEqual({ knows: ['live', 'live'], dad: Array(4).fill(true), mum: Array(4).fill(true) });
  }

  it.each([['Dad has his phone only', true], ['Dad had a laptop too', undefined]] as const)('Dad\'s new phone gets both without a press: %s', async (name, oneOfDads) => {
    const r = await both(name, oneOfDads ? { oneOfDads } : {}), { f, dad, was } = r;
    // With them come the four before the one that first lists her new phone, or as many as there are: that phone can't tell who still lacks them.
    expect(was).toBeLessThanOrEqual(4); await f.until(() => version(dad) === was + 2, 30); await setTimeout(20); expect({ phone: sent(f, dad.key), version: version(dad) }).toEqual({ phone: Array.from({ length: was + 2 }, (_, i) => i + 1), version: was + 2 });
    await readEachOther(r);
  });
});
