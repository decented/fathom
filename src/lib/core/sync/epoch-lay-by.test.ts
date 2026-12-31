import { afterEach, describe, expect, it, vi } from 'vitest';
import { AT, eventRow, keyPhone, type KeyPhone, keyWrap, putKeys, putRoot, rightKeys } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { provedRemoved, removedHere } from '../bindings/signer-only';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { HELD_PER_DEVICE, NO_BRINGERS, readBringers, rootsHeldName } from '../keys/epoch-bringers';
import { epochId } from '../keys/vault';
import { insecureSeededRng } from '../ports';
import { giveWayRule } from './device-epoch-give-way';

// Laying by (spec 04 §5): keys and roots from a device removed here are neither read nor refused for good. They are named, and offered again when that device's standing changes.

const trials = vi.hoisted(() => ({ count: 0 }));
vi.mock('./epoch-trial', async (load) => {
  const actual = await load<typeof import('./epoch-trial')>();
  return { ...actual, buildEpochTrial: (args: Parameters<typeof actual.buildEpochTrial>[0]) => { trials.count++; return actual.buildEpochTrial(args); } };
});
const TABLET = newDeviceKey(insecureSeededRng('lay tablet')), LAPTOP = newDeviceKey(insecureSeededRng('lay laptop')), LATE = newDeviceKey(insecureSeededRng('lay late'));
let phone: KeyPhone | null = null;
afterEach(async () => { await phone?.close(); phone = null; });

/** Dad's phone, which reads Mum's `family` tier. Her tablet removes her laptop, and is removed itself later from before that, so the laptop counts again. */
async function dads(listed = [TABLET, LAPTOP, LATE]) {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumLaptop: { key: LAPTOP, owner: 'mum' }, mumLate: { key: LATE, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', ...listed); s.bindChild('mumPhone', TABLET); s.bindChild('mumPhone', LAPTOP); s.batch('mumPhone');
  const before = [...s.events], { mum, dad, sam } = s.fx.vaults, tier = mum.tiers.family!, device = s.fx.devices.dadPhone;
  const byTablet = s.removeByDevice(TABLET, LAPTOP, '0'), batch = s.batch(TABLET), back = s.removeByIdentity('mumPhone', TABLET, 'mum', '0');
  phone = await keyPhone({ s, device, person: s.fx.people.dad.pubkey, events: before, keys: async (keys) => { await putRoot(keys, dad); await putKeys(keys, tier, rightKeys(mum.root, tier, 1)); } });
  const binding = phone.binding(), p = phone;
  return { s, p, tier, sam, e: (n: number) => epochId(n, mum.root), k: (...n: number[]) => rightKeys(mum.root, tier, ...n),
    gone: async () => { await p.core().receive([byTablet, batch]); expect(p.takes(LAPTOP)).toBe('removed'); },
    counts: async () => { await p.core().receive([back]); expect(p.takes(LAPTOP)).toBe('live'); },
    wrap: (by: DeviceKey, epochs: Record<string, string>) => keyWrap({ by, to: device.pubkey, binding, vault: mum.vaultId, tier, epochs }),
    root: (by: DeviceKey) => keyWrap({ by, to: device.pubkey, binding, vault: sam.vaultId, root: sam.root }) };
}
const offered = async (p: KeyPhone): Promise<string[]> => (await p.core().heldKeyMessages()).map(({ wire }) => wire);

describe('laying by', () => {
  it('a removed device\'s keys are named without a trial, and taken in once it counts again', async () => {
    const h = await dads(), wire = h.wrap(LAPTOP, h.k(1, 2)); await h.gone();
    trials.count = 0; expect(await h.p.offer(wire)).toBe('held sender-removed'); expect(trials.count).toBe(0);
    expect((await h.p.bringers(h.tier)).held).toEqual([{ id: (JSON.parse(wire) as { id: string }).id, device: LAPTOP.pubkey, beside: false }]);
    // It is waited for by nobody: no screen says so, and it isn't offered.
    expect([await h.p.core().heldKeyDevices(), await offered(h.p), await h.p.set(h.tier)]).toEqual([[], [], {}]);
    await h.p.reopen(); await h.counts(); expect(await offered(h.p)).toEqual([wire]); expect(await h.p.offer(wire)).toBe('accepted');
    expect((await h.p.set(h.tier))[h.e(2)]).toBe(h.k(2)[h.e(2)]); expect((await h.p.bringers(h.tier)).held).toEqual([]);
  });
  it('also where the record doesn\'t list it any more', async () => {
    const h = await dads([TABLET, LATE]), wire = h.wrap(LAPTOP, h.k(1, 2)); await h.gone();
    expect(await h.p.offer(wire)).toBe('held sender-removed'); expect((await h.p.bringers(h.tier)).held.map(({ device }) => device)).toEqual([LAPTOP.pubkey]);
  });
  it('a removed device\'s root likewise', async () => {
    const h = await dads(), wire = h.root(LAPTOP); await h.gone(); await h.p.store.commit({ events: { put: [eventRow(JSON.parse(wire) as never, AT)] } });
    expect(await h.p.core().acceptDeviceRootEnvelope(wire)).toEqual({ ok: false, reason: 'sender-not-a-root-holder' }); expect(await offered(h.p)).toEqual([]);
    await h.p.reopen(); await h.counts(); expect(await offered(h.p)).toEqual([wire]);
    expect(await h.p.core().acceptDeviceRootEnvelope(wire)).toMatchObject({ ok: true }); expect(await offered(h.p)).toEqual([]); expect(await h.p.keys.get(rootsHeldName(h.sam.vaultId))).toBeNull();
  });
  it('a listed device\'s, whose binding can\'t be read here, are tried and then named; a stranger\'s are not', async () => {
    const h = await dads(), wire = h.wrap(LATE, h.k(1, 2)), root = h.root(LATE), stranger = newDeviceKey(insecureSeededRng('lay stranger')), strange = h.root(stranger);
    await h.p.store.commit({ events: { put: [root, strange].map((w) => eventRow(JSON.parse(w) as never, AT)) } });
    expect(await h.p.offer(wire)).toBe('held missing-proof'); for (const w of [root, strange]) expect(await h.p.core().acceptDeviceRootEnvelope(w)).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    await h.p.reopen(); expect((await offered(h.p)).sort()).toEqual([wire, root].sort());
    await h.p.core().receive([h.s.bindChild('mumPhone', LATE), h.s.batch('mumPhone')]); expect(h.p.takes(LATE)).toBe('live');
    expect(await h.p.offer(wire)).toBe('accepted'); expect(await h.p.core().acceptDeviceRootEnvelope(root)).toMatchObject({ ok: true }); expect(await offered(h.p)).toEqual([]);
  });
  it('one that its listing alone says is removed is tried, and its messages wait like any other\'s: the right key can show whose it is', async () => {
    // Listed for Mum and, wrongly, for Dad, who removed it; its binding, which says it is Mum's, opens only with the key it sends.
    const s = scenario({ mumLate: { key: LATE, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', LATE); listDevices(s, 'dad', LATE); s.bindChild('mumPhone', LATE); s.batch('mumPhone');
    const { mum, dad, sam } = s.fx.vaults, tier = mum.tiers.family!, device = s.fx.devices.dadPhone, p = phone = await keyPhone({ s, device, person: s.fx.people.dad.pubkey, keys: (keys) => putRoot(keys, dad) });
    const removal = s.fx.signAs('dad', { kind: 4469, created_at: 1_700_000_000, tags: [['p', LATE.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }); await p.core().keepRemovals([{ event: removal, from: device.pubkey }]);
    expect([p.takes(LATE), removedHere(p.ledger(), LATE.pubkey), provedRemoved(p.ledger(), LATE.pubkey)]).toEqual(['unknown', true, false]);
    const rule = giveWayRule({ snapshot: p.core().snapshot()!, sender: LATE.pubkey, context: { vaultOwner: s.fx.people.mum.pubkey, tierClass: 'family', tierId: tier } as never, known: NO_BRINGERS }); expect([rule.sender, rule.counts(LATE.pubkey)]).toEqual(['unknown', true]);
    // Nobody's key gives way to one the record doesn't list, whatever it says of itself.
    const strange = giveWayRule({ snapshot: p.core().snapshot()!, sender: TABLET.pubkey, context: { vaultOwner: s.fx.people.mum.pubkey, tierClass: 'family', tierId: tier } as never, known: NO_BRINGERS }); expect([rule, strange].map((r) => r.givesWay(epochId(9, mum.root), 'ee'.repeat(32)))).toEqual([true, false]);
    const root = keyWrap({ by: LATE, to: device.pubkey, binding: p.binding(), vault: sam.vaultId, root: sam.root }); await p.store.commit({ events: { put: [eventRow(JSON.parse(root) as never, AT)] } });
    expect(await p.core().acceptDeviceRootEnvelope(root)).toEqual({ ok: false, reason: 'sender-not-a-root-holder' }); expect(await offered(p)).toEqual([root]);
    expect(await p.offer(keyWrap({ by: LATE, to: device.pubkey, binding: p.binding(), vault: mum.vaultId, tier, epochs: rightKeys(mum.root, tier, 1) }))).toBe('accepted'); expect(p.takes(LATE)).toBe('live');
  });
  it('at most a few of each device, the newest', async () => {
    const h = await dads(); await h.gone(); const wires = Array.from({ length: HELD_PER_DEVICE + 2 }, () => h.wrap(LAPTOP, h.k(1, 2))), roots = wires.map(() => h.root(LAPTOP)), id = (w: string) => (JSON.parse(w) as { id: string }).id;
    for (const w of wires) await h.p.offer(w); for (const w of roots) await h.p.core().acceptDeviceRootEnvelope(w);
    expect((await h.p.bringers(h.tier)).held.map((m) => m.id)).toEqual(wires.slice(2).map(id)); expect(readBringers(await h.p.keys.get(rootsHeldName(h.sam.vaultId))).held.map((m) => m.id)).toEqual(roots.slice(2).map(id));
  });
});
