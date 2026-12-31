import { afterEach, describe, expect, it, vi } from 'vitest';
import { addedByCamera, pressed, sams, settings, writesUnder } from '../../../test/fixtures/added-by-camera';
import { addressedTo, familyOnRelay, openMessage, removeDevice, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';

// The other parent's second device by camera (spec 02 §3 "Settings another guardian wrote"), whole apps over a relay. The managing parent's phone wrote the children's settings, which the new phone can't attribute:
// the phone in use writes them once more itself, on the press, and leaves the rest out.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
type Before = 'nothing' | 'dad removed his laptop' | 'mum removed her laptop' | 'dad removed a child\'s device' | 'mum removed a child\'s device' | 'mum removed a child\'s device that dad had set up';

describe('the other parent\'s second device, where the managing parent wrote the children\'s settings', { timeout: 900_000 }, () => {
  it.each<Before>(['nothing', 'dad removed his laptop', 'mum removed her laptop', 'dad removed a child\'s device', 'mum removed a child\'s device', 'mum removed a child\'s device that dad had set up'])('%s before: it saves for a child at once as the family does, and everybody reads everybody after the managing parent\'s yes', async (before) => {
    const dads = before === 'mum removed a child\'s device that dad had set up', f = await familyOnRelay(`second ${before}`, { configured: true, ...(dads ? { samBy: 'dad' as const } : {}) }); cleanup.push(() => f.close());
    const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = f.sc.fx.devices.samPhone.pubkey; await f.pass(10);
    const gone = before === 'nothing' ? null : before === 'dad removed his laptop' ? f.dadLaptop : before === 'mum removed her laptop' ? f.laptop : dads ? f.sc.fx.devices.samPhone : f.kid;
    if (gone === f.dadLaptop) await removeDevice(f, dad, gone.pubkey); else if (gone === f.laptop) await removeDevice(f, mum, gone.pubkey); else if (gone) await removeKidDevice(f, before.startsWith('dad') ? dad : mum, gone.pubkey);
    if (gone) expect(await f.until(() => [mum, dad].every((p) => takes(p, gone.pubkey) === 'removed') && JSON.stringify(sams(f, mum)) === JSON.stringify(sams(f, dad)) && sams(f, dad).root === sams(f, dad).record, 90)).toBe(true);
    await f.pass(10); await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2); await f.pass(5);
    const family = sams(f, dad); let at = '';
    const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => { at = await writesUnder(f, fresh); });
    expect(at).toBe(family.epoch); expect(sams(f, p).root).toBe(family.root);
    // A second press writes nothing.
    const written = settings(dad).length; expect(await pressed(f, dad)).toEqual({ ready: true }); expect(settings(dad)).toHaveLength(written);
    expect(await f.until(() => takes(p, mum.key.pubkey) === 'live' && takes(p, sam) === (dads ? 'removed' : 'live') && shows(p, 1) && shows(p, 2), 120)).toBe(true);
    await save(p, f.dad.pubkey, 3); expect(await f.until(() => shows(mum, 3) && shows(dad, 3), 60)).toBe(true); expect([mum, dad].map((x) => takes(x, p.key.pubkey))).toEqual(['live', 'live']);
    if (gone) { expect(takes(p, gone.pubkey)).toBe('removed'); expect(f.relay.events.filter((e) => addressedTo(e, gone.pubkey) && openMessage(e, gone)?.sender === p.key.pubkey)).toEqual([]); }
    expect(sams(f, p)).toEqual(sams(f, dad)); expect(f.errors).toEqual([]);
  });
});
