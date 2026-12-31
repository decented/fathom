import { afterEach, describe, expect, it } from 'vitest';
import { removedAs } from '../ui/shell/removed-line';
import { waitsFor } from '../ui/shell/waits-line';
import { type Family, familyOnRelay, type Phone, removeDevice, removeKidDevice, save, shows } from '../../../test/fixtures/family-on-relay';

// Whole app: a new device says that it waits for the managing parent's yes, until the record lists it (spec 15 §1, 04 §5).

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

const line = (p: Phone, person: string) => waitsFor(p.session.snapshot(), { person, device: p.key.pubkey });
/** What `p` asks about a new device, answered with yes. */
const saysYes = (f: Family, p: Phone): void => { p.session.wantListDevices({ clock: f.w.clock, onError: (e: unknown) => void f.errors.push(String(e)), confirm: async () => true } as never); };

describe('a new device that waits for a yes', { timeout: 900_000 }, () => {
  it.each([
    ['a child\'s second device', 'sam', 'sam'],
    ['the second device of the parent who doesn\'t manage', 'dadLaptop', 'dad'],
  ] as const)('%s says so until the yes, and then shows what was written meanwhile', async (_name, name, who) => {
    const f = await familyOnRelay(`waits ${name}`, { unlisted: name }); open.push(f);
    const mum = await f.phone('mum'), fresh = await f.phone(name), person = f[who].pubkey;
    await f.pass(20);
    expect([line(fresh, person), line(mum, f.mum.pubkey)]).toEqual([{ by: 'Mum' }, null]);
    // Mum's keys move on, so what she writes next can't be read on a device that isn't sent the new ones.
    expect((await removeDevice(f, mum, f.laptop.pubkey)).minutes).not.toBeNull(); await f.pass(10);
    await save(mum, f.mum.pubkey, 1); await f.pass(20);
    expect([shows(fresh, 1), line(fresh, person)]).toEqual([false, { by: 'Mum' }]);
    saysYes(f, mum);
    expect(await f.until(() => line(fresh, person) === null && shows(fresh, 1))).toBe(true);
  });
  it('a child\'s device that is removed while it waits says that instead, and no longer this', async () => {
    const f = await familyOnRelay('waits removed', { unlisted: 'sam' }); open.push(f);
    const mum = await f.phone('mum'), sam = await f.phone('sam'); await f.pass(20);
    expect(line(sam, f.sam.pubkey)).toEqual({ by: 'Mum' });
    await removeKidDevice(f, mum, sam.key.pubkey);
    const removed = () => removedAs(sam.session.snapshot(), { device: sam.key.pubkey, role: 'child' });
    expect(await f.until(() => removed() !== null)).toBe(true);
    expect([removed(), line(sam, f.sam.pubkey)]).toEqual(['child', null]);
  });
  it('a first phone and a listed device never say it, from the moment they open', async () => {
    const f = await familyOnRelay('waits never'); open.push(f);
    const phones = [[await f.phone('mum'), f.mum.pubkey], [await f.phone('dad'), f.dad.pubkey], [await f.phone('sam'), f.sam.pubkey], [await f.phone('dadLaptop'), f.dad.pubkey]] as const;
    const seen: unknown[] = [];
    f.each.do = () => void seen.push(...phones.map(([p, person]) => line(p, person)));
    await f.pass(20);
    expect([seen.length, seen.filter((x) => x !== null)]).toEqual([80, []]);
  });
});
