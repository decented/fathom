import { afterEach, expect, it, vi } from 'vitest';
import { listDevice } from '../../../test/fakes/family-world';
import { addedByCamera, pressed } from '../../../test/fixtures/added-by-camera';
import { childsPhone } from '../../../test/fixtures/childs-phone';
import { type Family, familyOnRelay, type Phone, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { currentEpochOf, currentRootOf } from './tier-rotation';

// What the other parent's second device, added by camera where the managing parent wrote the children's settings (spec 02 §3), adds in its turn: a phone of a child's, then that parent's next phone. Whole apps
// over a relay.

// The fixture draws every new phone's key from one seed; the second one here has to be a phone of its own.
const seeds = vi.hoisted(() => ({ n: 0 }));
vi.mock('../core/ports', async (real) => { const ports = await real<typeof import('../core/ports')>(); return { ...ports, insecureSeededRng: (seed: string) => ports.insecureSeededRng(seed.startsWith('emptied') ? `${seed} ${++seeds.n}` : seed) }; });

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
const sams = (f: Family, p: Phone) => { const s = p.session.snapshot()!, v = s.records.at(-1)!.vaults.find((x) => x.vaultId === f.sc.fx.vaults.sam.vaultId)!; return { root: currentRootOf(s, v), epoch: currentEpochOf(s, v, v.tiers['own']!) }; };
/** To-do `n` for Sam, saved on this phone now: the epoch it went under. */
async function forSam(f: Family, p: Phone, n: number): Promise<string> {
  const r = await p.session.fathom().save({ vaultOwner: f.sam.pubkey, tierName: 'own', content: { type: 'todo', item: n.toString(16).padStart(32, '0'), op: 'create', set: { title: 'Bag', owner: f.sam.pubkey, deadline: { kind: 'none' } } } });
  if (!r.ok) throw new Error(`not saved: ${JSON.stringify(r)}`); return readFactHeader(r.event.content).epochId;
}

it.each(['nothing', 'the managing parent removed a child\'s device'] as const)('%s before: a child\'s phone added from the new one is live for both parents, and so is that parent\'s next phone, added from the new one', { timeout: 900_000 }, async (before) => {
  const f = await familyOnRelay(`second onward ${before}`, { configured: true }); cleanup.push(() => f.close());
  const mum = await f.phone('mum'), dad = await f.phone('dad'), parents = [mum, dad]; await f.pass(10); const first = sams(f, dad).epoch;
  if (before !== 'nothing') { await removeKidDevice(f, mum, f.kid.pubkey); expect(await f.until(() => parents.every((p) => takes(p, f.kid.pubkey) === 'removed' && sams(f, p).epoch !== first), 90)).toBe(true); }
  await f.pass(10); await save(mum, f.mum.pubkey, 1); await save(dad, f.dad.pubkey, 2); await f.pass(5); const family = sams(f, dad); expect(sams(f, mum)).toEqual(family);
  const p = await addedByCamera(cleanup, f, dad, 'dad', mum); expect(await f.until(() => takes(p, mum.key.pubkey) === 'live' && shows(p, 1) && shows(p, 2), 120)).toBe(true);

  const child = await childsPhone(cleanup, f, p, f.sam.pubkey, 'sam\'s next'); expect(await f.until(() => parents.every((x) => takes(x, child.key.pubkey) === 'live'), 60)).toBe(true);
  await listDevice(f.w, mum.session, f.sam.pubkey, child.key.pubkey);
  expect(await forSam(f, child, 0x911)).toBe(family.epoch); expect(await forSam(f, p, 0x912)).toBe(family.epoch); await forSam(f, mum, 0x913);
  expect(await f.until(() => [mum, dad, p, child].every((x) => [0x911, 0x912, 0x913].every((n) => shows(x, n))), 120)).toBe(true);
  expect([mum, dad, p].map((x) => takes(x, child.key.pubkey))).toEqual(['live', 'live', 'live']);

  // It reads the new phone's facts and notices first (04 §5 "Facts before sending"): pressed too soon, the screen says so and to try again in a few minutes.
  let ready = await pressed(f, p); for (let press = 1; ready?.ready === false && press < 6; press++) { expect(['still-reading', 'not-yet']).toContain(ready.reason); await f.pass(5); ready = await pressed(f, p); }
  expect(ready).toEqual({ ready: true });
  let at = ''; const next = await addedByCamera(cleanup, f, p, 'dad', mum, async (fresh) => { at = await forSam(f, fresh, 0x914); }); expect(next.device).not.toBe(p.device); expect(at).toBe(family.epoch);
  expect(await f.until(() => [mum, child].every((x) => takes(next, x.key.pubkey) === 'live') && [1, 2, 0x911, 0x912, 0x913].every((n) => shows(next, n)), 120)).toBe(true);
  await save(next, f.dad.pubkey, 3); expect(await f.until(() => [mum, dad, p].every((x) => shows(x, 3) && shows(x, 0x914)) && shows(child, 0x914), 120)).toBe(true);
  expect([mum, dad, p, child].map((x) => takes(x, next.device))).toEqual(['live', 'live', 'live', 'live']);
  if (before !== 'nothing') expect([p, next].map((x) => takes(x, f.kid.pubkey))).toEqual(['removed', 'removed']);
  expect([mum, p, next].map((x) => sams(f, x))).toEqual([family, family, family]); expect(f.errors).toEqual([]);
});
