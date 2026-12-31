import { afterEach, describe, expect, it, vi } from 'vitest';
import { addedByCamera, sams, writesUnder } from '../../../test/fixtures/added-by-camera';
import { addressedTo, familyOnRelay, openMessage, removeDevice, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';

// The managing parent's second device by camera (spec 02 §3 "Settings another guardian wrote"), after the other parent removed a device and so wrote the children's settings last. Whole apps over a relay.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

describe('the managing parent\'s second device, where the other parent wrote the children\'s settings last', { timeout: 900_000 }, () => {
  it.each(['his laptop', 'a child\'s device'] as const)('after he removed %s: it saves for a child at once as the family does, and everybody reads everybody', async (what) => {
    const f = await familyOnRelay(`second managing ${what}`, { configured: true }); cleanup.push(() => f.close()); const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(10);
    const gone = what === 'his laptop' ? f.dadLaptop : f.kid; if (gone === f.kid) await removeKidDevice(f, dad, gone.pubkey); else await removeDevice(f, dad, gone.pubkey);
    expect(await f.until(() => [mum, dad].every((p) => takes(p, gone.pubkey) === 'removed') && JSON.stringify(sams(f, mum)) === JSON.stringify(sams(f, dad)) && sams(f, mum).root === sams(f, mum).record, 90)).toBe(true);
    await f.pass(10); await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2); await f.pass(5); const family = sams(f, mum); let at = '';
    const p = await addedByCamera(cleanup, f, mum, 'mum', mum, async (fresh) => { at = await writesUnder(f, fresh); }); expect(at).toBe(family.epoch); expect(sams(f, p).root).toBe(family.root);
    expect(await f.until(() => takes(p, dad.key.pubkey) === 'live' && takes(p, gone.pubkey) === 'removed' && shows(p, 1) && shows(p, 2), 120)).toBe(true);
    await save(p, f.mum.pubkey, 3); expect(await f.until(() => shows(mum, 3) && shows(dad, 3), 60)).toBe(true); expect([mum, dad].map((x) => takes(x, p.key.pubkey))).toEqual(['live', 'live']);
    expect(f.relay.events.filter((e) => addressedTo(e, gone.pubkey) && openMessage(e, gone)?.sender === p.key.pubkey)).toEqual([]); expect(sams(f, p)).toEqual(sams(f, mum)); expect(f.errors).toEqual([]);
  });
});
