import { afterEach, expect, it, vi } from 'vitest';
import { addedByCamera } from '../../../test/fixtures/added-by-camera';
import { type Family, familyOnRelay, type Phone, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { currentEpochOf, currentRootOf } from './tier-rotation';

// The other parent's second device by camera (spec 02 §3 "Settings another guardian wrote") while the managing parent's phone is off for three days, whole apps over a relay: their yes can't come, and what
// they wrote can't be read yet. The new phone saves for the child all along as the family does.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const sams = (f: Family, p: Phone) => { const s = p.session.snapshot()!, v = s.records.at(-1)!.vaults.find((x) => x.vaultId === f.sc.fx.vaults.sam.vaultId)!; return { root: currentRootOf(s, v), epoch: currentEpochOf(s, v, v.tiers['own']!) }; };
/** To-do `n` for Sam, saved on this phone now: the epoch it went under. */
async function forSam(f: Family, p: Phone, n: number): Promise<string> {
  const r = await p.session.fathom().save({ vaultOwner: f.sam.pubkey, tierName: 'own', content: { type: 'todo', item: n.toString(16).padStart(32, '0'), op: 'create', set: { title: 'Bag', owner: f.sam.pubkey, deadline: { kind: 'none' } } } });
  if (!r.ok) throw new Error(`not saved: ${JSON.stringify(r)}`); return readFactHeader(r.event.content).epochId;
}

it('added after the managing parent removed a child\'s device and switched their phone off: it saves for the child under the new key at once and on the third day, and everybody reads everybody once that phone is back', { timeout: 900_000 }, async () => {
  const f = await familyOnRelay('second away', { configured: true }); cleanup.push(() => f.close());
  const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(10); const first = sams(f, dad).epoch;
  await removeKidDevice(f, mum, f.kid.pubkey);
  expect(await f.until(() => [mum, dad].every((p) => takes(p, f.kid.pubkey) === 'removed' && sams(f, p).epoch !== first), 90)).toBe(true); expect(sams(f, mum)).toEqual(sams(f, dad));
  await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2); expect(await f.until(() => shows(dad, 1) && shows(mum, 2), 60)).toBe(true); await f.pass(10);
  const family = sams(f, dad), under: string[] = []; await mum.close();
  const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => {
    under.push(await forSam(f, fresh, 0x901)); await f.pass(60); under.push(await forSam(f, fresh, 0x902));
    for (let hour = 0; hour < 72; hour++) await f.w.clock.advance(3_600_000);
    await f.pass(10); under.push(await forSam(f, fresh, 0x903)); await save(fresh, f.dad.pubkey, 3); await f.pass(10);
    // Without the managing parent it is on no list, and knows nothing of what they wrote.
    expect(takes(fresh, mum.key.pubkey)).toBe('unknown'); expect(shows(fresh, 1)).toBe(false); expect(sams(f, fresh)).toEqual(family);
    await mum.open(); await f.pass(5);
  });
  expect(under).toEqual([family.epoch, family.epoch, family.epoch]);
  expect(await f.until(() => takes(p, mum.key.pubkey) === 'live' && takes(p, f.kid.pubkey) === 'removed' && shows(p, 1) && shows(p, 2), 120)).toBe(true);
  expect(await f.until(() => [mum, dad].every((x) => [3, 0x901, 0x902, 0x903].every((n) => shows(x, n))) && [0x901, 0x902, 0x903].every((n) => shows(sam, n)), 120)).toBe(true);
  expect([mum, dad, sam].map((x) => takes(x, p.key.pubkey))).toEqual(['live', 'live', 'live']); expect([mum, dad, p].map((x) => sams(f, x))).toEqual([family, family, family]); expect(f.errors).toEqual([]);
});
