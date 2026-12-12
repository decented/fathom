import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import type { OpenResult } from '../events/seal';
import { wireJson } from '../events/wire';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';
import { buildEpochTrialLedger } from './epoch-trial';
import type { SessionOutbox } from './outbox-session';

type Scenario = ReturnType<typeof scenario>;
const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const carry = (s: Scenario, by: DeviceKey, record: VerifiedEvent) => s.fact(by, 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record } });

/** A genuine chain the device has not caught up to: v3 (the managing guardian's) hands over to a new guardian, and v4, signed by that guardian, leaves `removed` out of the family.
 * The accepted record (v2) does not list v4's signer. */
function laterVersions(s: Scenario, removed: 'mum' | 'dad') {
  const gran = newDeviceKey(insecureSeededRng('listed-signers-gran')), granDevice = newDeviceKey(insecureSeededRng('listed-signers-gran-device'));
  const v2 = JSON.parse(s.fx.recordEvent.content), granMember = { pubkey: gran.pubkey, name: 'Gran', colour: 'purple' };
  const v3 = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...v2, version: 3, handover_to: gran.pubkey, guardians: [...v2.guardians, granMember] }) });
  const out = s.fx.people[removed].pubkey, rest = Object.fromEntries(Object.entries(v2.devices as Record<string, string[]>).filter(([person]) => person !== out));
  const v4 = signDeterministic({ kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...v2, version: 4, managing: gran.pubkey,
    guardians: [...v2.guardians.filter((member: { pubkey: string }) => member.pubkey !== out), granMember],
    vaults: v2.vaults.filter((vault: { pubkey: string }) => vault.pubkey !== out), devices: rest }) }, gran.secretKey);
  return { v3, v4, granDevice };
}
/** The checker's probe: a key that holds the tier key, with a record `v:2`, `version:999`, signed by itself. It parses as a later version from an unknown format. */
function selfSigned(s: Scenario, key: DeviceKey) {
  return signDeterministic({ kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ v: 2, family_id: s.fx.familyId, version: 999 }) }, key.secretKey);
}

/** Dad's device, holding the accepted v2, receiving Mum's `family` keys from Mum's phone. */
async function receiver(setup: (s: Scenario) => void = () => {}, extra: Record<string, { key: DeviceKey; owner: 'mum' }> = {}) {
  const s = scenario(extra); s.standardFamily(); setup(s);
  const keys = memoryKeyStore(), locks = inProcessLocks(), dad = s.fx.vaults.dad, store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, locks, clock: fixedClock(NOW), rng: insecureSeededRng('listed-signers-receive'),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  const head = () => f.snapshot()!.ledger.record.eventId;
  const wrap = (nonce: string) => {
    const source = s.fx.devices.mumPhone, target = s.fx.devices.dadPhone, v = s.fx.vaults.mum, tier = v.tiers.family!, rng = insecureSeededRng('listed-signers-envelope-' + nonce), ephemeral = newDeviceKey(rng);
    const binding = f.snapshot()!.ledger.devices.get(target.pubkey)!.bindingFactId, key = nip44.getConversationKey(source.secretKey, target.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, target.pubkey);
    const epoch = epochId(1, v.root), bytes = tierKey(v.root, epoch, tier), epochs = { [epoch]: toHex(bytes) }; bytes.fill(0);
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', target.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, source.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, source.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', target.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
  };
  const accept = (nonce = 'first') => f.acceptDeviceEpochEnvelope(wrap(nonce), { expectedRecord: head() });
  return { s, f, store, keys, head, accept, tier: s.fx.vaults.mum.tiers.family!, epoch: epochId(1, s.fx.vaults.mum.root) };
}

/** Mum's phone, holding the accepted v2, fanning out her `family` keys to the other members' devices. */
async function rotator(setup: (s: Scenario) => void = () => {}, extra: Record<string, { key: DeviceKey; owner: 'mum' }> = {}) {
  const s = scenario(extra); s.standardFamily(); setup(s);
  const v = s.fx.vaults.mum, dad = s.fx.vaults.dad;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: { [v.tiers.family!]: { name: 'family', epochs: [{ id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }] } } } });
  const keys = memoryKeyStore(), locks = inProcessLocks(), store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const recipientEpoch = epochId(1, dad.root), key = tierKey(dad.root, recipientEpoch, dad.tiers.family!);
  await keys.put(epochKeyName(dad.tiers.family!, recipientEpoch), key); key.fill(0);
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: v.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, locks, device: s.fx.devices.mumPhone, person: v.owner, signer: null, rng: insecureSeededRng('listed-signers-fanout'), clock: fixedClock(NOW),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  const head = () => f.snapshot()!.ledger.record.eventId;
  const run = () => f.ensureFamilyEpochFanout({ expectedRecord: head() });
  /** Each stored wrap, by the device it is addressed to. */
  const wraps = async () => (await store.events()).filter(value => value.kind === 1059).map(value => ({ id: value.id, to: (JSON.parse(value.wire) as VerifiedEvent).tags[0]![1]! }));
  return { s, f, store, keys, head, run, wraps };
}

describe('a record only an unlisted key signed holds no epoch delivery or fan-out (04 §6, 02 §3)', () => {
  const bound = newDeviceKey(insecureSeededRng('listed-signers-removed'));
  const variants = [
    ['an unbound key that holds the tier key', (s: Scenario) => { const key = newDeviceKey(insecureSeededRng('listed-signers-stranger')); carry(s, key, selfSigned(s, key)); }],
    ['a removed device', (s: Scenario) => { s.selfBind(bound); s.removeByIdentity('mumPhone', bound, 'mum', '0'); carry(s, bound, selfSigned(s, bound)); }],
  ] as const;
  it.each(variants)('receive: the delivery is accepted with the record from %s stored', async (_, plant) => {
    const h = await receiver(plant, { old: { key: bound, owner: 'mum' } });
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(true);
  });
  it.each(variants)('fan-out: the keys are staged with the record from %s stored', async (_, plant) => {
    const h = await rotator(plant, { old: { key: bound, owner: 'mum' } });
    expect(await h.run()).toMatchObject({ kind: 'committed' });
  });
  it('a new device’s install proof stays strict: the same record holds it', async () => {
    const s = scenario(), stranger = newDeviceKey(insecureSeededRng('listed-signers-strict')); s.standardFamily(); carry(s, stranger, selfSigned(s, stranger));
    const h = await receiver(), snapshot = h.f.snapshot()!;
    const args = { snapshot, events: s.events, barriers: [], keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex, caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() }, scope: new OpeningScope() };
    expect(() => buildEpochTrialLedger(args)).toThrow(expect.objectContaining({ reason: 'missing-record' }));
    expect(() => buildEpochTrialLedger({ ...args, listedSigners: true })).not.toThrow();
  });
});

describe('the accepted risk: a real later version from an unlisted signer, its predecessors not here yet', () => {
  it('receive: a delivery from a sender that version cut is accepted; once the predecessors arrive the device stands on that version, refuses that sender, and loses nothing', async () => {
    let later!: ReturnType<typeof laterVersions>;
    const h = await receiver(s => { later = laterVersions(s, 'mum'); carry(s, later.granDevice, later.v4); });
    expect(h.f.snapshot()!.ledger.record.version).toBe(2);
    // The window: v4 is stored and says Mum is out, but it cannot be told from anyone's self-signed record until v3 arrives.
    expect(await h.accept('in-the-window')).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(true);
    expect(h.f.snapshot()!.ledger.record.version).toBe(2);
    const capsule = await h.keys.get(`epoch-set:${h.tier}`); expect(capsule).not.toBeNull();
    const held = new Set([...(await h.store.events()), ...(await h.store.parked())].map(value => value.id));
    // Converges: the predecessor arrives, and the chain moves on by itself.
    const carrier = carry(h.s, later.granDevice, later.v3);
    await h.f.receive([carrier]);
    expect(h.f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3, 4]);
    expect(h.f.snapshot()!.ledger.record.guardians.some(member => member.pubkey === h.s.fx.people.mum.pubkey)).toBe(false);
    // Nothing lost: the keys stay in the capsule and every row stays held.
    expect(await h.keys.get(`epoch-set:${h.tier}`)).toEqual(capsule);
    const after = new Set([...(await h.store.events()), ...(await h.store.parked())].map(value => value.id));
    for (const id of held) expect(after.has(id)).toBe(true);
    // And from here that sender is refused.
    expect(await h.accept('after-the-window')).toEqual({ kind: 'refused', reason: 'unsupported-scope' });
  });

  it('fan-out: keys are staged for a recipient that version cut; once the predecessors arrive they are not sent if still queued, and no new keys are staged for it', async () => {
    let later!: ReturnType<typeof laterVersions>;
    const h = await rotator(s => { later = laterVersions(s, 'dad'); carry(s, later.granDevice, later.v4); });
    const dadPhone = h.s.fx.devices.dadPhone.pubkey;
    expect(await h.run()).toMatchObject({ kind: 'committed' });
    const staged = (await h.wraps()).find(value => value.to === dadPhone)!;
    expect(staged).toBeDefined();
    // The window: a wrap to a device v4 cut has its proof, so if the outbox reaches a relay now, that device gets these keys. This is the accepted risk.
    const port = h.f.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id;
    expect(await port.inspectEpochPublication({ expectedRecord: h.head(), wrapId: staged.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence', recipient: dadPhone });
    // Converges: the predecessor arrives.
    const carrier = carry(h.s, later.granDevice, later.v3);
    await h.f.receive([carrier]);
    expect(h.f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3, 4]);
    // A wrap still queued no longer has a proof, and stays held rather than being lost.
    expect(await port.inspectEpochPublication({ expectedRecord: h.head(), wrapId: staged.id, endpoint })).toEqual({ kind: 'refused', reason: 'superseded' });
    expect((await h.wraps()).map(value => value.id)).toContain(staged.id);
    // What is staged from here, and what the publisher sends, leave that device out: `app/epoch-listed-signers-stage.test.ts`.
  });

  it('a later version a guardian the accepted record lists signed still holds both, as it did', async () => {
    const version = (s: Scenario) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(s.fx.recordEvent.content), version: 4 }) });
    const r = await receiver(s => { carry(s, s.fx.devices.mumPhone, version(s)); });
    expect(await r.accept()).toEqual({ kind: 'held', reason: 'missing-record' });
    const f = await rotator(s => { carry(s, s.fx.devices.mumPhone, version(s)); });
    expect(await f.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  });
});
