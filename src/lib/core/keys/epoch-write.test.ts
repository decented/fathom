import { afterEach, describe, expect, it } from 'vitest';
import { entryOf, entryUnder, keyPhone, type KeyPhone, keyWrap, lastBatch, putKeys, putRoot, rightKeys } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { readFactHeader } from '../crypto/fact-cipher';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { fromHex } from '../bytes';
import { insecureSeededRng, type KeyStore } from '../ports';
import { epochBringersName } from './epoch-bringers';
import { giveSetUpKeys } from './epoch-give';
import { epochId, parseEpochId, rootFingerprint } from './vault';

// What a phone without a tier's root writes under (spec 04 §6): the highest firm key of the current root, else the highest that came with its set-up, else nothing, and it says whose keys it waits for.

const TABLET = newDeviceKey(insecureSeededRng('write tablet')), NEW = newDeviceKey(insecureSeededRng('write new phone')), FAKE = 'ee'.repeat(32);
const phones: KeyPhone[] = [];
afterEach(async () => { for (const phone of phones.splice(0)) await phone.close(); });

/** The next record version gives a vault a new root, as after a re-root (04 §6). */
function reroot(s: ReturnType<typeof scenario>, who: 'sam', root: string): void {
  const { fx } = s, last = fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as { version: number; vaults: { vault_id: string; root_fp: string; root_n: number }[] }, entry = body.vaults.find((vault) => vault.vault_id === fx.vaults[who].vaultId)!;
  body.version += 1; entry.root_fp = rootFingerprint(root); entry.root_n += 1;
  fx.recordEvents.push(fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
}

/** Sam's phone, set up by Mum's; Mum has a tablet too. `keys`: what the phone starts with in Sam's own tier. */
async function sams(o: { keys: (keys: KeyStore, tier: string, right: Record<string, string>, by: string) => Promise<void>; reroot?: string }) {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone'); if (o.reroot) reroot(s, 'sam', o.reroot);
  const { sam, mum } = s.fx.vaults, tier = sam.tiers.own!, T = s.fx.devices.mumPhone, before = [...s.events];
  const phone = await keyPhone({ s, device: s.fx.devices.samPhone, person: s.fx.people.sam.pubkey, events: before, keys: async (keys) => {
    await o.keys(keys, tier, rightKeys(sam.root, tier, 1), T.pubkey); await putKeys(keys, mum.tiers.family!, rightKeys(mum.root, mum.tiers.family!, 1)); } }); phones.push(phone);
  return { ...phone, s, tier, T, k: (...n: number[]) => rightKeys(sam.root, tier, ...n), e: (n: number) => epochId(n, sam.root),
    from: (by: DeviceKey, epochs: Record<string, string>) => phone.offer(keyWrap({ by, to: s.fx.devices.samPhone.pubkey, binding: phone.binding(), vault: sam.vaultId, tier, epochs })),
    remove: async (by: DeviceKey, who: DeviceKey) => { const gone = s.removeByIdentity(by === T ? 'mumPhone' : by, who === T ? 'mumPhone' : who, 'mum', lastBatch(s, who.pubkey)); await phone.core().receive([gone]); expect(phone.takes(who)).toBe('removed'); },
    /** The epoch the phone's next entry goes under, or why it can't be saved. */
    writes: async (n: number) => { const r = await phone.core().save({ vaultOwner: sam.owner, tierName: 'own', content: entryOf(n) as never }); return r.ok ? readFactHeader(r.event.content).epochId : r.reason; } };
}
const setUp = (keys: KeyStore, tier: string, right: Record<string, string>, by: string) => giveSetUpKeys(keys, tier, new Map(Object.entries(right).map(([epoch, key]) => [epoch, fromHex(key, 32)])), by);

describe('what a phone without the root writes under', () => {
  it('never a key that only a removed device brought: it goes back to the firm one before, and on to the next right one', async () => {
    const h = await sams({ keys: setUp }), made = h.e(900); expect(await h.writes(1)).toBe(h.e(1));
    expect(await h.from(TABLET, { ...h.k(1), [made]: FAKE })).toBe('accepted'); expect(await h.writes(2)).toBe(made);
    await h.remove(h.T, TABLET); expect(await h.writes(3)).toBe(h.e(1)); await h.reopen(); expect(await h.writes(4)).toBe(h.e(1));
    expect(await h.from(h.T, h.k(1, 2))).toBe('accepted'); expect(await h.writes(5)).toBe(h.e(2));
  });
  it('one from its set-up while none is firm, though a later one lies there', async () => {
    const h = await sams({ keys: setUp }); expect(await h.from(h.T, h.k(1, 2))).toBe('accepted'); expect(await h.writes(1)).toBe(h.e(2));
    await h.remove(TABLET, h.T); expect(await h.writes(2)).toBe(h.e(1));
  });
  it('nothing where no key is firm and none came with the set-up', async () => {
    const h = await sams({ keys: putKeys }); expect(await h.from(h.T, h.k(1, 2))).toBe('accepted'); expect(await h.writes(1)).toBe(h.e(2));
    await h.remove(TABLET, h.T); expect(await h.writes(2)).toBe('no-key');
    expect(await h.from(TABLET, h.k(1, 2))).toBe('accepted'); expect(await h.writes(3)).toBe(h.e(2));
  });
  it('never one whose number lies far above the others, whoever brought it, though it still reads what lies under that: it goes on to the next right one', async () => {
    const h = await sams({ keys: setUp }), top = 999_999_999; expect(await h.from(h.T, h.k(1, top))).toBe('accepted'); expect(await h.writes(1)).toBe(h.e(1));
    expect(await h.from(h.T, h.k(1, 2, top))).toBe('accepted'); expect(await h.writes(2)).toBe(h.e(2)); await h.reopen(); expect(await h.writes(3)).toBe(h.e(2));
    const under = entryUnder({ by: h.T, tier: h.tier, epoch: h.e(top), key: h.k(top)[h.e(top)]!, n: 9, counter: 900 }); await h.core().receive([under]); expect(h.reads(under)).toBe(true); expect(await h.writes(4)).toBe(h.e(2));
  });
  it('nothing while the keys come in several messages and the one that is here shows a number that only the others lead up to', async () => {
    const h = await sams({ keys: setUp }), steps = Array.from({ length: 80 }, (_, i) => i * 1000 + 1), last = steps.at(-1)! + 1, all = [...steps, last];
    // The sender puts the highest 63 into one message, each with the epoch this phone's binding lies under.
    expect(await h.from(h.T, h.k(1, ...all.slice(-63)))).toBe('accepted'); expect(await h.writes(1)).toBe('no-key');
    expect(await h.from(h.T, h.k(...all.slice(0, -63)))).toBe('accepted'); expect(await h.writes(2)).toBe(h.e(last));
  });
  it('nothing where so many numbers count for nothing that it can\'t tell whether some are missing, until the vault has a new root', async () => {
    const root = '5c'.repeat(32), far = Array.from({ length: 70 }, (_, i) => (i + 1) * 10_000), all = [1, 2, ...far];
    const h = await sams({ keys: setUp }); for (const part of [all.slice(-63), all.slice(0, -63)]) expect(await h.from(h.T, h.k(1, ...part))).toBe('accepted');
    expect(await h.writes(1)).toBe('no-key');
    const after = await sams({ keys: setUp, reroot: root }); for (const part of [all.slice(-63), all.slice(0, -63)]) expect(await after.from(after.T, after.k(1, ...part))).toBe('accepted');
    expect(await after.from(after.T, { ...after.k(1), ...rightKeys(root, after.tier, 1) })).toBe('accepted'); expect(await after.writes(1)).toBe(epochId(1, root));
  });
  it('nothing under the old root once the record names a new one, nor under a made-up epoch of the new one, until its right keys are here', async () => {
    const root = '5c'.repeat(32), h = await sams({ keys: setUp, reroot: root }), right = rightKeys(root, h.tier, 1), made = epochId(7, root);
    expect(h.reads(h.s.events.find((event) => event.id === h.binding())!)).toBe(true); expect(await h.writes(1)).toBe('no-key');
    expect(await h.from(TABLET, { ...right, [made]: FAKE })).toBe('accepted'); expect(await h.writes(2)).toBe(made);
    await h.remove(h.T, TABLET); expect(await h.writes(3)).toBe('no-key');
    expect(await h.from(h.T, right)).toBe('accepted'); expect(await h.writes(4)).toBe(epochId(1, root));
  });
  it('the highest there is while nobody is known to have brought any, until a device that counts has sent the tier\'s keys', async () => {
    const h = await sams({ keys: (keys, tier, right) => putKeys(keys, tier, { ...right, [`e7-${Object.keys(right)[0]!.slice(3)}`]: FAKE }) });
    expect(parseEpochId(await h.writes(1))?.n).toBe(7); expect(await h.keys.get(epochBringersName(h.tier))).toBeNull();
    expect(await h.from(h.T, h.k(1, 2))).toBe('accepted'); expect(await h.writes(2)).toBe(h.e(2));
  });
});

describe('what a save without a key waits for', () => {
  /** A phone with Dad's `family` key from his old phone only, after Dad has removed that and set up a new one the record doesn't list. */
  async function dadsOldPhoneGone(who: 'sam' | 'mum') {
    const s = scenario({ dadNew: { key: NEW, owner: 'dad' } }); s.standardFamily(); const before = [...s.events], from = s.events.length, { sam, dad } = s.fx.vaults, old = s.fx.devices.dadPhone;
    s.selfBind(NEW); s.removeByIdentity(NEW, 'dadPhone', 'dad', lastBatch(s, old.pubkey)); const after = s.events.slice(from);
    const device = who === 'sam' ? s.fx.devices.samPhone : s.fx.devices.mumPhone, tier = dad.tiers.family!;
    const phone = await keyPhone({ s, device, person: s.fx.people[who].pubkey, events: before, keys: async (keys) => {
      const mum = s.fx.vaults.mum; if (who === 'sam') { await putKeys(keys, sam.tiers.own!, rightKeys(sam.root, sam.tiers.own!, 1)); await putKeys(keys, mum.tiers.family!, rightKeys(mum.root, mum.tiers.family!, 1)); }
      else { await putRoot(keys, mum); await putRoot(keys, sam); }
    } }); phones.push(phone);
    expect(await phone.offer(keyWrap({ by: old, to: device.pubkey, binding: phone.binding(), vault: dad.vaultId, tier, epochs: rightKeys(dad.root, tier, 1) }))).toBe('accepted');
    const save = async () => { const r = await phone.core().save({ vaultOwner: dad.owner, tierName: 'family', content: entryOf(1) as never }); return r.ok ? null : r; };
    expect((await save())?.reason).not.toBe('no-key');
    await phone.core().receive(after); expect([phone.takes(old), phone.takes(NEW)]).toEqual(['removed', 'live']);
    return save();
  }
  it('says that the managing guardian\'s yes to the new phone is waited for', async () => {
    expect(await dadsOldPhoneGone('sam')).toEqual({ ok: false, reason: 'no-key', waits: { name: 'Dad', newPhone: { by: 'Mum' } } });
    expect(await dadsOldPhoneGone('mum')).toEqual({ ok: false, reason: 'no-key', waits: { name: 'Dad', newPhone: { by: null } } });
  });
  it('or whose keys, where that is all that is missing', async () => {
    const h = await sams({ keys: putKeys }); await h.from(h.T, h.k(1)); await h.remove(TABLET, h.T);
    const r = await h.core().save({ vaultOwner: h.s.fx.vaults.sam.owner, tierName: 'own', content: entryOf(9) as never });
    expect(r).toEqual({ ok: false, reason: 'no-key', waits: { name: 'Mum', newPhone: null } });
  });
});
