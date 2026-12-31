import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { buildBatchTemplate } from '../batches/batch';
import { fromHex, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { epochBringersName, HELD_PER_DEVICE, readBringers } from '../keys/epoch-bringers';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';

// A key gives way when the device that brought it is removed (spec 04 §5). Dad's phone takes Mum's `family` keys; her phone and her tablet both send them. Her tablet sends one that nobody made.

const trials = vi.hoisted(() => ({ count: 0 }));
vi.mock('./epoch-trial', async (load) => {
  const actual = await load<typeof import('./epoch-trial')>();
  return { ...actual, buildEpochTrial: (args: Parameters<typeof actual.buildEpochTrial>[0]) => { trials.count++; return actual.buildEpochTrial(args); } };
});
/** What one delivery takes at most today: the check before the key is stored, the settling rounds, and the last look (device-epoch-settle.test.ts). */
const MOST_TRIALS = 1 + 4 + 1;

const NOW = 1800000000, cores: Fathom[] = [], TABLET = newDeviceKey(insecureSeededRng('give way tablet')), LAPTOP = newDeviceKey(insecureSeededRng('give way laptop'));
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const OTHER = 'ee'.repeat(32), SECOND = 'dd'.repeat(32);

/** `third`: her laptop wrote something under the key nobody made, too. `configures`: Mum's laptop was bound under the second epoch and wrote Sam's configuration, so only the right key for that epoch makes the configuration readable. */
async function harness(o: { unlisted?: boolean; third?: boolean; configures?: boolean } = {}) {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' }, mumLaptop: { key: LAPTOP, owner: 'mum' } }); s.standardFamily();
  listDevices(s, 'mum', TABLET); if (!o.unlisted) listDevices(s, 'mum', LAPTOP);
  s.bindChild('mumPhone', TABLET);
  const { sealWith } = s.fx;
  if (o.configures) s.fx.sealWith = (key, owner, tierName, content, counter) => {
    const v = s.fx.vaults[owner], tierId = v.tiers[tierName]!, later = epochId(2, v.root);
    return sealFact({ key, tierId, epochId: later, tierKey: tierKey(v.root, later, tierId), content: { v: 1, ...content } as never, counter, createdAt: NOW, rng: insecureSeededRng('bound later') });
  };
  s.bindChild('mumPhone', LAPTOP); s.fx.sealWith = sealWith;
  if (o.configures) s.fact(LAPTOP, 'sam', 'keepers', { type: 'vault.config', item: s.fx.vaults.sam.vaultId, op: 'create', set: { vault: s.fx.vaults.sam.vaultId, roots: {}, tiers: {} } });
  s.batch('mumPhone');
  const { mum } = s.fx.vaults, { dad } = s.fx.vaults, keys = memoryKeyStore(), store = memoryStore(), device = s.fx.devices.dadPhone, tier = mum.tiers.family!;
  const e1 = epochId(1, mum.root), e2 = epochId(2, mum.root), right = (epoch: string) => toHex(tierKey(mum.root, epoch, tier));
  /** An entry of a device of Mum's under an epoch, sealed with any key. */
  const entry = (by: DeviceKey, n: number, epoch: string, key: string, counter: number) => sealFact({ key: by, tierId: tier, epochId: epoch, tierKey: fromHex(key, 32), counter, createdAt: NOW, rng: insecureSeededRng(`entry ${n}`),
    content: { v: 1, l: String(9000 + n), type: 'entry', item: n.toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } } as never });
  // Her own removals of the two, signed by her identity and saved under the first epoch, where their bindings lie (02 §4): made now, received when a test says so.
  const listed = [...s.events], removals = new Map([TABLET, LAPTOP].map((gone) => [gone, s.removeByIdentity('mumPhone', gone, 'mum', '0')]));
  const phoneAt = Math.max(...s.events.filter((e) => e.pubkey === s.fx.devices.mumPhone.pubkey).map((e) => readFactTags(e)!.counter));
  const hers = entry(s.fx.devices.mumPhone, 1, e2, right(e2), phoneAt + 1), made = entry(TABLET, 2, e2, OTHER, 1), third = entry(LAPTOP, 3, e2, OTHER, 1), next = entry(s.fx.devices.mumPhone, 4, e2, right(e2), phoneAt + 2);
  await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
  if (o.configures) await keys.put(rootKeyName(s.fx.vaults.sam.vaultId, rootFingerprint(s.fx.vaults.sam.root)), fromHex(s.fx.vaults.sam.root, 32));
  await store.commit({ events: { put: [...listed, hers, made, ...(o.third ? [third] : [])].map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const open = async () => { const core = await openFathom({ store, keyStore: keys, device, person: s.fx.people.dad.pubkey, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('give way'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(core); return core; };
  let f = await open(), n = 0;
  const binding = f.snapshot()!.ledger.devices.get(device.pubkey)!.bindingFactId;
  /** A key message for Dad's phone from a device of Mum's. */
  const message = (by: DeviceKey, epochs: Record<string, string>) => {
    const rng = insecureSeededRng(`give way ${++n}`), ephemeral = newDeviceKey(rng), key = nip44.getConversationKey(by.secretKey, device.pubkey), outer = nip44.getConversationKey(ephemeral.secretKey, device.pubkey);
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', device.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: mum.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, by.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, by.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', device.pubkey]], content: nip44.encrypt(wireJson(seal), outer, rng.bytes(32)) }, ephemeral.secretKey));
  };
  const offer = async (wire: string) => { trials.count = 0; const r = await f.acceptDeviceEpochEnvelope(wire, { expectedRecord: f.snapshot()!.ledger.record.eventId }); return r.kind === 'accepted' ? 'accepted' : `${r.kind} ${r.reason}`; };
  const remove = async (gone: DeviceKey) => f.receive([removals.get(gone)!]);
  const reads = () => { const status = f.snapshot()!.ledger.status; return { hers: status.get(hers.id)?.kind === 'accepted', made: status.get(made.id)?.kind === 'accepted' }; };
  /** What the laptop wrote under the key nobody made. */
  const thirdReads = () => f.snapshot()!.ledger.status.get(third.id)?.kind === 'accepted';
  const live = (key: DeviceKey) => f.snapshot()!.ledger.devices.get(key.pubkey)?.cut === null;
  const reopen = async () => { await f.close(); f = await open(); };
  const bringers = async () => readBringers(await keys.get(epochBringersName(tier)));
  return { s, keys, store, tier, e1, e2, right, message, offer, remove, reads, next, thirdReads, live, reopen, bringers, core: () => f, phone: s.fx.devices.mumPhone, hers, made,
    rightful: () => message(s.fx.devices.mumPhone, { [e1]: right(e1), [e2]: right(e2) }), madeUp: (key = OTHER) => message(TABLET, { [e1]: right(e1), [e2]: key }) };
}
type Harness = Awaited<ReturnType<typeof harness>>;
const NEITHER = { hers: false, made: false };

describe('a different key for an epoch this phone already has a key for', () => {
  it('is held while the device that brought the one it has still counts, and taken in once that device is removed: what the old key opened is gone', async () => {
    const h = await harness(), wire = h.rightful();
    expect(await h.offer(h.madeUp())).toBe('accepted'); expect(h.reads()).toEqual({ hers: false, made: true });
    expect(await h.offer(wire)).toBe('held key-conflict'); expect(h.reads()).toEqual({ hers: false, made: true });
    await h.remove(TABLET); expect(h.live(TABLET)).toBe(false); expect(await h.core().heldKeyDevices()).toEqual([h.phone.pubkey]);
    expect(await h.offer(wire)).toBe('accepted'); expect(h.reads()).toEqual({ hers: true, made: false }); expect(await h.core().heldKeyDevices()).toEqual([]);
    await h.reopen(); expect(h.reads()).toEqual({ hers: true, made: false });
    expect(await h.offer(h.madeUp(SECOND))).toBe('held sender-removed'); expect(h.reads()).toEqual({ hers: true, made: false });
  });
  it('is kept with its message over a reopening, for as long as its device counts', async () => {
    const h = await harness(), wire = h.rightful();
    await h.offer(h.madeUp()); expect(await h.core().heldKeyDevices()).toEqual([]); await h.offer(wire); await h.reopen();
    expect((await h.core().heldKeyMessages()).map((x) => x.wire)).toEqual([wire]); expect(await h.core().heldKeyDevices()).toEqual([h.phone.pubkey]);
    await h.remove(TABLET); await h.reopen();
    const held = await h.core().heldKeyMessages(); expect(held.map((x) => x.wire)).toEqual([wire]);
    expect(await h.offer(held[0]!.wire)).toBe('accepted'); expect(h.reads()).toEqual({ hers: true, made: false });
    await h.offer(wire); expect(await h.core().heldKeyMessages()).toEqual([]); expect(await h.core().heldKeyDevices()).toEqual([]);
  });
  it('never replaces the key of a device that still counts, however often it is sent', async () => {
    const h = await harness();
    expect(await h.offer(h.rightful())).toBe('accepted');
    for (let n = 0; n < 3; n++) expect(await h.offer(h.madeUp())).toBe('held key-conflict');
    expect(h.reads()).toEqual({ hers: true, made: false });
    // The tablet's own key doesn't give way to another one of its own either.
    const other = await harness(); await other.offer(other.madeUp());
    expect(await other.offer(other.madeUp(SECOND))).toBe('held key-conflict'); expect(other.reads()).toEqual({ hers: false, made: true });
  });
  it('never replaces it on the word of what the different key itself opens: a removal only that key shows counts for nothing here', async () => {
    const h = await harness(); await h.offer(h.rightful());
    // A removal of Mum's phone, signed by her identity and sealed by the tablet under the key it made up.
    const removal = h.s.fx.signAs('mum', { kind: 4469, created_at: NOW, tags: [['p', h.phone.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
    const { deviceItemId } = await import('../facts/fields');
    const fact = sealFact({ key: TABLET, tierId: h.tier, epochId: h.e2, tierKey: fromHex(OTHER, 32), counter: 2, createdAt: NOW, rng: insecureSeededRng('hidden removal'),
      content: { v: 1, l: '9100', type: 'device', item: deviceItemId(h.phone.pubkey), op: 'edit', set: { removal: { by: 'identity', cut: '0', event: removal } } } as never });
    await h.core().receive([fact]);
    expect(await h.offer(h.madeUp())).toBe('held key-conflict');
    expect([h.live(h.phone), h.reads()]).toEqual([true, { hers: true, made: false }]);
  });
  it('from a removed device is laid by, and not offered while it stays removed', async () => {
    const h = await harness(); await h.offer(h.rightful()); await h.remove(TABLET);
    expect(await h.offer(h.madeUp())).toBe('held sender-removed'); expect(await h.core().heldKeyMessages()).toEqual([]); expect(h.reads()).toEqual({ hers: true, made: false });
  });
  it('is opened again with the new key all that lies under it at once, whoever wrote it', async () => {
    // The laptop isn't listed, so what it wrote doesn't keep the key.
    const h = await harness({ third: true, unlisted: true }), wire = h.rightful(); await h.offer(h.madeUp()); expect(h.thirdReads()).toBe(true);
    await h.remove(TABLET); expect(h.thirdReads()).toBe(true);
    expect(await h.offer(wire)).toBe('accepted'); expect([h.thirdReads(), h.live(LAPTOP)]).toEqual([false, true]);
    // And stays so with the next change, which is taken in without opening everything again.
    await h.core().receive([h.next]); expect(h.core().snapshot()!.ledger.status.get(h.next.id)?.kind).toBe('accepted'); expect(h.thirdReads()).toBe(false);
  });
  it('from a device that doesn\'t count itself never takes the place of a removed one\'s, and costs no trial', async () => {
    for (const unlisted of [true, false]) {
      const h = await harness({ unlisted }); await h.offer(h.madeUp()); await h.remove(TABLET); if (!unlisted) await h.remove(LAPTOP);
      expect(await h.offer(h.message(LAPTOP, { [h.e1]: h.right(h.e1), [h.e2]: SECOND }))).toBe(unlisted ? 'held missing-proof' : 'held sender-removed');
      expect([trials.count, h.reads(), (await h.core().heldKeyMessages()).length]).toEqual([0, { hers: false, made: false }, 0]);
    }
  });
  it('replaces a key whose bringer isn\'t known unless something a device that counts wrote opens with it', async () => {
    const h = await harness({ third: true }); await h.offer(h.madeUp()); await h.keys.delete(epochBringersName(h.tier));
    expect(await h.offer(h.rightful())).toBe('held key-conflict');
    await h.remove(TABLET); expect(await h.offer(h.rightful())).toBe('held key-conflict');
    await h.remove(LAPTOP); expect(await h.offer(h.rightful())).toBe('accepted'); expect(h.reads()).toEqual({ hers: true, made: false });
  });
  it('replaces one that came with the set-up in the same way, and the phone opens again afterwards', async () => {
    const h = await harness();
    await h.keys.put(epochKeyName(h.tier, h.e1), fromHex(h.right(h.e1), 32)); await h.keys.put(epochKeyName(h.tier, h.e2), fromHex(OTHER, 32));
    await h.keys.put(epochIndexName(h.tier), new TextEncoder().encode(JSON.stringify([h.e1, h.e2]))); await h.reopen();
    expect(h.reads()).toEqual({ hers: false, made: true });
    expect(await h.offer(h.rightful())).toBe('held key-conflict');
    await h.remove(TABLET); expect(await h.offer(h.rightful())).toBe('accepted'); expect(h.reads()).toEqual({ hers: true, made: false });
    await h.reopen(); expect(h.reads()).toEqual({ hers: true, made: false });
  });
  it('a stop between the writes leaves the phone readable, and the message is there to be taken in again', async () => {
    const h = await harness(), wire = h.rightful(), put = h.keys.put.bind(h.keys);
    await h.offer(h.madeUp()); await h.offer(wire); await h.remove(TABLET);
    h.keys.put = async (name, bytes) => { if (name === `epoch-set:${h.tier}`) throw new Error('stopped'); await put(name, bytes); };
    expect(await h.offer(wire)).toBe('refused storage-error');
    h.keys.put = put; await h.reopen();
    const held = await h.core().heldKeyMessages(); expect(held.map((x) => x.wire)).toEqual([wire]);
    expect(await h.offer(wire)).toBe('accepted'); expect(h.reads()).toEqual({ hers: true, made: false });
  });
});

describe('a right key that makes another configuration readable', () => {
  it('takes the place of a removed device\'s in every round of the trial, within the same number of trials', async () => {
    const h = await harness({ configures: true }), wire = h.rightful(), configured = () => foldedConfigs(h.core().snapshot()!).has(h.s.fx.vaults.sam.vaultId);
    expect(await h.offer(h.madeUp())).toBe('accepted'); expect(await h.offer(wire)).toBe('held key-conflict'); await h.remove(TABLET); expect(configured()).toBe(false);
    expect(await h.offer(wire)).toBe('accepted'); expect([configured(), h.reads()]).toEqual([true, { hers: true, made: false }]);
    expect(trials.count).toBeGreaterThan(3); expect(trials.count).toBeLessThanOrEqual(MOST_TRIALS);
  });
});

describe('what a sender can cause', () => {
  it('no trial for a message that is held for a different key, whoever sends it and however often; no more than any delivery for the one that replaces it', async () => {
    const h = await harness(), wire = h.rightful(); await h.offer(h.madeUp());
    for (const w of [wire, ...Array.from({ length: 5 }, (_, n) => h.madeUp((n + 1).toString(16).padStart(64, '0')))]) { expect(await h.offer(w)).toBe('held key-conflict'); expect(trials.count).toBe(0); }
    await h.remove(TABLET); await h.offer(wire); expect(trials.count).toBeGreaterThan(0); expect(trials.count).toBeLessThanOrEqual(MOST_TRIALS);
  });
  it('one device keeps only its newest few messages held, and never pushes out another\'s', async () => {
    const h = await harness(), wire = h.rightful(); await h.offer(h.madeUp()); await h.offer(wire);
    const many = Array.from({ length: HELD_PER_DEVICE + 3 }, (_, n) => h.madeUp((n + 1).toString(16).padStart(64, '0'))); for (const w of many) await h.offer(w);
    const held = (await h.core().heldKeyMessages()).map((x) => x.wire);
    expect(held).toContain(wire); expect(new Set(held)).toEqual(new Set([wire, ...many.slice(3)]));
  });
  it('a device that isn\'t listed can\'t push a listed one\'s held message out, however many of its own lie here', async () => {
    const h = await harness({ unlisted: true }); await h.offer(h.madeUp());
    const { EPOCH_WRAP_MAX_ROWS } = await import('./device-epoch-held');
    const junk = Array.from({ length: EPOCH_WRAP_MAX_ROWS + 1 }, () => JSON.parse(h.message(LAPTOP, { [h.e1]: h.right(h.e1) })) as VerifiedEvent);
    await h.store.commit({ events: { put: junk.map((e) => row(e)) } });
    expect(await h.offer(h.rightful())).toBe('held key-conflict'); expect(await h.core().heldKeyMessages()).toHaveLength(1);
  });
});
