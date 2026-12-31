import { afterEach, describe, expect, it, vi } from 'vitest';
import { addedByCamera, sams } from '../../../test/fixtures/added-by-camera';
import { EVENT, familyOnRelay, type Phone, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';

// A second device of a parent who has changed an event in the other parent's calendar before the newest settings of theirs (spec 02 §3 "Settings another guardian wrote"): the new phone never gets that entry
// with its packet, and it mustn't stop the code. Whole apps over a relay.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const event = (p: Phone): unknown => [...p.session.snapshot()!.model.items.values()].find((x) => x.item === EVENT)?.result.state?.fields['summary'];

describe('a second device by camera, after a change to an event in the other parent\'s calendar', { timeout: 900_000 }, () => {
  it.each(['dad', 'mum'] as const)('%s\'s: the code comes, the new phone reads what both parents wrote, the event too, and both read it', async (who) => {
    const other = who === 'dad' ? 'mum' as const : 'dad' as const, f = await familyOnRelay(`second calendar ${who}`, { configured: true, calendar: other }); cleanup.push(() => f.close());
    const mum = await f.phone('mum'), dad = await f.phone('dad'), by = who === 'dad' ? dad : mum, theirs = who === 'dad' ? mum : dad; await f.pass(10);
    const changed = await by.session.fathom().save({ vaultOwner: f[other].pubkey, tierName: 'audience', tierId: f.sc.fx.vaults[other].tiers.audience!, content: { type: 'cal.event', item: EVENT, op: 'edit', set: { summary: 'Swimming, bring a towel' } } } as never);
    expect(changed.ok).toBe(true); expect(await f.until(() => event(theirs) === 'Swimming, bring a towel', 60)).toBe(true);
    // Mum's settings come after it because she removes a child's device; Dad's because he writes hers once more on the press.
    if (who === 'mum') { await removeKidDevice(f, mum, f.kid.pubkey); expect(await f.until(() => takes(dad, f.kid.pubkey) === 'removed' && sams(f, mum).epoch === sams(f, dad).epoch, 90)).toBe(true); }
    await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2); await f.pass(5);
    const p = await addedByCamera(cleanup, f, by, who, mum); expect(sams(f, p)).toEqual(sams(f, by));
    expect(await f.until(() => shows(p, 1) && shows(p, 2) && event(p) === 'Swimming, bring a towel' && takes(p, theirs.key.pubkey) === 'live', 120)).toBe(true);
    await save(p, f[who].pubkey, 3); expect(await f.until(() => shows(mum, 3) && shows(dad, 3), 60)).toBe(true); expect([mum, dad].map((x) => takes(x, p.key.pubkey))).toEqual(['live', 'live']);
    expect(f.errors).toEqual([]);
  });
});
