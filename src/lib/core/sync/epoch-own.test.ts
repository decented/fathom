import { afterEach, describe, expect, it } from 'vitest';
import { entryOf, entryUnder, keyPhone, type KeyPhone, keyWrap, lastBatch, putKeys, putRoot, rightKeys } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { unreadEntries } from '../../ui/settings/unread-entries';
import { fromHex, toHex, utf8 } from '../bytes';
import { readFactHeader } from '../crypto/fact-cipher';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { OWN_KEYS_MAX, ownKeysName, readOwnKeys } from '../keys/epoch-own';
import { keepOwnKeys } from '../keys/epoch-own-keep';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { insecureSeededRng, memoryKeyStore } from '../ports';

// What a phone wrote itself under a key that gave way (spec 04 §5): it still reads that, with the old key kept for this alone, and says that the family can't.

const TABLET = newDeviceKey(insecureSeededRng('own tablet')), LAPTOP = newDeviceKey(insecureSeededRng('own laptop')), FAKE = 'ee'.repeat(32);
let phone: KeyPhone | null = null;
afterEach(async () => { await phone?.close(); phone = null; });

/** Sam's phone has written an entry under a key Mum's tablet made up, and so has the tablet; then the tablet is removed and Mum's phone sends the right one. */
async function sams() {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumLaptop: { key: LAPTOP, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET, LAPTOP); s.bindChild('mumPhone', TABLET); s.bindChild('mumPhone', LAPTOP); s.batch('mumPhone');
  const { sam, mum } = s.fx.vaults, tier = sam.tiers.own!, T = s.fx.devices.mumPhone, before = [...s.events], e2 = epochId(2, sam.root);
  const p = phone = await keyPhone({ s, device: s.fx.devices.samPhone, person: s.fx.people.sam.pubkey, events: before, keys: async (keys) => { await putKeys(keys, tier, rightKeys(sam.root, tier, 1)); await putKeys(keys, mum.tiers.family!, rightKeys(mum.root, mum.tiers.family!, 1)); } });
  const from = (by: DeviceKey, epochs: Record<string, string>) => p.offer(keyWrap({ by, to: s.fx.devices.samPhone.pubkey, binding: p.binding(), vault: sam.vaultId, tier, epochs }));
  const save = async (n: number) => { const r = await p.core().save({ vaultOwner: sam.owner, tierName: 'own', content: entryOf(n) as never }); if (!r.ok) throw new Error(r.reason); return r.event; };
  expect(await from(TABLET, { ...rightKeys(sam.root, tier, 1), [e2]: FAKE })).toBe('accepted');
  // The same in Mum's own tier, where Sam's phone writes nothing.
  const hers = (by: DeviceKey, epochs: Record<string, string>) => p.offer(keyWrap({ by, to: s.fx.devices.samPhone.pubkey, binding: p.binding(), vault: mum.vaultId, tier: mum.tiers.family!, epochs })), hersRight = rightKeys(mum.root, mum.tiers.family!, 1, 2);
  expect(await hers(TABLET, { ...rightKeys(mum.root, mum.tiers.family!, 1), [epochId(2, mum.root)]: FAKE })).toBe('accepted');
  const mine = await save(1), theirs = entryUnder({ by: TABLET, tier, epoch: e2, key: FAKE, n: 2, counter: 1 }); await p.core().receive([theirs]); expect([p.reads(mine), p.reads(theirs)]).toEqual([true, true]);
  expect(p.ledger().ownApart.size).toBe(0);
  await p.core().receive([s.removeByIdentity('mumPhone', TABLET, 'mum', '0')]); expect(p.takes(TABLET)).toBe('removed');
  return { s, p, tier, e2, mine, theirs, save, from, hers, hersRight, T, right: rightKeys(sam.root, tier, 1, 2) };
}

describe('what this phone wrote under a key that gave way', () => {
  it('is still read here, nobody else\'s is, and what comes after goes under the right key', async () => {
    const h = await sams(); expect(await h.from(h.T, h.right)).toBe('accepted'); expect((await h.p.set(h.tier))[h.e2]).toBe(h.right[h.e2]);
    for (const again of [false, true]) {
      if (again) await h.p.reopen();
      expect([h.p.reads(h.mine), h.p.ledger().status.get(h.mine.id)?.kind, h.p.reads(h.theirs), [...h.p.ledger().ownApart]]).toEqual([true, 'accepted', false, [h.mine.id]]);
    }
    const next = await h.save(3); expect([h.p.reads(next), h.p.ledger().ownApart.has(next.id)]).toEqual([true, false]);
    expect(readOwnKeys(await h.p.keys.get(ownKeysName(h.tier)))).toEqual([[h.e2, FAKE]]);
    // Also once the root itself comes here.
    await putRoot(h.p.keys, h.s.fx.vaults.sam); await h.p.reopen(); expect([h.p.reads(h.mine), [...h.p.ledger().ownApart]]).toEqual([true, [h.mine.id]]);
  });
  it('is named in Settings, Sync, also once its key is gone from here', async () => {
    const h = await sams(), snap = () => h.p.core().snapshot()!; expect(unreadEntries(snap())).toEqual({ entries: [], lost: 0 });
    await h.from(h.T, h.right); expect(unreadEntries(snap())).toMatchObject({ entries: [{ type: 'entry', item: entryOf(1).item, title: 'entry 1', href: `/log/${entryOf(1).item}` }], lost: 0 });
    await h.p.keys.delete(ownKeysName(h.tier)); await h.p.reopen(); expect(unreadEntries(snap())).toEqual({ entries: [], lost: 1 });
  });
  it('keeps only the key that opens it, not another one of the same epoch that went after', async () => {
    const h = await sams(), other = 'dd'.repeat(32); expect(await h.from(LAPTOP, { ...rightKeys(h.s.fx.vaults.sam.root, h.tier, 1), [h.e2]: other })).toBe('accepted');
    await h.p.core().receive([h.s.removeByIdentity('mumPhone', LAPTOP, 'mum', '0')]); expect(await h.from(h.T, h.right)).toBe('accepted'); expect((await h.p.set(h.tier))[h.e2]).toBe(h.right[h.e2]);
    expect(readOwnKeys(await h.p.keys.get(ownKeysName(h.tier)))).toEqual([[h.e2, FAKE]]); expect(h.p.reads(h.mine)).toBe(true);
  });
  it('keeps no key for a tier this phone wrote nothing in', async () => {
    const h = await sams(), { mum } = h.s.fx.vaults, tier = mum.tiers.family!;
    expect(await h.hers(h.T, h.hersRight)).toBe('accepted'); expect(await h.p.set(tier)).toEqual(h.hersRight); expect(await h.p.keys.get(ownKeysName(tier))).toBeNull();
  });
});

describe('what this phone wrote under a root that a lost device named after its cut', () => {
  /** Mum's phone holds both roots of her vault. Her tablet named the second in a config no batch covers, and her phone has written under it. */
  async function mums() {
    const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone'); s.fact(TABLET, 'mum', 'private', entryOf(7) as never); s.batch(TABLET);
    const { mum } = s.fx.vaults, tier = mum.tiers.private!, cut = lastBatch(s, TABLET.pubkey), second = 'c7'.repeat(32), fps = [mum.root, second].map(rootFingerprint), e = (n: 0 | 1) => `e1-${fps[n]!.slice(0, 8)}`;
    s.fact(TABLET, 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'create', set: { vault: mum.vaultId, roots: { [fps[1]!]: { current: true, n: 2 } }, tiers: { [tier]: { name: 'private', members: [s.fx.people.mum.pubkey], epochs: [{ id: e(1), root_fp: fps[1] }] } } } } as never);
    const p = phone = await keyPhone({ s, device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, keys: async (keys) => { for (const [i, root] of [mum.root, second].entries()) await keys.put(rootKeyName(mum.vaultId, fps[i]!), fromHex(root, 32)); await keys.put(rootsIndexName(mum.vaultId), utf8(JSON.stringify(fps))); } });
    const save = async (content: unknown, tierName: 'private' | 'family' = 'private') => p.core().save({ vaultOwner: mum.owner, tierName, content: content as never }), written = async (n: number) => { const r = await save(entryOf(n)); if (!r.ok) throw new Error(r.reason); return r.event; };
    const event = s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_000, tags: [['p', TABLET.pubkey], ['cut', cut], ['app', 'fathom']], content: '' });
    return { s, p, e, tier, written, under: (event: { content: string }) => readFactHeader(event.content).epochId, theirs: entryUnder({ by: TABLET, tier, epoch: e(1), key: toHex(tierKey(second, e(1), tier)), n: 8, counter: 4 }),
      /** The removal as an entry of this phone's own, and as a notice brings it. */
      saveRemoval: () => save({ type: 'device', item: deviceItemId(TABLET.pubkey), op: 'edit', set: { removal: { by: 'identity', cut, event } } }, 'family'), notice: () => p.core().keepRemovals([{ event, from: TABLET.pubkey }]) };
  }
  it('is still read here once that device is removed, and named in Settings, Sync; nothing else of that root is, and what comes after goes under the family\'s', async () => {
    const h = await mums(), mine = await h.written(1); await h.p.core().receive([h.theirs]); expect([h.under(mine), h.p.reads(mine), h.p.reads(h.theirs), h.p.ledger().ownApart.size]).toEqual([h.e(1), true, true, 0]);
    // Written while that root is the current one, the removal would lie under it, where nobody reads it once it counts: only the notice brings it in.
    expect(await h.saveRemoval()).toEqual({ ok: false, reason: 'refused', detail: 'parked:no-key' }); await h.notice(); expect(h.p.takes(TABLET)).toBe('removed');
    for (const again of [false, true]) {
      if (again) await h.p.reopen();
      expect([h.p.reads(mine), h.p.ledger().status.get(mine.id)?.kind, h.p.reads(h.theirs), [...h.p.ledger().ownApart]]).toEqual([true, 'accepted', false, [mine.id]]);
      expect(unreadEntries(h.p.core().snapshot()!)).toMatchObject({ entries: [{ type: 'entry', title: 'entry 1' }], lost: 0 });
    }
    expect((await h.saveRemoval()).ok).toBe(true); const next = await h.written(3); expect([h.under(next), h.p.ledger().ownApart.has(next.id)]).toEqual([h.e(0), false]);
  });
});

it('the keys kept are the newest few of a tier, each once', async () => {
  const store = memoryKeyStore(), tier = 'ab'.repeat(16), key = (n: number): [string, string] => [`e${n}-00000001`, FAKE];
  for (let n = 1; n <= OWN_KEYS_MAX + 2; n++) await keepOwnKeys(store, tier, [key(n), key(n)]);
  const kept = readOwnKeys(await store.get(ownKeysName(tier))); expect(kept).toHaveLength(OWN_KEYS_MAX); expect(kept.at(-1)).toEqual(key(OWN_KEYS_MAX + 2)); expect(kept[0]).toEqual(key(3));
});
