import { afterEach, describe, expect, it, vi } from 'vitest';
import { addedByCamera } from '../../../test/fixtures/added-by-camera';
import { familyOnRelay, removeDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { removedAs } from '../ui/shell/removed-line';

// What a removed phone of a parent is told (`removed.again`, spec 15 §1): with Fathom's data deleted from it, it can be used again. Whole apps over a relay: the removed phone has nothing of its own left, their other
// device, which is in use, adds it by camera, and each step of both devices is the app's own.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

type Who = 'mum' | 'dad';
/** That parent's phone is removed by their other device, with entries of both parents before it (1, 2) and after it (3, 4). */
async function removedWhileInUse(who: Who, other: 'laptop' | 'dadLaptop') {
  const f = await familyOnRelay(`emptied ${who}`), partner = who === 'mum' ? 'dad' : 'mum'; cleanup.push(() => f.close());
  const phone = await f.phone(who), rest = await f.phone(partner), by = await f.phone(other); await f.pass(5);
  await save(phone, f[who].pubkey, 1); await save(rest, f[partner].pubkey, 2); expect(await f.until(() => [by, rest].every((p) => shows(p, 1) && shows(p, 2)), 60)).toBe(true);
  expect((await removeDevice(f, by, phone.key.pubkey)).minutes).not.toBeNull();
  expect(await f.until(() => removedAs(phone.session.snapshot(), phone.row) !== null && takes(rest, phone.key.pubkey) === 'removed', 60)).toBe(true); await phone.close();
  await save(by, f[who].pubkey, 3); await save(rest, f[partner].pubkey, 4); await f.pass(60);
  return { f, rest, by, mine: f[who].pubkey, theirs: f[partner].pubkey };
}

describe('a phone of a parent\'s that was removed while another device of theirs is in use', { timeout: 900_000 }, () => {
  it.each([['managing', 'mum', 'laptop'], ['other', 'dad', 'dadLaptop']] as const)('the %s parent\'s: emptied and added again from the one in use, it reads all the family has, and what it writes both parents read', async (_, who, other) => {
    const { f, rest, by, mine, theirs } = await removedWhileInUse(who, other), p = await addedByCamera(cleanup, f, by, who, who === 'mum' ? by : rest), here = p, all = [1, 2, 3, 4];
    expect(removedAs(here.session.snapshot(), here.row)).toBeNull(); await f.until(() => all.every((n) => shows(p, n)), 120);
    expect(all.filter((n) => shows(p, n))).toEqual(all); expect([by, rest].map((x) => takes(x, here.device))).toEqual(['live', 'live']);
    await save(p, mine, 5); await save(rest, theirs, 6); expect(await f.until(() => shows(by, 5) && shows(rest, 5) && shows(p, 6), 120)).toBe(true);
  });
});
