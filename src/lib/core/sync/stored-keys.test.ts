import { afterEach, describe, expect, it } from 'vitest';
import { AT, keyPhone, type KeyPhone, keyWrap, lastBatch, putKeys, putRoot, rightKeys } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { epochId } from '../keys/vault';
import { insecureSeededRng } from '../ports';
import { STORED_KEYS_MAX } from './stored-keys';

// After the update that notes who brought each key, a phone offers the key messages it has stored once more (spec 04 §5).

const TABLET = newDeviceKey(insecureSeededRng('stored tablet')), STRANGER = newDeviceKey(insecureSeededRng('stored stranger')), FAKE = 'ee'.repeat(32);
let phone: KeyPhone | null = null;
afterEach(async () => { await phone?.close(); phone = null; });

/** Dad's phone as an earlier version left it: Mum's keys with nobody named, and her messages in the store. */
async function dads() {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumStranger: { key: STRANGER, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.bindChild('mumPhone', STRANGER); s.batch('mumPhone');
  const { mum, dad } = s.fx.vaults, tier = mum.tiers.family!, e2 = epochId(2, mum.root);
  phone = await keyPhone({ s, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, keys: async (keys) => { await putRoot(keys, dad); await putKeys(keys, tier, { ...rightKeys(mum.root, tier, 1), [e2]: FAKE }); } });
  const binding = phone.binding(), wrap = (by: DeviceKey, epochs: Record<string, string>) => keyWrap({ by, to: s.fx.devices.dadPhone.pubkey, binding, vault: mum.vaultId, tier, epochs });
  const store = async (...wires: { wire: string; at: number }[]) => { await phone!.store.commit({ events: { put: wires.map(({ wire, at }) => { const event = JSON.parse(wire) as { id: string; pubkey: string }; return { id: event.id, wire, kind: 1059, author: event.pubkey, v: null, c: null, authored: false, storedAt: at }; }) } }); };
  return { s, phone, tier, e2, right: rightKeys(mum.root, tier, 1, 2), wrap, store, T: s.fx.devices.mumPhone };
}

describe('the key messages an earlier version stored', () => {
  it('say who stands behind the keys, and put the right one in place of a made-up one', async () => {
    const h = await dads(), wire = h.wrap(h.T, h.right); await h.store({ wire, at: AT });
    const stored = await h.phone.core().storedKeyMessages(); expect(stored?.map((m) => m.wire)).toEqual([wire]);
    expect(await h.phone.offer(stored![0]!.wire)).toBe('accepted');
    expect((await h.phone.set(h.tier))[h.e2]).toBe(h.right[h.e2]); expect((await h.phone.bringers(h.tier)).from[h.e2]?.devices).toEqual([h.T.pubkey]);
  });
  it('are offered newest first, without those of a removed device, of one that isn\'t listed and of no key message at all', async () => {
    const h = await dads(), old = h.wrap(h.T, h.right), fresh = h.wrap(h.T, h.right);
    const gone = h.s.removeByIdentity('mumPhone', TABLET, 'mum', lastBatch(h.s, TABLET.pubkey)); await h.phone.core().receive([gone]); expect(h.phone.takes(TABLET)).toBe('removed');
    await h.store({ wire: old, at: AT }, { wire: h.wrap(TABLET, h.right), at: AT + 3 }, { wire: h.wrap(STRANGER, h.right), at: AT + 4 }, { wire: fresh, at: AT + 2 });
    expect((await h.phone.core().storedKeyMessages())?.map((m) => m.wire)).toEqual([fresh, old]);
  });
  it('are at most a set number, and offered once: until that is said, a reopening starts again', async () => {
    const h = await dads(); await h.store(...Array.from({ length: STORED_KEYS_MAX + 4 }, (_, n) => ({ wire: h.wrap(h.T, h.right), at: AT + n })));
    expect(await h.phone.core().storedKeyMessages()).toHaveLength(STORED_KEYS_MAX); await h.phone.reopen(); expect(await h.phone.core().storedKeyMessages()).toHaveLength(STORED_KEYS_MAX);
    await h.phone.core().storedKeysOffered(); expect(await h.phone.core().storedKeyMessages()).toBeNull(); await h.phone.reopen(); expect(await h.phone.core().storedKeyMessages()).toBeNull();
  });
});
