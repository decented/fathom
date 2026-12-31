import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DeviceKey, epochId, newDeviceKey, tierKey } from '../core';
import { buildRootHello } from '../core/keys/root-lock';
import { insecureSeededRng } from '../core/ports';
import { addedBy, addressedTo, type Family, familyOnRelay, keyMessage, openMessage, opensWith, OTHER_KEY, type Phone, recordIn, removeDevice, rootIn, save, shows, takes } from '../../../test/fixtures/family-on-relay';

// Only a device the family record lists gets keys, or has its own taken in (spec 04 §5), whole app.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const rootsTo = (f: Family, k: DeviceKey): string[] => f.relay.events.filter((e) => addressedTo(e, k.pubkey)).flatMap((e) => rootIn(e, k)).sort();
const sentTo = (f: Family, device: string): number => f.relay.events.filter((e) => addressedTo(e, device)).length;

/** What is asked on `p`, answered with yes. */
const says = (f: Family, p: Phone): string[] => {
  const asked: string[] = [];
  p.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async (r: { kind: string; device?: string }) => { asked.push(`${r.kind} ${r.device}`); return true; } } as never);
  return asked;
};

describe('a second device that only a removed one had added', { timeout: 600_000 }, () => {
  it('stays bound, unlisted, and gets no key from anyone, nor is one of its own taken in, also after the app is opened again', async () => {
    const f = await familyOnRelay('second'); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), v = f.sc.fx.vaults.dad, tier = v.tiers.family!, first = epochId(1, v.root), second = newDeviceKey(insecureSeededRng('second device'));
    await f.pass(20);
    for (const e of addedBy(f, f.dadLaptop, second, first, tierKey(v.root, first, tier)).events) f.relay.publish(e);
    await f.until(() => takes(mum, second.pubkey) === 'live' && takes(dad, second.pubkey) === 'live');
    expect((await removeDevice(f, dad, f.dadLaptop.pubkey)).minutes).not.toBeNull();
    await f.until(() => takes(mum, f.dadLaptop.pubkey) === 'removed'); await f.pass(10); // what she writes before her own keys have moved on still lies under the old ones
    const check = async (p: Phone, n: number): Promise<void> => {
      const hers = await save(mum, f.mum.pubkey, n), his = await save(dad, f.dad.pubkey, n + 1);
      f.relay.publish(keyMessage({ from: second, to: p.key.pubkey, binding: p.session.snapshot()!.ledger.devices.get(p.key.pubkey)!.bindingFactId, vaultId: v.vaultId, tier, keys: { [first]: Buffer.from(tierKey(v.root, first, tier)).toString('hex'), [epochId(7, v.root)]: OTHER_KEY }, at: f.w.clock.nowSeconds() }));
      expect(await f.until(() => shows(mum, n + 1) && shows(dad, n)), 'the parents read each other').toBe(true); await f.pass(20);
      const record = p.session.snapshot()!.records.at(-1)!;
      expect({ taken: takes(p, second.pubkey), listed: Object.values(record.devices).flat().includes(second.pubkey), sent: sentTo(f, second.pubkey), roots: rootsTo(f, second), key: p.session.snapshot()!.model !== null && await p.session.withHost(async (h) => h.fathom().canReadEpoch(tier, epochId(7, v.root))) })
        .toEqual({ taken: 'live', listed: false, sent: 0, roots: [], key: false });
      expect({ hers: opensWith(f, hers, [second, f.dadLaptop], ['dad']), his: opensWith(f, his, [second, f.dadLaptop], ['dad']) }).toEqual({ hers: false, his: false });
    };
    await check(mum, 1);
    await mum.close(); await dad.close(); await mum.open(); await dad.open(); await f.pass(20);
    await check(mum, 3);
  });
});

describe('a parent\'s own new device', { timeout: 600_000 }, () => {
  it('gets the other parent\'s keys once the managing parent has said yes to it, and not before', async () => {
    const f = await familyOnRelay('added'); open.push(f);
    const mum = await f.phone('mum'), v = f.sc.fx.vaults.dad, first = epochId(1, v.root), fresh = newDeviceKey(insecureSeededRng('fresh device'));
    await f.pass(10);
    for (const e of addedBy(f, f.dadLaptop, fresh, first, tierKey(v.root, first, v.tiers.family!)).events) f.relay.publish(e);
    await f.until(() => takes(mum, fresh.pubkey) === 'live'); await f.pass(20);
    expect(sentTo(f, fresh.pubkey)).toBe(0);
    mum.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never);
    expect(await f.until(() => sentTo(f, fresh.pubkey) > 0)).toBe(true);
    const hers = await save(mum, f.mum.pubkey, 1); await f.pass(20);
    expect(opensWith(f, hers, [fresh], ['dad'])).toBe(true);
  });
});

describe('a new root that a parent\'s own new device made', { timeout: 600_000 }, () => {
  it.each([['listed after a yes to the device, with nothing more asked', true], ['not listed after a no, and its message isn\'t opened again; after a later yes it is listed', false]] as const)('is %s; until then the record stays as it is', async (_name, yes) => {
    const f = await familyOnRelay('new root asked for'); open.push(f);
    const mum = await f.phone('mum'), v = f.sc.fx.vaults.dad, first = epochId(1, v.root), fresh = newDeviceKey(insecureSeededRng('fresh device')), rng = insecureSeededRng('its hello');
    await f.pass(10);
    for (const e of addedBy(f, f.dadLaptop, fresh, first, tierKey(v.root, first, v.tiers.family!)).events) f.relay.publish(e);
    await f.until(() => takes(mum, fresh.pubkey) === 'live');
    const hello = buildRootHello({ device: fresh, recipient: f.mum.pubkey, vaultId: v.vaultId, rootFp: 'ab'.repeat(32), n: 2, rng, clock: f.w.clock }), opened = vi.spyOn(mum.session.fathom(), 'openIdentityWrap');
    const times = (): number => opened.mock.calls.filter(([wire]) => String(wire).includes(hello.id)).length, root = () => mum.session.snapshot()!.records.at(-1)!.vaults.find((x) => x.vaultId === v.vaultId)!.rootFp, old = root();
    f.relay.publish(hello);
    expect(await f.until(() => times() > 0), 'read').toBe(true); await f.pass(10);
    expect(root()).toBe(old);
    const asked: string[] = [];
    mum.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async (r: { kind: string }) => { asked.push(r.kind); return yes; } } as never);
    expect(await f.until(() => asked.length > 0)).toBe(true);
    if (yes) { expect(await f.until(() => root() === 'ab'.repeat(32))).toBe(true); expect(asked).toEqual(['list-device']); return; }
    await f.pass(60); // its last try, and the no is known by then
    const before = times(), version = mum.session.snapshot()!.records.at(-1)!.version;
    expect((await removeDevice(f, mum, f.laptop.pubkey)).minutes).not.toBeNull(); await f.pass(60);
    expect(mum.session.snapshot()!.records.at(-1)!.version).toBeGreaterThan(version);
    expect(root()).toBe(old); expect(times()).toBe(before); expect(asked).toEqual(['list-device']);
    // Asked about the device again once the app was closed; this time she says yes. The root it had asked for is then listed with nothing sent again, and its message is done with.
    const sent = f.relay.events.filter((e) => e.id === hello.id).length; await mum.close(); await mum.open();
    const again = vi.spyOn(mum.session.fathom(), 'openIdentityWrap'), later = says(f, mum);
    expect(await f.until(() => root() === 'ab'.repeat(32))).toBe(true); await f.pass(30);
    const openings = (): number => again.mock.calls.filter(([wire]) => String(wire).includes(hello.id)).length, settled = openings(); await f.pass(60);
    expect({ later, opened: settled > 0, since: openings() - settled, sent: f.relay.events.filter((e) => e.id === hello.id).length }).toEqual({ later: [`list-device ${fresh.pubkey}`], opened: true, since: 0, sent });
  });
});

describe('a parent\'s own new device, while another of theirs is removed', { timeout: 600_000 }, () => {
  it('gets the new roots of the parent\'s and the children\'s vaults once the managing parent has said yes to it, and not before', async () => {
    const f = await familyOnRelay('new roots'); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), v = f.sc.fx.vaults, first = epochId(1, v.dad.root), fresh = newDeviceKey(insecureSeededRng('fresh device'));
    await f.pass(10);
    // Dad's old laptop adds his new phone, and is then removed.
    for (const e of addedBy(f, f.dadLaptop, fresh, first, tierKey(v.dad.root, first, v.dad.tiers.family!)).events) f.relay.publish(e);
    await f.until(() => takes(mum, fresh.pubkey) === 'live' && takes(dad, fresh.pubkey) === 'live');
    expect((await removeDevice(f, dad, f.dadLaptop.pubkey)).minutes).not.toBeNull(); await f.pass(20);
    expect(rootsTo(f, fresh)).toEqual([]);
    mum.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never);
    await f.until(() => rootsTo(f, fresh).length >= 3);
    expect(rootsTo(f, fresh)).toEqual([v.dad, v.sam, v.ada].map((x) => x.vaultId).sort());
  });
});

// Whoever manages the family says yes to their own device themselves, on whichever of theirs is at hand, the new one too: nobody else is waited for.
describe('a new device of the parent who manages the family', { timeout: 600_000 }, () => {
  const listed = (p: Phone, person: string): readonly string[] => p.session.snapshot()!.records.at(-1)!.devices[person] ?? [];
  it('removes the only two the record lists, with nobody else there, and is then listed by itself', async () => {
    const f = await familyOnRelay('alone', { unlisted: 'tablet' }); open.push(f);
    const tablet = await f.phone('tablet'); await f.pass(20);
    expect(listed(tablet, f.mum.pubkey)).not.toContain(f.tablet.pubkey);
    for (const d of [f.sc.fx.devices.mumPhone, f.laptop]) { expect((await removeDevice(f, tablet, d.pubkey)).minutes).not.toBeNull(); await f.pass(10); }
    const asked = says(f, tablet);
    expect(await f.until(() => listed(tablet, f.mum.pubkey).includes(f.tablet.pubkey))).toBe(true);
    expect(asked).toEqual([`list-device ${f.tablet.pubkey}`]);
  });
  it('is listed by itself, and reads everything, when the phone that made the new keys is off for good', async () => {
    const f = await familyOnRelay('off for good', { unlisted: 'tablet' }); open.push(f);
    const mum = await f.phone('mum'), tablet = await f.phone('tablet'); await f.pass(20);
    expect((await removeDevice(f, mum, f.laptop.pubkey)).minutes).not.toBeNull(); await f.pass(10);
    expect(rootsTo(f, f.tablet)).toEqual([]);
    await save(mum, f.mum.pubkey, 1); await f.pass(10); await mum.close();
    says(f, tablet);
    expect(await f.until(() => listed(tablet, f.mum.pubkey).includes(f.tablet.pubkey) && shows(tablet, 1))).toBe(true);
  });
});

describe('a child\'s own new device', { timeout: 600_000 }, () => {
  const keysTo = (f: Family, p: Phone): number => f.relay.events.filter((e) => addressedTo(e, p.key.pubkey) && openMessage(e, p.key) !== null).length;
  const recordsTo = (f: Family, p: Phone): number[] => f.relay.events.filter((e) => addressedTo(e, p.key.pubkey)).flatMap((e) => recordIn(e, p.key) ?? []);
  const versionOf = (p: Phone): number => p.session.snapshot()!.records.at(-1)!.version;
  it('is sent a parent\'s keys once the managing parent has said yes to it, and not before, and reads on when they move', async () => {
    const f = await familyOnRelay('child device', { unlisted: 'sam' }); open.push(f);
    const mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(20);
    expect(keysTo(f, sam)).toBe(0);
    const asked = says(f, mum);
    expect(await f.until(() => keysTo(f, sam) > 0)).toBe(true); expect(asked).toEqual([`list-device ${sam.key.pubkey}`]);
    expect(await f.until(() => versionOf(sam) === versionOf(mum))).toBe(true);
    expect((await removeDevice(f, mum, f.laptop.pubkey)).minutes).not.toBeNull(); await f.pass(10);
    await save(mum, f.mum.pubkey, 1);
    expect(await f.until(() => shows(sam, 1))).toBe(true);
  });
  // Copies of the family record go to listed devices only. Once listed, a device gets every version since its set-up: what comes after one it lacks would wait for it for good.
  /** `days`: how long the yes takes after the change; the phones stay open. */
  const changedBefore = async (days = 0) => {
    const f = await familyOnRelay('child device later', { unlisted: 'sam' }); open.push(f);
    const mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(20); const start = versionOf(mum);
    const done = (await removeDevice(f, mum, f.laptop.pubkey)).minutes, between = versionOf(mum); await f.pass(10);
    for (let hour = 0; hour < days * 24; hour++) { await f.w.clock.advance(3_600_000); for (let k = 0; k < 100; k++) await setImmediate(); }
    await f.pass(days > 0 ? 10 : 0);
    says(f, mum); await f.until(() => versionOf(mum) > between && recordsTo(f, sam).includes(versionOf(mum))); await save(mum, f.mum.pubkey, 1); await f.pass(20);
    return { f, mum, sam, start, done, between };
  };
  it.each([['before the yes', 0], ['and the yes came five days after its set-up', 5]] as const)('when the record changed %s, is sent every version once, the one between too, and then reads what a parent writes', async (_name, days) => {
    const { f, mum, sam, start, done, between } = await changedBefore(days);
    expect(done).not.toBeNull(); expect(between).toBe(start + 1); expect(versionOf(mum)).toBe(start + 2);
    expect(recordsTo(f, sam).sort((a, b) => a - b)).toEqual(Array.from({ length: start + 2 }, (_, i) => i + 1));
    expect(keysTo(f, sam)).toBeGreaterThan(0);
    expect(await f.until(() => shows(sam, 1))).toBe(true);
  });
});

describe('a family at work', { timeout: 600_000 }, () => {
  it('two devices for each parent and a child, all writing at once while one more is removed: everybody reads everything', async () => {
    const f = await familyOnRelay('at once'); open.push(f);
    const on = [await f.phone('mum'), await f.phone('tablet'), await f.phone('dad'), await f.phone('dadLaptop'), await f.phone('sam')], owners = [f.mum, f.mum, f.dad, f.dad];
    await f.pass(20);
    const write = async (from: number): Promise<void> => { await Promise.all(owners.map((p, i) => save(on[i]!, p.pubkey, from + i))); };
    const removed = removeDevice(f, on[0]!, f.laptop.pubkey), before = write(1);
    await Promise.all([removed, before]); await write(11);
    const all = [1, 2, 3, 4, 11, 12, 13, 14], missing = () => on.flatMap((p) => all.filter((n) => !shows(p, n)).map((n) => `${p.name} lacks ${n}`));
    await f.until(() => missing().length === 0);
    expect(missing()).toEqual([]);
    expect((await removed).minutes).not.toBeNull();
  });
  it('a removal while My Signet doesn\'t answer for three days: the keys move on, it isn\'t finished, and finishes by itself when it answers', async () => {
    const f = await familyOnRelay('asleep'); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
    const run = removeDevice(f, mum, f.laptop.pubkey, 1); mum.signer.asleep(); const first = await run;
    expect(first.minutes).toBeNull();
    for (let day = 0; day < 3; day++) { await f.w.clock.advance(24 * 60 * 60_000); await f.pass(5); }
    mum.signer.wake(); mum.session.retry();
    expect(await f.until(() => takes(dad, f.laptop.pubkey) === 'removed')).toBe(true);
    await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2);
    expect(await f.until(() => shows(dad, 1) && shows(mum, 2))).toBe(true);
  });
});
