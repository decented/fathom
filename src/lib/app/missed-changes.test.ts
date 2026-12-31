import { afterEach, describe, expect, it } from 'vitest';
import { addressedTo, type Family, familyOnRelay, type Phone, recordIn, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';

// A phone that was off, or whose copies couldn't be sent, while the family record changed several times (spec 05 §5), whole app: nothing here is an attack, just an ordinary family.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const versionOf = (p: Phone): number => p.session.snapshot()!.records.at(-1)!.version;
const recordsTo = (f: Family, p: Phone): number[] => f.relay.events.filter((e) => addressedTo(e, p.key.pubkey)).flatMap((e) => recordIn(e, p.key) ?? []).sort((a, b) => a - b);
const yes = (f: Family, p: Phone): void => void p.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never);

describe('the other parent\'s phone, off while the family record changed three times', { timeout: 900_000 }, () => {
  it.each(['all sent as they came', 'the first two not sent before the third came'] as const)('takes in every version and all keys once it is on again, and both read each other: %s', async (how) => {
    const f = await familyOnRelay(`three ${how}`, { unlisted: 'sam' }); open.push(f);
    const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20); const start = versionOf(mum);
    await dad.close(); await f.pass(5);
    // What is for Dad's phone, or for Dad himself, can't be sent for a while; all else goes out.
    if (how !== 'all sent as they came') f.relay.away.for = (e) => addressedTo(e, dad.key.pubkey) || addressedTo(e, f.dad.pubkey);
    for (const d of [f.laptop, f.tablet]) { expect((await removeDevice(f, mum, d.pubkey, 240)).minutes).not.toBeNull(); await f.pass(5); }
    yes(f, mum); expect(await f.until(() => versionOf(mum) >= start + 3)).toBe(true);
    f.relay.away.for = null; await save(mum, f.mum.pubkey, 1); await f.pass(20);
    expect(await f.until(() => new Set(recordsTo(f, dad).filter((v) => v > start)).size === versionOf(mum) - start)).toBe(true);
    await dad.open(); await save(dad, f.dad.pubkey, 2);
    expect(await f.until(() => versionOf(dad) === versionOf(mum) && shows(dad, 1) && shows(mum, 2))).toBe(true);
    const taken = () => [takes(dad, f.laptop.pubkey), takes(dad, f.tablet.pubkey), takes(dad, mum.key.pubkey)];
    await f.until(() => taken()[0] === 'removed' && taken()[1] === 'removed'); expect(taken()).toEqual(['removed', 'removed', 'live']);
  });
});
