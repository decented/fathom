import { getEventHash } from 'nostr-tools/pure';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { prepareWrapOriginFixture } from '../../../../test/fixtures/wrap-origin';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import * as nip44 from 'nostr-tools/nip44';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { epochBringersName, readBringers } from '../keys/epoch-bringers';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, outboxKeyOf, type EventRow, type OutboxRow, type Store } from '../store/store';
import { EPOCH_HELD_MAX_ROWS, EPOCH_WRAP_MAX_ROWS } from './device-epoch-held';
import type { SessionOutbox } from './outbox-session';

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
const fixtures: Awaited<ReturnType<typeof prepareWrapOriginFixture>>[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); for (const h of fixtures.splice(0)) await h.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

/** Anyone can publish these: a kind 1059 addressed to the device key, with nothing this key can open. The signature costs milliseconds and no proof checks a stored row's, so a large number go in unsigned. */
function junk(count: number, to: string, size = 64, label = 'junk'): EventRow[] {
  const pubkey = 'aa'.repeat(32), content = 'x'.repeat(size);
  return Array.from({ length: count }, (_, index) => {
    const event = { kind: 1059, pubkey, created_at: NOW - index, tags: [['p', to]], content: `${label}${index}${content}` };
    const id = getEventHash(event), wire = wireJson({ ...event, id, sig: '00'.repeat(64) } as unknown as VerifiedEvent);
    return { id, wire, kind: 1059, author: pubkey, v: null, c: null, authored: false, storedAt: NOW };
  });
}

/** What a device of the family really sent this one: a wrap whose seal a bound device signed. Its body does not matter for what it counts as. */
function fromFamily(source: DeviceKey, to: string, nonce: string): EventRow {
  const rng = insecureSeededRng('stranger-wraps-family-' + nonce), ephemeral = newDeviceKey(rng), key = nip44.getConversationKey(source.secretKey, to), outerKey = nip44.getConversationKey(ephemeral.secretKey, to);
  const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', to]], content: nip44.encrypt('{}', key, rng.bytes(32)) }, source.secretKey);
  const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, source.secretKey);
  const outer = signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', to]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey);
  key.fill(0); outerKey.fill(0); ephemeral.secretKey.fill(0);
  return row(outer);
}

/** What anybody can send: a wrap whose seal names a device of the family as its author, with a signature that isn't that device's. */
function named(sender: string, to: string, nonce: string): EventRow {
  const rng = insecureSeededRng('stranger-wraps-named-' + nonce), ephemeral = newDeviceKey(rng), outerKey = nip44.getConversationKey(ephemeral.secretKey, to);
  const seal = { kind: 13, pubkey: sender, created_at: NOW, tags: [], content: 'x' }, wire = wireJson({ ...seal, id: getEventHash(seal), sig: '00'.repeat(64) } as unknown as VerifiedEvent);
  return row(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', to]], content: nip44.encrypt(wire, outerKey, rng.bytes(32)) }, ephemeral.secretKey));
}

/** Dad's device receiving Mum's `family` keys from Mum's phone. */
async function receiver(tablet?: { key: DeviceKey; listed: boolean }) {
  const s = scenario(tablet ? { tablet: { key: tablet.key, owner: 'mum' } } : {}); s.standardFamily(); if (tablet?.listed) listDevices(s, 'mum', tablet.key);
  const keys = memoryKeyStore(), locks = inProcessLocks(), dad = s.fx.vaults.dad, store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, locks, clock: fixedClock(NOW), rng: insecureSeededRng('stranger-wraps-receive'),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  const to = s.fx.devices.dadPhone.pubkey;
  const wrap = (nonce: string, epochs = [1], sender: DeviceKey = s.fx.devices.mumPhone) => {
    const v = s.fx.vaults.mum, tier = v.tiers.family!, rng = insecureSeededRng('stranger-wraps-envelope-' + nonce), ephemeral = newDeviceKey(rng);
    const binding = f.snapshot()!.ledger.devices.get(to)!.bindingFactId, key = nip44.getConversationKey(sender.secretKey, to), outerKey = nip44.getConversationKey(ephemeral.secretKey, to);
    const body = Object.fromEntries(epochs.map(n => { const epoch = epochId(n, v.root), bytes = tierKey(v.root, epoch, tier), hex = toHex(bytes); bytes.fill(0); return [epoch, hex]; }));
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', to], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: body } }), key, rng.bytes(32)) }, sender.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, sender.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', to]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
  };
  const accept = (wire: string) => f.acceptDeviceEpochEnvelope(wire, { expectedRecord: f.snapshot()!.ledger.record.eventId });
  return { s, f, store, keys, to, wrap, accept };
}

/** Mum's phone staging her `family` keys. */
async function rotator() {
  const s = scenario(); s.standardFamily();
  const v = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: { [v.tiers.family!]: { name: 'family', epochs: [{ id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }] } } } });
  const keys = memoryKeyStore(), locks = inProcessLocks(), store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const recipientEpoch = epochId(1, dad.root), key = tierKey(dad.root, recipientEpoch, dad.tiers.family!);
  await keys.put(epochKeyName(dad.tiers.family!, recipientEpoch), key); key.fill(0);
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: v.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, locks, device: s.fx.devices.mumPhone, person: v.owner, signer: null, rng: insecureSeededRng('stranger-wraps-fanout'), clock: fixedClock(NOW),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  return { s, f, store, to: s.fx.devices.mumPhone.pubkey, run: () => f.ensureFamilyEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId }) };
}

const quantities = [
  ['255 wraps', () => ({ count: EPOCH_WRAP_MAX_ROWS - 1, size: 64 })],
  ['256 wraps', () => ({ count: EPOCH_WRAP_MAX_ROWS, size: 64 })],
  ['8 MiB of wraps', () => ({ count: 8, size: 1024 * 1024 + 1 })],
  ['more rows than the facts limit', () => ({ count: EPOCH_HELD_MAX_ROWS + 1, size: 16 })],
  ['more bytes than the facts limit', () => ({ count: 33, size: 1024 * 1024 + 1 })],
] as const;

describe('a stranger’s wraps can slow an epoch delivery or a fan-out, never stop it (05 §9, 02 §3)', { timeout: 240_000 }, () => {
  it.each(quantities)('receive: %s, then a delivery not yet stored', async (_, size) => {
    const h = await receiver(), { count, size: bytes } = size();
    await h.store.commit({ events: { put: junk(count, h.to, bytes) } });
    expect(await h.accept(h.wrap('after-junk'))).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });
  it.each(quantities)('receive: %s, then a delivery whose sender has not arrived is held and kept', async (_, size) => {
    const h = await receiver(), { count, size: bytes } = size(), wire = h.wrap('held-after-junk', [1], newDeviceKey(insecureSeededRng('stranger-wraps-unknown-sender')));
    await h.store.commit({ events: { put: junk(count, h.to, bytes) } });
    expect(await h.accept(wire)).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect((await h.store.events()).some(row => row.id === (JSON.parse(wire) as { id: string }).id)).toBe(true);
  });
  it.each(quantities)('fan-out: %s, then staging', async (_, size) => {
    const h = await rotator(), { count, size: bytes } = size();
    await h.store.commit({ events: { put: junk(count, h.to, bytes) } });
    expect(await h.run()).toMatchObject({ kind: 'committed' });
  });
  it.each(quantities)('publication and retry: %s stored after staging', async (_, size) => {
    const h = await prepareWrapOriginFixture(); fixtures.push(h);
    const port = h.core.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id, { count, size: bytes } = size();
    await h.store.commit({ events: { put: junk(count, h.s.fx.devices.mumPhone.pubkey, bytes) } });
    expect(await port.inspectEpochPublication({ expectedRecord: h.head, wrapId: h.epochRow.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence' });
    expect(await h.core.ensureFamilyEpochFanout({ expectedRecord: h.head })).toMatchObject({ kind: 'unchanged' });
  });
  it('facts still count: past their row limit the proof refuses, whoever wrote them', async () => {
    const h = await receiver();
    const facts = junk(EPOCH_HELD_MAX_ROWS + 1, h.to, 16).map((value): EventRow => ({ ...value, kind: 4460 }));
    await h.store.commit({ events: { put: facts } });
    expect(await h.accept(h.wrap('past-facts'))).toEqual({ kind: 'refused', reason: 'store-too-large' });
  });
  it('a delivery with nothing new in it says nothing of that size: the sender is noted for its keys, and a new key is still refused', async () => {
    const tablet = newDeviceKey(insecureSeededRng('stranger-wraps-tablet')), h = await receiver({ key: tablet, listed: true }), tier = h.s.fx.vaults.mum.tiers.family!, epoch = epochId(1, h.s.fx.vaults.mum.root);
    expect(await h.accept(h.wrap('before'))).toMatchObject({ kind: 'accepted', added: 1 });
    await h.store.commit({ events: { put: junk(EPOCH_HELD_MAX_ROWS + 1, h.to, 16).map((value): EventRow => ({ ...value, kind: 4460 })) } });
    const noted = async () => readBringers(await h.keys.get(epochBringersName(tier))), before = await noted(); await h.keys.delete(epochBringersName(tier));
    expect(await h.accept(h.wrap('again'))).toEqual({ kind: 'accepted', added: 0, refold: 'ready' }); expect(await noted()).toEqual(before);
    expect((await noted()).from[epoch]!.devices).toEqual([h.s.fx.devices.mumPhone.pubkey]);
    // From a listed one whose binding isn't here, it waits without a word, and nobody is noted; only a new key is what the size stands in the way of.
    expect(await h.accept(h.wrap('unread', [1], tablet))).toEqual({ kind: 'held', reason: 'missing-proof' }); expect(await noted()).toEqual(before);
    expect(await h.accept(h.wrap('more', [1, 2]))).toEqual({ kind: 'refused', reason: 'store-too-large' });
  });
  it('and a staged delivery is then refused for that size, not as something wrong with it', async () => {
    const h = await prepareWrapOriginFixture(); fixtures.push(h);
    const port = h.core.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id;
    await h.store.commit({ events: { put: junk(EPOCH_HELD_MAX_ROWS + 1, h.s.fx.devices.mumPhone.pubkey, 16).map((value): EventRow => ({ ...value, kind: 4460 })) } });
    expect(await port.inspectEpochPublication({ expectedRecord: h.head, wrapId: h.epochRow.id, endpoint })).toEqual({ kind: 'refused', reason: 'scope-too-large' });
  });
});

describe('a long-lived honest device (no attacker)', { timeout: 240_000 }, () => {
  /** Own wraps from rotations and set-ups (queue rows that are never retired for an epoch delivery), and what the family's devices have sent it. */
  async function lived(h: { store: Store; to: string }, from: DeviceKey, own: number, received: number) {
    const mine = junk(own, h.to, 64, 'own');
    const queue = mine.map((value): OutboxRow => ({ id: outboxKeyOf({ type: 'event', ref: value.id }), type: 'event', ref: value.id, createdAt: NOW, relays: {} }));
    const theirs = Array.from({ length: received }, (_, index) => fromFamily(from, h.to, String(index)));
    await h.store.commit({ events: { put: [...mine, ...theirs] }, outbox: { put: queue } });
  }
  it('a delivery from a proved sender is kept however many of its own and its family’s wraps it holds', async () => {
    const h = await receiver(); await lived(h, h.s.fx.devices.mumPhone, 300, 300);
    expect(await h.accept(h.wrap('long-lived'))).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });
  it('a delivery already stored by the live or paged lane is held without counting anything', async () => {
    const h = await receiver(), wire = h.wrap('stored-first', [1], newDeviceKey(insecureSeededRng('stranger-wraps-late-binding'))); await lived(h, h.s.fx.devices.mumPhone, 300, 300);
    await h.f.receive([JSON.parse(wire)]);
    expect(await h.accept(wire)).toEqual({ kind: 'held', reason: 'missing-proof' });
  });
  it('what remains: handed a held delivery directly, past 256 wraps this device must keep, it refuses that one (no lane does this)', async () => {
    const h = await receiver(), wire = h.wrap('direct', [1], newDeviceKey(insecureSeededRng('stranger-wraps-direct'))); await lived(h, h.s.fx.devices.mumPhone, 300, 0);
    expect(await h.accept(wire)).toEqual({ kind: 'refused', reason: 'scope-too-large' });
  });
  it('in that case an unbound sender’s wraps do not count, a bound family device’s do, and once that device is cut its wraps stop counting', async () => {
    const h = await receiver(), other = (nonce: string) => h.wrap(nonce, [1], newDeviceKey(insecureSeededRng('stranger-wraps-' + nonce)));
    await lived(h, newDeviceKey(insecureSeededRng('stranger-wraps-unbound')), 0, 260);
    expect(await h.accept(other('direct-2'))).toEqual({ kind: 'held', reason: 'missing-proof' });
    // Mum's phone becomes readable here with her keys.
    expect(await h.accept(h.wrap('first'))).toMatchObject({ kind: 'accepted' });
    await lived(h, h.s.fx.devices.mumPhone, 0, 260);
    expect(await h.accept(other('direct-3'))).toEqual({ kind: 'refused', reason: 'scope-too-large' });
    await h.f.receive([h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0')]);
    expect(h.f.snapshot()!.ledger.devices.get(h.s.fx.devices.mumPhone.pubkey)?.cut).not.toBeNull();
    expect(await h.accept(other('direct-4'))).toEqual({ kind: 'held', reason: 'missing-proof' });
  });
  it('nor do those of a bound device the record doesn’t list, or a stranger’s that only name a family device as their sender', async () => {
    const tablet = newDeviceKey(insecureSeededRng('stranger-wraps-unlisted')), h = await receiver({ key: tablet, listed: false }), other = (nonce: string) => h.wrap(nonce, [1], newDeviceKey(insecureSeededRng('stranger-wraps-' + nonce)));
    expect(await h.accept(h.wrap('first'))).toMatchObject({ kind: 'accepted' });
    await h.f.receive([h.s.bindChild('mumPhone', tablet)]); expect(h.f.snapshot()!.ledger.devices.has(tablet.pubkey)).toBe(true);
    await lived(h, tablet, 0, 260); expect(await h.accept(other('unlisted-1'))).toEqual({ kind: 'held', reason: 'missing-proof' });
    await h.store.commit({ events: { put: Array.from({ length: 260 }, (_, index) => named(h.s.fx.devices.mumPhone.pubkey, h.to, String(index))) } });
    expect(await h.accept(other('unlisted-2'))).toEqual({ kind: 'held', reason: 'missing-proof' });
  });
  it('fan-out and publication carry on with a store past 16,384 rows of its own wraps', async () => {
    const h = await rotator(); await lived(h, h.s.fx.devices.dadPhone, 100, 0);
    await h.store.commit({ events: { put: junk(EPOCH_HELD_MAX_ROWS + 1, h.to, 16, 'old') } });
    expect(await h.run()).toMatchObject({ kind: 'committed' });
  });
});
