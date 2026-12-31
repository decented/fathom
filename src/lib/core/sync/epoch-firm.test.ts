import { afterEach, describe, expect, it } from 'vitest';
import { AT, entryOf, entryUnder, keyPhone, type KeyPhone, keyWrap, lastBatch, putKeys, putRoot, rightKeys, sealedUnder } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { fromHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { epochId } from '../keys/vault';
import { insecureSeededRng } from '../ports';

// Firm and soft keys (spec 04 §5). A key is firm while a device that brought it counts, or while something such a device wrote opens with it. A firm key never gives way; a soft one does, to any
// listed device the trial shows to be live, and goes first when there is no room. T is a device of Mum's that is removed in the end, H one that isn't.

const TABLET = newDeviceKey(insecureSeededRng('firm tablet')), LAPTOP = newDeviceKey(insecureSeededRng('firm laptop'));
const FAKE = 'ee'.repeat(32), MADE = 'dd'.repeat(32), SECRET = 'e1-0badc0de';
const phones: KeyPhone[] = [];
afterEach(async () => { for (const phone of phones.splice(0)) await phone.close(); });

/** Mum's phone set up her tablet and her laptop; all three are listed. */
function family() {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumLaptop: { key: LAPTOP, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET, LAPTOP);
  s.bindChild('mumPhone', TABLET); s.bindChild('mumPhone', LAPTOP); s.batch('mumPhone');
  return s;
}
type S = ReturnType<typeof family>;
/** Dad's phone, which reads Mum's `family` tier, and her messages to it. */
async function dads(s: S, o: { events?: readonly VerifiedEvent[]; keys?: Record<string, string> } = {}) {
  const { mum, dad } = s.fx.vaults, tier = mum.tiers.family!, device = s.fx.devices.dadPhone;
  const phone = await keyPhone({ s, device, person: s.fx.people.dad.pubkey, ...(o.events ? { events: o.events } : {}), keys: async (keys) => { await putRoot(keys, dad); if (o.keys) await putKeys(keys, tier, o.keys); } });
  phones.push(phone);
  return { ...phone, tier, k: (...n: number[]) => rightKeys(mum.root, tier, ...n), e: (n: number) => epochId(n, mum.root),
    from: (by: DeviceKey, epochs: Record<string, string>) => phone.offer(keyWrap({ by, to: device.pubkey, binding: phone.binding(), vault: mum.vaultId, tier, epochs })),
    /** The signed removal alone, as a notice brings it: no key is needed to know of it. */
    notice: (removal: VerifiedEvent, from: string) => phone.core().keepRemovals([{ event: removalIn(s, removal), from }]) };
}
const removalIn = (s: S, fact: VerifiedEvent): unknown => { const r = openFact(fact, s.fx.keyFor); if (!r.ok) throw new Error('fixture'); return (r.fact.content.set!['removal'] as { event: unknown }).event; };
/** What Mum's phone seals under an epoch only it knows: its batches once more and a second `device` fact about itself, so that keys of its own show it to be live. */
function hide(s: S): VerifiedEvent[] {
  const T = s.fx.devices.mumPhone, tier = s.fx.vaults.mum.tiers.family!, { sealWith } = s.fx, rng = insecureSeededRng('firm secret'), from = s.events.length;
  const chain = s.events.filter((e) => e.pubkey === T.pubkey).flatMap((e) => { const r = openFact(e, s.fx.keyFor); return r.ok && r.fact.content.type === 'batch' ? [r.fact.content] : []; });
  s.fx.sealWith = (key, _owner, _tier, content, counter) => sealFact({ key, tierId: tier, epochId: SECRET, tierKey: fromHex(MADE, 32), content: { v: 1, ...content } as never, counter, createdAt: AT, rng });
  for (const { item, set } of chain) s.fact('mumPhone', 'mum', 'family', { type: 'batch', item, op: 'create', set: set! } as never);
  s.selfBind('mumPhone', 1); s.fx.sealWith = sealWith;
  return s.events.slice(from);
}

describe('a firm key', () => {
  it('stays firm when one of the devices that sent it is removed: another one\'s different key still waits', async () => {
    const s = family(), before = [...s.events], gone = s.removeByIdentity(TABLET, LAPTOP, 'mum', '0'), p = await dads(s, { events: before });
    expect(await p.from(LAPTOP, p.k(1, 2))).toBe('accepted'); expect(await p.from(TABLET, p.k(1, 2))).toBe('accepted');
    expect((await p.bringers(p.tier)).from[p.e(2)]).toMatchObject({ devices: [LAPTOP.pubkey, TABLET.pubkey], setUp: false });
    const made = { ...p.k(1), [p.e(2)]: FAKE }; expect(await p.from(s.fx.devices.mumPhone, made)).toBe('held key-conflict');
    await p.core().receive([gone]); expect(p.takes(LAPTOP)).toBe('removed');
    expect(await p.from(s.fx.devices.mumPhone, made)).toBe('held key-conflict'); expect((await p.set(p.tier))[p.e(2)]).toBe(p.k(2)[p.e(2)]);
  });
  it('is firm by what a device that counts wrote under it, also when nobody knows who brought it', async () => {
    const s = family(), T = s.fx.devices.mumPhone, before = [...s.events, ...hide(s)], older = s.removeByIdentity(TABLET, LAPTOP, 'mum', '0'); s.batch(TABLET);
    const p = await dads(s, { events: before, keys: rightKeys(s.fx.vaults.mum.root, s.fx.vaults.mum.tiers.family!, 1) });
    await p.core().receive([older]); expect(p.takes(LAPTOP)).toBe('removed');
    expect(await p.from(T, { [SECRET]: MADE, [p.e(1)]: FAKE })).toBe('held key-conflict'); expect((await p.set(p.tier))).toEqual({});
  });
});

describe('a soft key', () => {
  it('gives way to a listed device whose binding only the right key shows, once a removal that needs no key is here', async () => {
    const s = family(), T = s.fx.devices.mumPhone, cut = lastBatch(s, T.pubkey), before = [...s.events, ...hide(s)], from = s.events.length;
    const removal = s.removeByIdentity(TABLET, 'mumPhone', 'mum', cut), hers = s.fact(TABLET, 'mum', 'family', entryOf(50) as never), p = await dads(s, { events: before });
    expect(await p.from(T, { [SECRET]: MADE, [p.e(1)]: FAKE })).toBe('accepted'); expect([p.takes(T), p.takes(TABLET)]).toEqual(['live', 'unknown']);
    await p.core().receive(s.events.slice(from));
    // Nothing says yet that Mum's phone is gone, so its key stands.
    expect(await p.from(TABLET, p.k(1))).toBe('held key-conflict');
    await p.notice(removal, TABLET.pubkey); expect(p.takes(T)).toBe('removed');
    expect(await p.from(TABLET, p.k(1))).toBe('accepted');
    expect([p.takes(T), p.takes(TABLET), p.reads(hers), p.reads(removal)]).toEqual(['removed', 'live', true, true]);
  });
  it('doesn\'t give way to one the trial shows to be removed, though its binding couldn\'t be read before', async () => {
    const s = family(), T = s.fx.devices.mumPhone, cut = lastBatch(s, T.pubkey), before = [...s.events, ...hide(s)];
    const removals = [s.removeByIdentity(TABLET, 'mumPhone', 'mum', cut), s.removeByIdentity(TABLET, LAPTOP, 'mum', '0')], p = await dads(s, { events: before });
    await p.from(T, { [SECRET]: MADE, [p.e(1)]: FAKE }); for (const removal of removals) await p.notice(removal, TABLET.pubkey);
    expect(await p.from(LAPTOP, p.k(1))).toBe('held missing-proof'); expect((await p.set(p.tier))[p.e(1)]).toBe(FAKE);
  });
  it('gives way from the first where nobody is known to have brought it and nothing opens with it, with no device removed', async () => {
    const s = family(), p = await dads(s, { keys: { ...rightKeys(s.fx.vaults.mum.root, s.fx.vaults.mum.tiers.family!, 1), [epochId(2, s.fx.vaults.mum.root)]: FAKE } });
    expect(await p.from(TABLET, p.k(1, 2))).toBe('accepted'); expect((await p.set(p.tier))[p.e(2)]).toBe(p.k(2)[p.e(2)]);
  });
});

describe('room for epochs', () => {
  it('made-up epochs a removed device brought go first, though it wrote something under each', async () => {
    const s = family(), tier = s.fx.vaults.mum.tiers.family!, names = Array.from({ length: 255 }, (_, n) => `e${n + 1}-${(0xa0000000 + n).toString(16)}`);
    const small = names.map((epoch, n) => entryUnder({ by: TABLET, tier, epoch, key: FAKE, n: 100 + n, counter: n + 1 })), before = [...s.events, ...small];
    const removal = s.removeByIdentity('mumPhone', TABLET, 'mum', '0'), p = await dads(s, { events: before });
    for (let at = 0; at < names.length; at += 60) expect(await p.from(TABLET, { ...p.k(1), ...Object.fromEntries(names.slice(at, at + 60).map((epoch) => [epoch, FAKE])) })).toBe('accepted');
    expect(Object.keys(await p.set(tier))).toHaveLength(256); expect(p.reads(small[0]!)).toBe(true);
    // Firm as long as the tablet counts: a new one doesn't fit.
    expect(await p.from(s.fx.devices.mumPhone, p.k(1, 2))).toBe('refused store-too-large');
    await p.core().receive([removal]); expect(await p.from(s.fx.devices.mumPhone, p.k(1, 2, 3))).toBe('accepted');
    const kept = await p.set(tier); expect(kept).toMatchObject(p.k(1, 2, 3)); expect(Object.keys(kept)).toHaveLength(256); expect(Object.keys((await p.bringers(tier)).from)).toHaveLength(256);
    // The highest numbers went, and nothing opens under them any more, also when the same name comes back with another key.
    expect([kept[names[254]!], kept[names[253]!], p.reads(small[254]!), p.reads(small[0]!)]).toEqual([undefined, undefined, false, true]);
    await p.from(s.fx.devices.mumPhone, { ...p.k(1), [names[254]!]: MADE }); expect(p.reads(small[254]!)).toBe(false);
    await p.reopen(); expect(p.reads(small[254]!)).toBe(false);
  });
  it('but never the one that shows whose phone this is', async () => {
    const s = family(), { sam, mum, dad } = s.fx.vaults, own = sam.tiers.own!, T = s.fx.devices.mumPhone, first = epochId(1, sam.root), names = Array.from({ length: 255 }, (_, n) => `e1-${n.toString(16).padStart(8, '0')}`);
    // What Mum's phone wrote under each counts, so none of them goes for having nothing under it.
    const small = names.map((epoch, n) => sealedUnder(s, own, epoch, FAKE, () => s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: (100 + n).toString(16).padStart(32, '0'), op: 'create', set: { title: 'x', owner: sam.owner, deadline: { kind: 'none' } } } as never))); s.batch('mumPhone');
    const before = [...s.events], removal = s.removeByIdentity(TABLET, 'mumPhone', 'mum', lastBatch(s, T.pubkey));
    const phone = await keyPhone({ s, device: s.fx.devices.samPhone, person: s.fx.people.sam.pubkey, events: before, keys: async (keys) => {
      await putKeys(keys, own, rightKeys(sam.root, own, 1)); await putKeys(keys, mum.tiers.family!, rightKeys(mum.root, mum.tiers.family!, 1)); await putKeys(keys, dad.tiers.family!, rightKeys(dad.root, dad.tiers.family!, 1)); } }); phones.push(phone);
    const from = (by: DeviceKey, epochs: Record<string, string>) => phone.offer(keyWrap({ by, to: s.fx.devices.samPhone.pubkey, binding: phone.binding(), vault: sam.vaultId, tier: own, epochs }));
    for (let at = 0; at < names.length; at += 60) expect(await from(T, { ...rightKeys(sam.root, own, 1), ...Object.fromEntries(names.slice(at, at + 60).map((epoch) => [epoch, FAKE])) })).toBe('accepted');
    await phone.core().receive([removal]); expect(phone.takes(T)).toBe('removed'); expect(small.filter((event) => phone.ledger().status.get(event.id)?.kind !== 'accepted')).toEqual([]);
    expect(await from(s.fx.devices.dadPhone, rightKeys(sam.root, own, 2))).toBe('accepted'); expect(Object.keys(await phone.set(own))).toHaveLength(256);
    await phone.reopen(); expect((await phone.set(own))[first]).toBe(rightKeys(sam.root, own, 1)[first]); expect(phone.takes(s.fx.devices.samPhone)).toBe('live');
  });
});
