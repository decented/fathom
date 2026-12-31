import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { storeEpochKey } from '../keys/keyring';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';
import { epochRecipient } from './device-epoch-proof';
import { epochId, tierKey } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';

// A child's device receives its own `own` tier from a linked guardian's device (04 §5, 06 §6; M4 task 10): the sender is proved by its binding in that
// guardian's `family` tier, opened with `family` keys the child's device already holds, never by the delivered keys.

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

type Who = 'samPhone' | 'dadPhone' | 'mumPhone';
const AUDIENCE = 'a1'.repeat(16), CHILD_AUDIENCE = 'c1'.repeat(16);
/** A second device of Dad's, bound by his phone (02 §2): a device of a guardian who is not the vault's owner. */
const DAD_TABLET = newDeviceKey(insecureSeededRng('dad-tablet'));
async function harness(options: { recipient?: Who; noDadLink?: boolean; cutDad?: boolean; cutMum?: boolean; pendingMum?: boolean; noMumFamily?: boolean; childAudience?: boolean } = {}) {
  const s = scenario({ dadTablet: { key: DAD_TABLET, owner: 'dad' } }, options.noDadLink ? { noLink: [['sam', 'dad']] } : {});
  s.standardFamily();
  listDevices(s, 'dad', DAD_TABLET); s.bindChild('dadPhone', DAD_TABLET); s.batch('dadPhone');
  // Mum's vault also has an audience tier (09 §3), `a:<id>` in the record. `childAudience`: so does Sam's vault (no guardian's vault, so no audience of a guardian).
  const last = s.fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as { version: number; vaults: { pubkey: string; tiers: Record<string, string> }[] };
  body.version += 1;
  for (const vault of body.vaults) if (vault.pubkey === s.fx.people.mum.pubkey) vault.tiers[`a:${AUDIENCE}`] = AUDIENCE;
  if (options.childAudience) for (const vault of body.vaults) if (vault.pubkey === s.fx.people.sam.pubkey) vault.tiers[`a:${CHILD_AUDIENCE}`] = CHILD_AUDIENCE;
  s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + 1, tags: [], content: JSON.stringify(body) }));
  // Dad's identity removes his phone (cut at 0); Sam's devices were bound by Mum's phone, so they stay bound.
  if (options.cutDad) s.removeByIdentity('mumPhone', 'dadPhone', 'dad', '0');
  // Mum's identity removes her phone (cut at 0), written by Dad's phone into Mum's `family` tier.
  if (options.cutMum) s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0');
  // A removal of Mum's phone that no batch carries yet: pending, so the phone is still bound but named (04 §6).
  if (options.pendingMum) s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.devices.mumPhone.pubkey), op: 'edit', set: { removal: { by: 'device', cut: '0' } } });
  const recipient = options.recipient ?? 'samPhone', person = recipient === 'samPhone' ? 'sam' : recipient === 'mumPhone' ? 'mum' : 'dad';
  const keys = memoryKeyStore(), store = memoryStore(); stores.push(store);
  // The child's device holds what its setup data gave it: delivered keys of its `own` tier and of each guardian's `family` tier, never a root. An adult's
  // device here holds the same keys, so it reads Sam's device bindings as a guardian does (`noMumFamily`: not Mum's `family` keys yet).
  for (const [name, tierName] of [['sam', 'own'], ['mum', 'family'], ['dad', 'family']] as const) {
    const v = s.fx.vaults[name], tier = v.tiers[tierName]!, epoch = epochId(1, v.root), key = tierKey(v.root, epoch, tier);
    if (!(options.noMumFamily && name === 'mum')) await storeEpochKey(keys, tier, epoch, key);
    key.fill(0);
  }
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, device: s.fx.devices[recipient], person: s.fx.people[person].pubkey, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW),
    rng: insecureSeededRng('child-own-' + recipient), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
  cores.push(f);
  const head = () => f.snapshot()!.ledger.record.eventId;
  const sam = s.fx.vaults.sam, own = sam.tiers.own!;
  /** A delivery of Sam's `own` tier (or `tier` of `vault`), epochs `numbers`, from `sender` to the harness device, citing its current binding. */
  /** `sealBy`: a forged envelope, its seal signed by another key than the inner delivery's. */
  const wrap = (numbers: number[], sender: Who | 'tabletSam' | DeviceKey, nonce: string, which: { vault: typeof sam; tier: string } = { vault: sam, tier: own }, sealBy?: DeviceKey): string => {
    const source = typeof sender === 'string' ? s.fx.devices[sender] : sender, target = s.fx.devices[recipient], rng = insecureSeededRng('child-own-envelope-' + nonce), ephemeral = newDeviceKey(rng);
    const binding = f.snapshot()!.ledger.devices.get(target.pubkey)!.bindingFactId, sealer = sealBy ?? source;
    const key = nip44.getConversationKey(source.secretKey, target.pubkey), sealKey = nip44.getConversationKey(sealer.secretKey, target.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, target.pubkey);
    try {
      const { vault, tier } = which;
      const epochs = Object.fromEntries(numbers.map(n => { const epoch = epochId(n, vault.root), bytes = tierKey(vault.root, epoch, tier); try { return [epoch, toHex(bytes)]; } finally { bytes.fill(0); } }));
      const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', target.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: vault.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, source.secretKey);
      const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), sealKey, rng.bytes(32)) }, sealer.secretKey);
      return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', target.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
    } finally { key.fill(0); sealKey.fill(0); outerKey.fill(0); ephemeral.secretKey.fill(0); }
  };
  const accept = (wire: string) => f.acceptDeviceEpochEnvelope(wire, { expectedRecord: head() });
  const audience = { vault: s.fx.vaults.mum, tier: AUDIENCE };
  return { s, f, keys, wrap, accept, own, sam, audience };
}

describe('a child\'s own tier from a guardian\'s device (M4 task 10)', () => {
  it('accepts a new own epoch from each linked guardian\'s device, keeps it, and a replay changes no key access', async () => {
    const h = await harness();
    const second = epochId(2, h.sam.root);
    expect(h.f.canReadEpoch(h.own, second)).toBe(false);
    const wire = h.wrap([1, 2], 'mumPhone', 'mum');
    expect(await h.accept(wire)).toMatchObject({ kind: 'accepted', added: 1 });
    expect(h.f.canReadEpoch(h.own, second)).toBe(true);
    // The protected capsule names the child as recipient and vault owner, class `own`.
    const capsule = JSON.parse(new TextDecoder().decode((await h.keys.get(`epoch-set:${h.own}`))!)) as { tierClass: string; recipientPerson: string; vaultOwner: string };
    expect(capsule).toMatchObject({ tierClass: 'own', recipientPerson: h.s.fx.people.sam.pubkey, vaultOwner: h.s.fx.people.sam.pubkey });
    // A replay adds nothing and leaves the key-access revision alone (the live lane does not restart).
    const revision = h.f.keyAccessRevision;
    expect(await h.accept(wire)).toMatchObject({ kind: 'accepted', added: 0 });
    expect(h.f.keyAccessRevision).toBe(revision);
    // Dad, also linked, may deliver the same and newer epochs.
    expect(await h.accept(h.wrap([3], 'dadPhone', 'dad'))).toMatchObject({ kind: 'accepted', added: 1 });
  });

  it('refuses an own delivery from a non-guardian\'s device, an unknown device, an unlinked guardian or a cut device', async () => {
    const h = await harness();
    // Sam's other device is bound to Sam, not to a guardian.
    expect(await h.accept(h.wrap([2], 'tabletSam', 'tablet'))).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    // A key nobody bound is not proved: held until a binding is known.
    expect(await h.accept(h.wrap([2], newDeviceKey(insecureSeededRng('stranger')), 'stranger'))).toEqual({ kind: 'held', reason: 'missing-proof' });
    const unlinked = await harness({ noDadLink: true });
    expect(await unlinked.accept(unlinked.wrap([2], 'dadPhone', 'dad'))).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    const cut = await harness({ cutDad: true });
    expect(await cut.accept(cut.wrap([2], 'dadPhone', 'dad'))).toEqual({ kind: 'held', reason: 'sender-removed' });
    expect(cut.f.canReadEpoch(cut.own, epochId(2, cut.sam.root))).toBe(false);
  });

  it('refuses a child\'s own tier delivered to an adult\'s device', async () => {
    const h = await harness({ recipient: 'dadPhone' });
    expect(await h.accept(h.wrap([2], 'mumPhone', 'mum'))).toEqual({ kind: 'refused', reason: 'unsupported-scope' });
  });

  it('accepts a guardian\'s audience tier from that guardian\'s device only', async () => {
    const h = await harness();
    expect(h.f.canReadEpoch(AUDIENCE, epochId(1, h.audience.vault.root))).toBe(false);
    expect(await h.accept(h.wrap([1], 'mumPhone', 'mum-audience', h.audience))).toMatchObject({ kind: 'accepted', added: 1 });
    expect(h.f.canReadEpoch(AUDIENCE, epochId(1, h.audience.vault.root))).toBe(true);
    const capsule = JSON.parse(new TextDecoder().decode((await h.keys.get(`epoch-set:${AUDIENCE}`))!)) as { tierClass: string; vaultOwner: string };
    expect(capsule).toMatchObject({ tierClass: 'audience', vaultOwner: h.s.fx.people.mum.pubkey });
    // Dad's device does not attest Mum's tier.
    expect(await h.accept(h.wrap([2], 'dadPhone', 'dad-audience', h.audience))).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
  });
});

// Ruling 6 (06 §6, 09 §3): every guardian is a member of every other guardian's audience tiers, so another guardian's device accepts that tier from a live device
// bound to the vault's owner, proved by its binding in the owner's `family` tier opened with `family` keys already held. Anything else is refused or held.
describe('a guardian\'s audience tier on another guardian\'s device (Ruling 6)', () => {
  const first = (h: Awaited<ReturnType<typeof harness>>, n: number) => epochId(n, h.audience.vault.root);

  it('accepts every delivered epoch from a live device of the vault\'s owner, as an audience capsule for this guardian', async () => {
    const h = await harness({ recipient: 'dadPhone' });
    expect(h.f.canReadEpoch(AUDIENCE, first(h, 1))).toBe(false);
    expect(await h.accept(h.wrap([1, 2, 3], 'mumPhone', 'adult-audience', h.audience))).toMatchObject({ kind: 'accepted', added: 3 });
    for (const n of [1, 2, 3]) expect(h.f.canReadEpoch(AUDIENCE, first(h, n))).toBe(true);
    const capsule = JSON.parse(new TextDecoder().decode((await h.keys.get(`epoch-set:${AUDIENCE}`))!)) as { tierClass: string; recipientPerson: string; vaultOwner: string };
    expect(capsule).toMatchObject({ tierClass: 'audience', recipientPerson: h.s.fx.people.dad.pubkey, vaultOwner: h.s.fx.people.mum.pubkey });
  });

  it('refuses a person the record does not list, before anything else', async () => {
    const h = await harness({ recipient: 'dadPhone' }), stranger = newDeviceKey(insecureSeededRng('not-a-member')).pubkey;
    expect(() => epochRecipient(h.f.snapshot()!, stranger, h.s.fx.devices.dadPhone.pubkey)).toThrow(new DeviceEpochEnvelopeError('not-member'));
  });

  it('refuses the vault owner\'s own tier, a tier the record does not name as that vault\'s audience, and an audience of a child\'s vault', async () => {
    const own = await harness({ recipient: 'mumPhone' });
    expect(await own.accept(own.wrap([1], 'mumPhone', 'own-audience', own.audience))).toEqual({ kind: 'refused', reason: 'unsupported-scope' });
    const h = await harness({ recipient: 'dadPhone', childAudience: true });
    const mum = h.audience.vault;
    expect(await h.accept(h.wrap([1], 'mumPhone', 'private', { vault: mum, tier: mum.tiers.private! }))).toEqual({ kind: 'refused', reason: 'unsupported-scope' });
    expect(await h.accept(h.wrap([1], 'mumPhone', 'unnamed', { vault: mum, tier: 'b2'.repeat(16) }))).toEqual({ kind: 'refused', reason: 'unsupported-scope' });
    expect(await h.accept(h.wrap([1], 'mumPhone', 'child-vault', { vault: h.sam, tier: CHILD_AUDIENCE }))).toEqual({ kind: 'refused', reason: 'unsupported-scope' });
    expect(h.f.canReadEpoch(AUDIENCE, first(h, 1))).toBe(false);
  });

  it('refuses a sender bound to another guardian or to a child, a removed sender and a forged seal; holds an unknown sender', async () => {
    const h = await harness({ recipient: 'dadPhone' });
    // A device bound to Dad, a guardian but not the vault's owner.
    expect(await h.accept(h.wrap([1], DAD_TABLET, 'other-guardian', h.audience))).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    // A device bound to Sam, a child.
    expect(await h.accept(h.wrap([1], 'tabletSam', 'child-sender', h.audience))).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    // A key nobody bound: held until a binding is known.
    expect(await h.accept(h.wrap([1], newDeviceKey(insecureSeededRng('unknown-sender')), 'unknown', h.audience))).toEqual({ kind: 'held', reason: 'missing-proof' });
    // Mum's delivery inside a seal another key signed.
    expect(await h.accept(h.wrap([1], 'mumPhone', 'forged', h.audience, newDeviceKey(insecureSeededRng('forger'))))).toEqual({ kind: 'refused', reason: 'invalid-envelope' });
    expect(h.f.canReadEpoch(AUDIENCE, first(h, 1))).toBe(false);
    const removed = await harness({ recipient: 'dadPhone', cutMum: true });
    expect(await removed.accept(removed.wrap([1], 'mumPhone', 'removed-sender', removed.audience))).toEqual({ kind: 'held', reason: 'sender-removed' });
    // A sender a pending removal names is not taken either.
    const pending = await harness({ recipient: 'dadPhone', pendingMum: true });
    expect(await pending.accept(pending.wrap([1], 'mumPhone', 'pending-sender', pending.audience))).toEqual({ kind: 'refused', reason: 'sender-not-bound' });
    expect(pending.f.canReadEpoch(AUDIENCE, first(pending, 1))).toBe(false);
  });

  it('refuses a removed receiving device', async () => {
    const h = await harness({ recipient: 'dadPhone', cutDad: true });
    expect(await h.accept(h.wrap([1], 'mumPhone', 'removed-recipient', h.audience))).toEqual({ kind: 'refused', reason: 'recipient-not-bound' });
  });

  it('holds the delivery while the sender\'s binding cannot be opened with `family` keys already held (never with the delivered keys)', async () => {
    const h = await harness({ recipient: 'dadPhone', noMumFamily: true });
    expect(await h.accept(h.wrap([1], 'mumPhone', 'no-family-keys', h.audience))).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect(h.f.canReadEpoch(AUDIENCE, first(h, 1))).toBe(false);
  });
});
