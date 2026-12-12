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

/** What a stolen device with a live signer can make: a record `v:2`, `version:999`, signed as the listed guardian. It parses as a later version from an unknown format. */
const forgedAsMum = (s: Scenario) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ v: 2, family_id: s.fx.familyId, version: 999 }) });
/** A real later version of the managing guardian's. */
const version = (s: Scenario, n: number) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(s.fx.recordEvent.content), version: n }) });
const stolen = newDeviceKey(insecureSeededRng('carrier-cut-stolen')), extra = { stolen: { key: stolen, owner: 'mum' as const } };
/** Mum's phone bound a device, the device wrote something, then was cut at that batch. `before` runs while its facts are still within the coming cut, `after` once they are beyond it. */
function cutCarrier(s: Scenario, parts: { before?(s: Scenario): void; after?(s: Scenario): void }) {
  s.bindChild('mumPhone', stolen);
  s.fact(stolen, 'mum', 'family', { type: 'entry', item: 'cd'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written before it was stolen' } });
  parts.before?.(s);
  const closed = s.closeBy('mumPhone', stolen);
  parts.after?.(s);
  s.removeByIdentity('mumPhone', stolen, 'mum', closed.cut);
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

describe('a carrier beyond a cut holds nothing (02 §3, 04 §6)', () => {
  const forged = (s: Scenario) => cutCarrier(s, { after(s) { carry(s, stolen, forgedAsMum(s)); } });
  it('fan-out proceeds: a stolen device with a live signer signed `v:2 version:999` as Mum, and was then cut', async () => {
    const h = await rotator(forged, extra);
    const status = h.f.snapshot()!.ledger.devices.get(stolen.pubkey)!;
    expect(status.cut ?? status.cuts.length).toBeTruthy();
    expect(await h.run()).toMatchObject({ kind: 'committed' });
  });
  it('receiving a delivery proceeds on the same store, refold included', async () => {
    const h = await receiver(forged, extra);
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(true);
  });
  it('a new device’s install proof stays strict: the same carrier still holds it', async () => {
    const s = scenario(extra); s.standardFamily(); forged(s);
    const h = await receiver(), snapshot = h.f.snapshot()!;
    const args = { snapshot, events: s.events, barriers: [], keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex, caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() }, scope: new OpeningScope() };
    expect(() => buildEpochTrialLedger(args)).toThrow(expect.objectContaining({ reason: 'missing-record' }));
    expect(() => buildEpochTrialLedger({ ...args, listedSigners: true })).not.toThrow();
  });

  it('a real later version carried only by a device later cut, at or below the cut: still holds, and converges when its predecessor arrives', async () => {
    const within = (s: Scenario) => cutCarrier(s, { before(s) { carry(s, stolen, version(s, 4)); } });
    const f = await rotator(within, extra);
    expect(await f.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    await f.f.receive([carry(f.s, f.s.fx.devices.mumPhone, version(f.s, 3))]);
    expect(f.f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3, 4]);
    expect((await f.run()).kind).not.toBe('refused');
    const r = await receiver(within, extra);
    expect(await r.accept('in-the-hold')).toEqual({ kind: 'held', reason: 'missing-record' });
  });

  it('a real later version beyond the cut: does not hold, and once a live device carries it the chain moves on', async () => {
    const beyond = (s: Scenario) => cutCarrier(s, { after(s) { carry(s, stolen, version(s, 4)); } });
    const f = await rotator(beyond, extra);
    expect(f.f.snapshot()!.ledger.record.version).toBe(2);
    expect(await f.run()).toMatchObject({ kind: 'committed' });
    await f.f.receive([carry(f.s, f.s.fx.devices.mumPhone, version(f.s, 3)), carry(f.s, f.s.fx.devices.mumPhone, version(f.s, 4))]);
    expect(f.f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3, 4]);
    expect((await f.run()).kind).not.toBe('refused');
    const r = await receiver(beyond, extra);
    expect(await r.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });

  it('what remains: while the carrier has not been cut, the same record still holds both', async () => {
    const r = await receiver(s => { s.bindChild('mumPhone', stolen); carry(s, stolen, forgedAsMum(s)); }, extra);
    expect(await r.accept()).toEqual({ kind: 'held', reason: 'missing-record' });
    const f = await rotator(s => { s.bindChild('mumPhone', stolen); carry(s, stolen, forgedAsMum(s)); }, extra);
    expect(await f.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
  });

  /** The same stolen device beyond its cut, with the carrier sealed under a counter it already used, so the ledger refuses it (`duplicate-counter`) before it judges the cut. Reverts with 00338bf. */
  let reused = '';
  const beyondReusingCounter = (s: Scenario) => {
    s.bindChild('mumPhone', stolen);
    s.fact(stolen, 'mum', 'family', { type: 'entry', item: 'cd'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written before it was stolen' } });
    const closed = s.closeBy('mumPhone', stolen);
    const carrier = s.fx.sealWith(stolen, 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: forgedAsMum(s) }, l: '999999' }, 1);
    s.events.push(carrier); reused = carrier.id;
    s.removeByIdentity('mumPhone', stolen, 'mum', closed.cut);
  };

  it('a carrier beyond a cut that reuses a counter is refused, not beyond the cut, and holds neither fan-out nor delivery', async () => {
    const f = await rotator(beyondReusingCounter, extra);
    expect(f.f.snapshot()!.ledger.status.get(reused)).toEqual({ kind: 'refused', reason: 'duplicate-counter' });
    expect(await f.run()).toMatchObject({ kind: 'committed' });
    const r = await receiver(beyondReusingCounter, extra);
    expect(await r.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });

  it('a refused carrier whose author has no cut still holds: only a device already cut stops counting', async () => {
    const uncut = (s: Scenario) => {
      s.bindChild('mumPhone', stolen);
      s.fact(stolen, 'mum', 'family', { type: 'entry', item: 'cd'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written before it was stolen' } });
      s.batch(stolen); // Covered by a batch, so the entry is kept whichever event id is lower.
      const carrier = s.fx.sealWith(stolen, 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: forgedAsMum(s) }, l: '999999' }, 1);
      s.events.push(carrier); reused = carrier.id;
    };
    const f = await rotator(uncut, extra);
    expect(f.f.snapshot()!.ledger.status.get(reused)).toEqual({ kind: 'refused', reason: 'duplicate-counter' });
    expect(await f.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    const r = await receiver(uncut, extra);
    expect(await r.accept()).toEqual({ kind: 'held', reason: 'missing-record' });
  });

  it('a carrier beyond a cut later voided holds again until its predecessor arrives, and then the chain moves on', async () => {
    const owner = newDeviceKey(insecureSeededRng('carrier-cut-owner')), thief = newDeviceKey(insecureSeededRng('carrier-cut-thief')), both = { owner: { key: owner, owner: 'mum' as const }, thief: { key: thief, owner: 'mum' as const } };
    const f = await rotator(s => {
      s.bindChild('mumPhone', owner); s.bindChild('mumPhone', thief);
      s.fact(owner, 'mum', 'family', { type: 'entry', item: 'd0'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept' } });
      const closed = s.closeBy('mumPhone', owner);
      carry(s, owner, version(s, 4));
      s.batch(owner);
      s.fact(thief, 'mum', 'family', { type: 'entry', item: 'd1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'thief' } });
      s.removeByDevice(thief, owner, closed.cut); s.batch(thief);
    }, both);
    expect(f.f.snapshot()!.ledger.devices.get(owner.pubkey)!.cut).not.toBeNull();
    expect(await f.run()).toMatchObject({ kind: 'committed' });
    await f.f.receive([f.s.removeByIdentity('mumPhone', thief, 'mum', '0')]);
    expect(f.f.snapshot()!.ledger.devices.get(owner.pubkey)!.cut).toBeNull();
    expect(await f.run()).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    await f.f.receive([carry(f.s, f.s.fx.devices.mumPhone, version(f.s, 3))]);
    expect(f.f.snapshot()!.records.map(record => record.version)).toEqual([1, 2, 3, 4]);
    expect((await f.run()).kind).not.toBe('refused');
  });
});
