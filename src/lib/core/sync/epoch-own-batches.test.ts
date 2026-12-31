import { afterEach, describe, expect, it } from 'vitest';
import { entryOf, keyPhone, type KeyPhone, keyWrap, lastBatch, putKeys, putRoot, rightKeys, signerOf } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { unreadEntries } from '../../ui/settings/unread-entries';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint } from '../keys/vault';
import { insecureSeededRng } from '../ports';

// What a phone batched under a key or a root that no longer counts (spec 04 §5, 03 §3): the others can't read that batch, so the phone's next one starts again where the last one they can read ends.

const key = (name: string): DeviceKey => newDeviceKey(insecureSeededRng(`own batches ${name}`)), TABLET = key('tablet'), LAPTOP = key('laptop'), SPARE = key('spare'), FAKE = 'ee'.repeat(32);
const phones: KeyPhone[] = [];
afterEach(async () => { for (const phone of phones.splice(0)) await phone.close(); });
const opened = async (...args: Parameters<typeof keyPhone>): Promise<KeyPhone> => { const phone = await keyPhone(...args); phones.push(phone); return phone; };

/** What `phone` holds of one device's: how long its chain is, whether anything of it was turned away, and the batch that confirms each of `events` (`dark` where it doesn't open). */
const seen = (phone: KeyPhone, device: DeviceKey, person: string, ...events: VerifiedEvent[]) => ({
  chain: phone.ledger().chainFor(device.pubkey, person).length,
  in: events.map((event) => (phone.reads(event) ? phone.ledger().facts.get(event.id)?.batchN ?? 'waits' : 'dark')),
});
/** Everything `from` wrote itself, as it reaches `to`. */
const pass = async (from: KeyPhone, by: DeviceKey, to: KeyPhone): Promise<void> => { await to.core().receive((await from.store.events()).filter((row) => row.author === by.pubkey).map((row) => JSON.parse(row.wire) as unknown)); };
const writer = (phone: KeyPhone, vaultOwner: string, tierName: 'own' | 'family') => ({
  async save(content: unknown): Promise<VerifiedEvent> { const r = await phone.core().save({ vaultOwner, tierName, content: content as never }); if (!r.ok) throw new Error(`${r.reason} ${'detail' in r ? r.detail : ''}`); return r.event; },
  async batch(): Promise<string | undefined> { return (await phone.core().requestBatch())?.state; },
});

describe('what this phone batched under a key that gave way', () => {
  /** Sam's phone, which has written and batched under a key Mum's tablet made up; Mum's phone, which holds Sam's root; and Sam's profile on another tablet, where that key is still in use. */
  async function sams() {
    const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone');
    const { sam, mum } = s.fx.vaults, tier = sam.tiers.own!, SAM = s.fx.devices.samPhone, MUM = s.fx.devices.mumPhone, events = [...s.events], right = rightKeys(sam.root, tier, 1, 2, 3), hers = rightKeys(mum.root, mum.tiers.family!, 1), e = (n: number) => epochId(n, sam.root), signer = signerOf(s, 'sam');
    const a = await opened({ s, device: SAM, person: sam.owner, events, signer, keys: async (keys) => { await putKeys(keys, tier, rightKeys(sam.root, tier, 1)); await putKeys(keys, mum.tiers.family!, hers); } });
    const b = await opened({ s, device: MUM, person: mum.owner, events, keys: async (keys) => { await putRoot(keys, sam); await putRoot(keys, mum); } });
    const c = await opened({ s, device: s.fx.devices.tabletSam, person: sam.owner, events, keys: async (keys) => { await putKeys(keys, tier, { ...right, [e(2)]: FAKE }); await putKeys(keys, mum.tiers.family!, hers); } });
    const from = (to: KeyPhone, device: DeviceKey, by: DeviceKey, epochs: Record<string, string>) => to.offer(keyWrap({ by, to: device.pubkey, binding: to.binding(), vault: sam.vaultId, tier, epochs }));
    expect(await from(a, SAM, TABLET, { [e(1)]: right[e(1)]!, [e(2)]: FAKE })).toBe('accepted');
    const removal = s.removeByIdentity('mumPhone', TABLET, 'mum', '0');
    return { s, a, b, c, tier, e, right, signer, SAM, MUM, from, mine: writer(a, sam.owner, 'own'), look: (phone: KeyPhone, ...facts: VerifiedEvent[]) => seen(phone, SAM, sam.owner, ...facts),
      /** What the phone with the old key takes in of Sam's phone's and doesn't count. */
      turnedAway: () => c.ledger().heldFacts(SAM.pubkey).filter((fact) => fact.status.kind !== 'accepted').map((fact) => fact.status),
      async giveWay(phone: KeyPhone, device: DeviceKey) { await phone.core().receive([removal]); expect(phone.takes(TABLET)).toBe('removed'); expect(await from(phone, device, MUM, right)).toBe('accepted'); expect((await phone.set(tier))[e(2)]).toBe(right[e(2)]); } };
  }

  it('is batched again with what comes after, so the others confirm all this phone writes from then on', async () => {
    const h = await sams(), one = await h.mine.save(entryOf(1)); expect(await h.mine.batch()).toBe('signed'); await pass(h.a, h.SAM, h.b);
    expect([h.look(h.a, one), h.look(h.b, one)]).toEqual([{ chain: 1, in: [1] }, { chain: 0, in: ['dark'] }]);
    await h.giveWay(h.a, h.SAM); const two = await h.mine.save(entryOf(2)); expect(await h.mine.batch()).toBe('signed'); await pass(h.a, h.SAM, h.b);
    expect(h.b.reads(two)).toBe(true); expect(h.look(h.b, one, two)).toEqual({ chain: 1, in: ['dark', 1] }); expect(h.look(h.a, one, two)).toEqual({ chain: 1, in: [1, 1] });
    await h.a.reopen(); const three = await h.mine.save(entryOf(3)); expect(await h.mine.batch()).toBe('signed'); await pass(h.a, h.SAM, h.b);
    expect(h.look(h.b, two, three)).toEqual({ chain: 2, in: [1, 2] }); expect(h.look(h.a, one, two, three)).toEqual({ chain: 2, in: [1, 1, 2] });
    // The batch nobody else can read is nothing the person wrote: Settings, Sync names the entry and nothing more.
    expect(unreadEntries(h.a.core().snapshot()!)).toMatchObject({ entries: [{ title: 'entry 1' }], lost: 0 });
  });
  it('goes on also where the next batch was waiting for the signer meanwhile', async () => {
    const h = await sams(), one = await h.mine.save(entryOf(1)); expect(await h.mine.batch()).toBe('signed');
    h.signer.away = true; await h.mine.save(entryOf(2)); expect(await h.mine.batch()).not.toBe('signed'); h.signer.away = false;
    await h.giveWay(h.a, h.SAM); const three = await h.mine.save(entryOf(3)); await h.mine.batch(); const four = await h.mine.save(entryOf(4)); await h.mine.batch(); await h.mine.batch(); await pass(h.a, h.SAM, h.b);
    expect(h.look(h.b, one, three, four)).toEqual({ chain: 2, in: ['dark', 1, 2] });
  });
  it('leaves what comes after waiting, and nothing turned away, on a phone where the old key is still in use and opens more batches than there are new ones', async () => {
    const h = await sams(), old: VerifiedEvent[] = []; for (const n of [1, 2]) { old.push(await h.mine.save(entryOf(n))); expect(await h.mine.batch()).toBe('signed'); }
    await h.giveWay(h.a, h.SAM); const three = await h.mine.save(entryOf(3)); expect(await h.mine.batch()).toBe('signed'); await pass(h.a, h.SAM, h.c); await pass(h.a, h.SAM, h.b);
    expect([h.look(h.c, ...old, three), h.look(h.b, three)]).toEqual([{ chain: 2, in: [1, 2, 'waits'] }, { chain: 1, in: [1] }]); expect(h.turnedAway()).toEqual([]);
    const more: VerifiedEvent[] = []; for (const n of [4, 5]) { more.push(await h.mine.save(entryOf(n))); expect(await h.mine.batch()).toBe('signed'); } await pass(h.a, h.SAM, h.c);
    expect(h.look(h.c, ...old, three, ...more)).toEqual({ chain: 3, in: [1, 1, 1, 2, 3] }); expect(h.turnedAway()).toEqual([]);
  });
  it('harms no phone where the old key is still in use, which reads both batches of that number', async () => {
    const h = await sams(), one = await h.mine.save(entryOf(1)); await h.mine.batch(); await pass(h.a, h.SAM, h.c); expect(h.look(h.c, one)).toEqual({ chain: 1, in: [1] });
    await h.giveWay(h.a, h.SAM); const two = await h.mine.save(entryOf(2)); await h.mine.batch(); await pass(h.a, h.SAM, h.c);
    expect(h.look(h.c, one)).toEqual({ chain: 1, in: [1] }); expect([h.c.ledger().status.get(two.id)?.kind, h.turnedAway()]).toEqual(['accepted', []]);
    const three = await h.mine.save(entryOf(3)); await h.mine.batch(); await pass(h.a, h.SAM, h.c);
    expect(h.look(h.c, one, two, three)).toEqual({ chain: 2, in: [1, 1, 2] }); expect(h.turnedAway()).toEqual([]);
    await h.giveWay(h.c, h.s.fx.devices.tabletSam); expect(h.look(h.c, one, two, three)).toEqual({ chain: 2, in: ['dark', 1, 2] });
  });
});

describe('what this phone batched under a root that a lost device named after its cut', () => {
  it('is batched again too, so a removal this phone makes from then on takes effect for the others', async () => {
    const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumLaptop: { key: LAPTOP, owner: 'mum' }, mumSpare: { key: SPARE, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET, LAPTOP, SPARE);
    for (const device of [TABLET, LAPTOP, SPARE]) s.bindChild('mumPhone', device); s.batch('mumPhone'); s.fact(TABLET, 'mum', 'private', entryOf(7) as never); s.batch(TABLET);
    const { mum, dad } = s.fx.vaults, MUM = s.fx.devices.mumPhone, cut = lastBatch(s, TABLET.pubkey), second = 'c7'.repeat(32), fps = [mum.root, second].map(rootFingerprint), tier = mum.tiers.private!;
    s.fact(TABLET, 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'create', set: { vault: mum.vaultId, roots: { [fps[1]!]: { current: true, n: 2 } }, tiers: { [tier]: { name: 'private', members: [mum.owner], epochs: [{ id: `e1-${fps[1]!.slice(0, 8)}`, root_fp: fps[1] }] } } } } as never);
    const both = async (keys: Parameters<Parameters<typeof keyPhone>[0]['keys']>[0]) => { for (const [i, root] of [mum.root, second].entries()) await keys.put(rootKeyName(mum.vaultId, fps[i]!), fromHex(root, 32)); await keys.put(rootsIndexName(mum.vaultId), utf8(JSON.stringify(fps))); };
    const a = await opened({ s, device: MUM, person: mum.owner, signer: signerOf(s, 'mum'), keys: both }), c = await opened({ s, device: LAPTOP, person: mum.owner, keys: both });
    const b = await opened({ s, device: s.fx.devices.dadPhone, person: dad.owner, keys: async (keys) => { await putRoot(keys, dad); await putKeys(keys, mum.tiers.family!, rightKeys(mum.root, mum.tiers.family!, 1)); } });
    const mine = writer(a, mum.owner, 'family'), look = (phone: KeyPhone, ...facts: VerifiedEvent[]) => seen(phone, MUM, mum.owner, ...facts), before = look(b).chain;
    const one = await mine.save(entryOf(1)); expect(await mine.batch()).toBe('signed'); await pass(a, MUM, b); await pass(a, MUM, c);
    expect([look(a, one), look(b, one), look(c, one)]).toEqual([{ chain: before + 1, in: [before + 1] }, { chain: before, in: ['dark'] }, { chain: before + 1, in: [before + 1] }]);
    await a.core().keepRemovals([{ event: s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_000, tags: [['p', TABLET.pubkey], ['cut', cut], ['app', 'fathom']], content: '' }), from: TABLET.pubkey }]); expect(a.takes(TABLET)).toBe('removed');
    const two = await mine.save(entryOf(2)), gone = await mine.save({ type: 'device', item: deviceItemId(SPARE.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } }); expect(await mine.batch()).toBe('signed'); await pass(a, MUM, b);
    expect(look(b, one, two, gone)).toEqual({ chain: before + 1, in: ['dark', before + 1, before + 1] }); expect([a.takes(SPARE), b.takes(SPARE)]).toEqual(['removed', 'removed']);
    // Mum's laptop hasn't heard of the tablet's removal and reads both batches.
    await pass(a, MUM, c); const three = await mine.save(entryOf(3)); expect(await mine.batch()).toBe('signed'); await pass(a, MUM, c); await pass(a, MUM, b);
    expect(look(c, one, two, gone, three)).toEqual({ chain: before + 2, in: [before + 1, before + 1, before + 1, before + 2] }); expect(c.takes(SPARE)).toBe('removed'); expect(look(b, two, three)).toEqual({ chain: before + 2, in: [before + 1, before + 2] });
    expect(unreadEntries(a.core().snapshot()!)).toMatchObject({ entries: [{ title: 'entry 1' }], lost: 0 });
  });
});
