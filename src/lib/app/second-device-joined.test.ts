import { afterEach, expect, it, vi } from 'vitest';
import { addedByCamera, pressed } from '../../../test/fixtures/added-by-camera';
import { childsPhone } from '../../../test/fixtures/childs-phone';
import { addressedTo, type Phone, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { joinedFamily } from '../../../test/fixtures/joined-family';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { currentEpochOf, currentRootOf } from './tier-rotation';

// The other parent's second device by camera (spec 02 §3 "Settings another guardian wrote") in a family that came about in the app: the managing parent added the child, invited the other parent, and that parent
// joined on a phone of their own. The settings are the ones the app wrote, at a member's own times and with the counters it gave them.

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

it.each(['nothing', 'the managing parent removed a child\'s device'] as const)('%s before: the new phone saves for the child at once under the family\'s root and epoch, both parents read it, and it reads both', { timeout: 900_000 }, async (before) => {
  const { f, mum, dad, sam, asked, mumAway, people } = await joinedFamily(cleanup, `second joined ${before}`), parents = [mum, dad];
  const sams = (p: Phone) => { const s = p.session.snapshot()!, v = s.records.at(-1)!.vaults.find((x) => x.pubkey === sam)!; return { root: currentRootOf(s, v), epoch: currentEpochOf(s, v, v.tiers['own']!) }; };
  const forSam = async (p: Phone, n: number): Promise<string> => {
    const r = await p.session.fathom().save({ vaultOwner: sam, tierName: 'own', content: { type: 'todo', item: n.toString(16).padStart(32, '0'), op: 'create', set: { title: 'Bag', owner: sam, deadline: { kind: 'none' } } } });
    if (!r.ok) throw new Error(`not saved: ${JSON.stringify(r)}`); return readFactHeader(r.event.content).epochId;
  };
  const samsSettings = (p: Phone) => [...p.session.snapshot()!.ledger.facts.values()].filter((x) => x.content.type === 'vault.config' && x.content.set?.['vault'] === p.session.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === sam)!.vaultId);
  expect(await f.until(() => takes(dad, mum.key.pubkey) === 'live' && takes(mum, dad.key.pubkey) === 'live', 120)).toBe(true);
  const record = dad.session.snapshot()!.records.at(-1)!; expect([record.managing, record.children.map((c) => c.links.map((l) => l.guardian).sort())]).toEqual([people.mum, [[people.mum, people.dad].sort()]]);
  // Only the managing parent's phone wrote the child's settings, so there is something to write again.
  expect(samsSettings(dad).length).toBeGreaterThan(0); expect(samsSettings(dad).every((x) => x.author === mum.key.pubkey)).toBe(true);
  const first = sams(dad).epoch; let gone = '';
  if (before !== 'nothing') {
    const kid = await childsPhone(cleanup, f, mum, sam, 'sam\'s old one'); gone = kid.key.pubkey;
    expect(await f.until(() => parents.every((p) => takes(p, gone) === 'live' && p.session.snapshot()!.records.at(-1)!.devices[sam]?.includes(gone)), 120)).toBe(true);
    await removeKidDevice(f, mum, gone); expect(await f.until(() => parents.every((p) => takes(p, gone) === 'removed' && sams(p).epoch !== first), 120)).toBe(true);
  }
  await save(mum, people.mum, 1); await save(dad, people.dad, 2); await forSam(mum, 0x921); expect(await f.until(() => parents.every((p) => [1, 2, 0x921].every((n) => shows(p, n))), 120)).toBe(true); await f.pass(10);
  const family = sams(dad); expect(sams(mum)).toEqual(family);

  // Her own app asks her as soon as it hears of the new phone. Her yes comes after the new phone has all it was given: the fixture hands it the newest record there is, and the code names the one before.
  const says = mumAway(); let at = ''; const p = await addedByCamera(cleanup, f, dad, 'dad', mum, async (fresh) => {
    expect(sams(fresh)).toEqual(family); at = await forSam(fresh, 0x922);
    expect(mum.session.snapshot()!.records.at(-1)!.devices[people.dad]).not.toContain(fresh.key.pubkey); says();
    expect(await f.until(() => mum.session.snapshot()!.records.at(-1)!.devices[people.dad]!.includes(fresh.key.pubkey), 60)).toBe(true);
    expect(asked.filter((q) => q.kind === 'list-device').map((q) => 'device' in q && q.device)).toContain(fresh.key.pubkey);
  });
  expect(at).toBe(family.epoch);
  const again = samsSettings(dad).filter((x) => x.author === dad.key.pubkey); expect(again).toHaveLength(1);
  expect(await f.until(() => parents.every((x) => shows(x, 0x922)) && takes(p, mum.key.pubkey) === 'live' && [1, 2, 0x921].every((n) => shows(p, n)), 120)).toBe(true);
  await save(p, people.dad, 3); expect(await f.until(() => parents.every((x) => shows(x, 3)), 60)).toBe(true); expect(parents.map((x) => takes(x, p.key.pubkey))).toEqual(['live', 'live']);
  if (gone) { expect(takes(p, gone)).toBe('removed'); expect(f.relay.events.filter((e) => addressedTo(e, gone) && e.created_at >= p.row.createdAt)).toEqual([]); }
  expect(await pressed(f, dad)).toEqual({ ready: true }); expect(samsSettings(dad).filter((x) => x.author === dad.key.pubkey)).toHaveLength(1);
  expect([mum, dad, p].map(sams)).toEqual([family, family, family]); expect(f.errors).toEqual([]);
});
