import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { catchUpAuthors } from '../pipeline/rebuild';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';
import { inspectEpochHeld } from './device-epoch-held';

const NOW = 1800000000, DAY = 86_400, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

/** Dad's device, which holds none of Mum's keys yet, so Mum's phone is listed in the record but unbound here: its binding parks, as 04 §5 expects, until a delivery arrives. */
async function newGuardian() {
  const s = scenario(); s.standardFamily();
  const mumPhone = s.fx.devices.mumPhone, others = s.events.filter(event => event.pubkey !== mumPhone.pubkey), binding = s.events.filter(event => event.pubkey === mumPhone.pubkey);
  const keys = memoryKeyStore(), dad = s.fx.vaults.dad, store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
  await store.commit({ events: { put: others.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  // Each read a second later, so `since` puts the rows in the order they came; `skip` moves the clock on.
  let time = NOW;
  const f = await openFathom({ store, keyStore: keys, device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, locks: inProcessLocks(), clock: { nowSeconds: () => ++time }, rng: insecureSeededRng('parked-caps'),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  const tier = s.fx.vaults.mum.tiers.family!, epoch = epochId(1, s.fx.vaults.mum.root);
  const fact = (key: DeviceKey, n: number, size = 0) => signDeterministic({ kind: 4460, created_at: NOW + n, tags: [['v', tier], ['c', String(n)]], content: size ? String(n).padEnd(size, 'x') : String(n) }, key.secretKey);
  const open = async () => { const ready = await f.openFiniteFactReceive({}); if (ready.kind !== 'ready') throw Error(JSON.stringify(ready)); return ready.operation; };
  /** The catch-up order `catchUpRelay` uses: facts first, wraps after. */
  const ingest = async (events: readonly VerifiedEvent[]) => { const operation = await open(); const results = []; for (const event of events) results.push(await operation.ingest(wireJson(event))); operation.cancel(); return results; };
  /** What a comparison asks a relay for: what it holds that this cut does not name. */
  const fetched = async (relayHolds: readonly VerifiedEvent[]) => {
    const operation = await open(), cut = await operation.inventory(); if (cut.kind !== 'ready') throw Error(JSON.stringify(cut));
    const named = new Set(cut.inventory.points.map(point => point.id)), missing = relayHolds.filter(event => !named.has(event.id)); operation.cancel();
    return missing;
  };
  const wrap = (nonce: string) => {
    const target = s.fx.devices.dadPhone, v = s.fx.vaults.mum, rng = insecureSeededRng('parked-caps-envelope-' + nonce), ephemeral = newDeviceKey(rng);
    const bindingId = f.snapshot()!.ledger.devices.get(target.pubkey)!.bindingFactId, key = nip44.getConversationKey(mumPhone.secretKey, target.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, target.pubkey);
    const bytes = tierKey(v.root, epoch, tier), epochs = { [epoch]: toHex(bytes) }; bytes.fill(0);
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', target.pubkey], ['e', bindingId]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, mumPhone.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, mumPhone.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', target.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
  };
  const accept = (nonce: string) => f.acceptDeviceEpochEnvelope(wrap(nonce), { expectedRecord: f.snapshot()!.ledger.record.eventId });
  const held = async () => new Set([...(await store.events()), ...(await store.parked())].map(value => value.id));
  const ended = async () => {
    expect(f.canReadEpoch(tier, epoch)).toBe(true);
    expect(f.snapshot()!.ledger.devices.has(mumPhone.pubkey)).toBe(true);
    expect(await store.meta('parked-dropped')).toBeNull();
  };
  return { s, f, store, mumPhone, binding, fact, ingest, fetched, accept, held, ended, skip(seconds: number) { time += seconds; } };
}

describe('a binding pushed out while a device waits for keys comes back (05 §6 step 3)', { timeout: 240_000 }, () => {
  it('control: with the binding held, the delivery is accepted', async () => {
    const h = await newGuardian();
    await h.ingest(h.binding);
    expect(await h.accept('control')).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    await h.ended();
  });

  it('route A: 40 large facts from the same listed device push out nothing', async () => {
    const h = await newGuardian();
    await h.ingest(h.binding);
    for (let n = 1; n <= 40; n++) await h.f.receive([h.fact(h.mumPhone, 1000 + n, 262_144)]);
    for (const event of h.binding) expect(await h.held()).toContain(event.id);
    expect(await h.accept('a')).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    await h.ended();
  });

  it('route B: 1,001 small facts from that device push the binding out; the next comparison brings it back and the delivery is accepted', async () => {
    const h = await newGuardian();
    await h.ingest(h.binding);
    await h.f.receive(Array.from({ length: 1001 }, (_, n) => h.fact(h.mumPhone, 1000 + n)));
    const stored = await h.held(), gone = h.binding.filter(event => !stored.has(event.id));
    expect(gone.length).toBeGreaterThan(0);
    expect(await h.accept('b-before')).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect((await h.fetched(h.binding)).map(event => event.id)).toEqual(gone.map(event => event.id));
    expect((await h.ingest(gone)).every(result => result.kind === 'processed' && result.admitted === 1)).toBe(true);
    expect(await h.accept('b')).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    await h.ended();
  });

  it('route C: the 30-day drop while the phone is off; the next comparison brings it back and the delivery is accepted', async () => {
    const h = await newGuardian();
    await h.ingest(h.binding);
    h.skip(31 * DAY);
    await h.f.receive([h.fact(h.mumPhone, 2000)]);
    const stored = await h.held();
    for (const event of h.binding) expect(stored.has(event.id)).toBe(false);
    expect(await h.accept('c-before')).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect(await h.fetched(h.binding)).toHaveLength(h.binding.length);
    expect((await h.ingest(h.binding)).every(result => result.kind === 'processed' && result.admitted === 1)).toBe(true);
    expect(await h.accept('c')).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    await h.ended();
  });

  it('route D: 40 large facts from a different listed device push out nothing', async () => {
    const h = await newGuardian();
    await h.ingest(h.binding);
    const samPhone = h.s.fx.devices.samPhone;
    for (let n = 1; n <= 40; n++) await h.f.receive([h.fact(samPhone, 3000 + n, 262_144)]);
    expect((await h.store.parked()).filter(value => value.author === samPhone.pubkey)).toHaveLength(40);
    for (const event of h.binding) expect(await h.held()).toContain(event.id);
    expect(await h.accept('d')).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    await h.ended();
  });

  it('the 8 MiB stays for an author outside the catch-up policy, and a dropped row is not remembered: offered again it is taken, then dropped as the oldest again if it has to be', async () => {
    const h = await newGuardian(), stranger = newDeviceKey(insecureSeededRng('parked-caps-stranger'));
    const facts = Array.from({ length: 40 }, (_, n) => h.fact(stranger, n + 1, 262_144));
    for (const fact of facts) await h.f.receive([fact]);
    const stored = await h.held(), gone = facts.filter(fact => !stored.has(fact.id));
    expect(gone.map(fact => fact.id)).toEqual(facts.slice(0, 9).map(fact => fact.id));
    expect((await h.f.receive([gone[0]!])).stored).toEqual([gone[0]!.id]);
    expect(await h.store.meta('parked-dropped')).toBeNull();
  });

  it('`catchUpAuthors` names exactly the finite receive policy’s authors', async () => {
    const h = await newGuardian(), operation = (await h.f.openFiniteFactReceive({}));
    if (operation.kind !== 'ready') throw Error(JSON.stringify(operation));
    expect([...catchUpAuthors(h.f.snapshot()!, h.s.fx.devices.dadPhone.pubkey)].sort()).toEqual([...operation.operation.query.filter.authors].sort());
    operation.operation.cancel();
  });
});

/** A device `owner`'s phone bound, then cut by an identity removal, and not listed in any record: the policy still takes its key on the device that bound it (`finite-receive.ts`). */
function stolenDevice(owner: 'mum' | 'dad', seed: string, more: (s: ReturnType<typeof scenario>, key: DeviceKey) => void = () => {}) {
  const key = newDeviceKey(insecureSeededRng('parked-caps-stolen-' + seed)), s = scenario({ stolen: { key, owner } }), phone = owner === 'mum' ? 'mumPhone' as const : 'dadPhone' as const;
  s.standardFamily(); s.bindChild(phone, key);
  s.fact(key, owner, 'family', { type: 'entry', item: 'cd'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'before' } });
  more(s, key);
  const closed = s.closeBy(phone, key); s.removeByIdentity(phone, key, owner, closed.cut);
  return { s, key, phone };
}
const openCore = async (s: ReturnType<typeof scenario>, keys: ReturnType<typeof memoryKeyStore>, device: DeviceKey, person: string, anchor: string, events: readonly VerifiedEvent[], clock: { nowSeconds(): number }) => {
  const store = memoryStore(); stores.push(store);
  await store.commit({ events: { put: events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: anchor, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, device, person, signer: null, locks: inProcessLocks(), clock, rng: insecureSeededRng('parked-caps-cut'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  return { f, store };
};
/** The check's sequence: 135 facts of the largest size, through the finite lane, over as many operations as its budget asks, as a pass or two of catch-up would. */
async function flood(f: Fathom, key: DeviceKey, tier: string, count = 135) {
  let admitted = 0, n = 0;
  while (n < count) {
    const ready = await f.openFiniteFactReceive({}); if (ready.kind !== 'ready') throw Error(JSON.stringify(ready));
    for (; n < count; n++) {
      const event = signDeterministic({ kind: 4460, created_at: NOW + n, tags: [['v', tier], ['c', String(1000 + n)]], content: String(n).padEnd(262_144, 'x') }, key.secretKey);
      const result = await ready.operation.ingest(wireJson(event));
      if (result.kind !== 'processed') break;
      admitted += result.admitted;
      if (result.scope !== 'live') { n++; break; }
    }
    ready.operation.cancel();
  }
  return admitted;
}
const bytesOf = (rows: readonly { wire: string }[]) => rows.reduce((sum, value) => sum + utf8(value.wire).length, 0);

describe('a cut device can no longer fill the 32 MiB (05 §6 step 3, 02 §3)', { timeout: 240_000 }, () => {
  it('135 large rows from a device this device bound and then cut, not listed: 8 MiB stay, the delivery is accepted, and what parked stays past 30 days', async () => {
    const { s, key } = stolenDevice('dad', 'delivery'), keys = memoryKeyStore(), dad = s.fx.vaults.dad;
    await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    let time = NOW;
    const { f, store } = await openCore(s, keys, s.fx.devices.dadPhone, s.fx.people.dad.pubkey, s.fx.people.mum.pubkey, s.events, { nowSeconds: () => ++time });
    expect(f.snapshot()!.ledger.record.devices[s.fx.people.dad.pubkey]).not.toContain(key.pubkey);
    expect(f.snapshot()!.ledger.devices.get(key.pubkey)!.cut).not.toBeNull();
    expect(await flood(f, key, dad.tiers.family!)).toBe(135);
    const parked = (await store.parked()).filter(value => value.author === key.pubkey);
    expect(bytesOf(parked)).toBeLessThanOrEqual(8 * 1024 * 1024); expect(parked.length).toBeGreaterThan(25);
    const rows = await store.readAll(); expect(() => inspectEpochHeld(rows, () => {})).not.toThrow();
    const source = s.fx.devices.mumPhone, target = s.fx.devices.dadPhone, v = s.fx.vaults.mum, tier = v.tiers.family!, epoch = epochId(1, v.root), rng = insecureSeededRng('parked-caps-delivery'), ephemeral = newDeviceKey(rng);
    const binding = f.snapshot()!.ledger.devices.get(target.pubkey)!.bindingFactId, shared = nip44.getConversationKey(source.secretKey, target.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, target.pubkey);
    const bytes = tierKey(v.root, epoch, tier), epochs = { [epoch]: toHex(bytes) }; bytes.fill(0);
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', target.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: epochs } }), shared, rng.bytes(32)) }, source.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), shared, rng.bytes(32)) }, source.secretKey);
    const wire = wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', target.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
    expect(await f.acceptDeviceEpochEnvelope(wire, { expectedRecord: f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    time += 40 * DAY; await f.receive([s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: 'ce'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } })]);
    expect((await store.parked()).filter(value => value.author === key.pubkey).map(value => value.id)).toEqual(parked.map(value => value.id));
  });

  it('the same 135 rows at the device doing a rotation: the fan-out commits', async () => {
    const { s, key } = stolenDevice('mum', 'fanout'), keys = memoryKeyStore(), v = s.fx.vaults.mum, dad = s.fx.vaults.dad;
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: { [v.tiers.family!]: { name: 'family', epochs: [{ id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }] } } } });
    await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    const recipientEpoch = epochId(1, dad.root), recipientKey = tierKey(dad.root, recipientEpoch, dad.tiers.family!);
    await keys.put(epochKeyName(dad.tiers.family!, recipientEpoch), recipientKey); recipientKey.fill(0);
    await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([recipientEpoch])));
    let time = NOW;
    const { f, store } = await openCore(s, keys, s.fx.devices.mumPhone, v.owner, v.owner, s.events, { nowSeconds: () => ++time });
    expect(await flood(f, key, v.tiers.family!)).toBe(135);
    expect(bytesOf((await store.parked()).filter(value => value.author === key.pubkey))).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(await f.ensureFamilyEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'committed' });
  });

  it('a row at or below the cut, waiting for a key, still folds once the key arrives, whether it came before the flood or after it', async () => {
    let waiting!: VerifiedEvent;
    const { s, key } = stolenDevice('mum', 'below-cut', (s, key) => { waiting = s.fact(key, 'mum', 'private', { type: 'entry', item: 'cf'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written before it was stolen' } }); });
    const v = s.fx.vaults.mum, dad = s.fx.vaults.dad, family = v.tiers.family!, privateTier = v.tiers.private!, epoch = epochId(1, v.root);
    const present = s.events.filter(event => event.id !== waiting.id);
    for (const order of ['before', 'after'] as const) {
      const keys = memoryKeyStore();
      await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
      const familyKey = tierKey(v.root, epoch, family); await keys.put(epochKeyName(family, epoch), familyKey); familyKey.fill(0);
      await keys.put(epochIndexName(family), utf8(JSON.stringify([epoch])));
      let time = NOW;
      const { f, store } = await openCore(s, keys, s.fx.devices.dadPhone, s.fx.people.dad.pubkey, s.fx.people.mum.pubkey, present, { nowSeconds: () => ++time });
      expect(f.snapshot()!.ledger.devices.get(key.pubkey)!.cut).not.toBeNull();
      if (order === 'before') await f.receive([waiting]);
      for (let n = 1; n <= 40; n++) await f.receive([signDeterministic({ kind: 4460, created_at: NOW + n, tags: [['v', family], ['c', String(1000 + n)]], content: String(n).padEnd(262_144, 'x') }, key.secretKey)]);
      // Fill what is left of the 8 MiB, so the next row is over it.
      const filler = (content: string) => signDeterministic({ kind: 4460, created_at: NOW + 99, tags: [['v', family], ['c', '2000']], content }, key.secretKey);
      const slack = 8 * 1024 * 1024 - bytesOf((await store.parked()).filter(value => value.author === key.pubkey));
      if (order === 'after') await f.receive([filler('x'.repeat(slack - utf8(wireJson(filler(''))).length - 16))]);
      if (order === 'after') { await f.receive([waiting]); expect((await store.parked()).map(value => value.id)).not.toContain(waiting.id); }
      else expect((await store.parked()).find(value => value.id === waiting.id)?.reason).toBe('parked:no-key');
      const held = tierKey(v.root, epoch, privateTier); await keys.put(epochKeyName(privateTier, epoch), held); held.fill(0);
      await keys.put(epochIndexName(privateTier), utf8(JSON.stringify([epoch])));
      await f.refreshKeys();
      // Dropped, it comes back by catch-up, which a comparison does since nothing remembers it.
      if (order === 'after') await f.receive([waiting]);
      expect(f.snapshot()!.ledger.status.get(waiting.id)).toEqual({ kind: 'accepted' });
      expect((await store.events()).map(value => value.id)).toContain(waiting.id);
    }
  });

  it('a voided removal (02 §4 rule 2): rows beyond that cut that remain fold, and the dropped ones fold when catch-up brings them back', async () => {
    const owner = newDeviceKey(insecureSeededRng('parked-caps-owner')), thief = newDeviceKey(insecureSeededRng('parked-caps-thief')), s = scenario({ owner: { key: owner, owner: 'dad' }, thief: { key: thief, owner: 'dad' } });
    s.standardFamily(); s.bindChild('dadPhone', owner); s.bindChild('dadPhone', thief);
    s.fact(owner, 'dad', 'family', { type: 'entry', item: 'd0'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept' } });
    const closed = s.closeBy('dadPhone', owner);
    const beyond = Array.from({ length: 80 }, (_, n) => s.fact(owner, 'dad', 'family', { type: 'entry', item: (n + 1).toString(16).padStart(32, 'e'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: String(n).padEnd(90_000, 'y') } }));
    s.batch(owner);
    s.fact(thief, 'dad', 'family', { type: 'entry', item: 'd1'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'thief' } });
    s.removeByDevice(thief, owner, closed.cut); s.batch(thief);
    const keys = memoryKeyStore(), dad = s.fx.vaults.dad; await keys.put(rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    let time = NOW;
    const { f, store } = await openCore(s, keys, s.fx.devices.dadPhone, s.fx.people.dad.pubkey, s.fx.people.mum.pubkey, s.events, { nowSeconds: () => ++time });
    await f.refreshKeys();
    const bound = f.snapshot()!.ledger.devices.get(owner.pubkey)!; expect(bound.cuts.length + (bound.cut === null ? 0 : 1)).toBeGreaterThan(0);
    // The opening's settle has moved them out and capped them.
    const parked = new Set((await store.parked()).map(value => value.id)), kept = beyond.filter(fact => parked.has(fact.id)), gone = beyond.filter(fact => !parked.has(fact.id));
    expect(gone.length).toBeGreaterThan(0); expect(kept.length).toBeGreaterThan(0);
    for (const fact of kept) expect(f.snapshot()!.ledger.status.get(fact.id)).toEqual({ kind: 'beyond-cut' });
    expect(bytesOf(await store.parked())).toBeLessThanOrEqual(8 * 1024 * 1024);
    // The thief is removed by the identity: its device removals are void.
    await f.receive([s.removeByIdentity('dadPhone', thief, 'dad', '0')]);
    const voided = f.snapshot()!.ledger.devices.get(owner.pubkey)!; expect(voided.cut).toBeNull(); expect(voided.cuts).toEqual([]);
    for (const fact of kept) expect(f.snapshot()!.ledger.status.get(fact.id)).toEqual({ kind: 'accepted' });
    await f.receive(gone);
    for (const fact of beyond) expect(f.snapshot()!.ledger.status.get(fact.id)).toEqual({ kind: 'accepted' });
    const still = new Set((await store.parked()).map(value => value.id));
    for (const fact of beyond) expect(still.has(fact.id)).toBe(false);
  });
});
