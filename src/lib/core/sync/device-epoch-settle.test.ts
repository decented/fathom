import * as nip44 from 'nostr-tools/nip44';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { KEPT_REMOVALS_NAME } from '../bindings/kept-removals';
import { epochBringersName } from '../keys/epoch-bringers';
import { fromHex, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { epochIndexName, epochKeyName, rootKeyName, storeEpochKey } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { configsKey, foldedConfigs } from '../keys/vault-configs';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { OpeningScope } from '../opening';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { buildRecordWrap } from './record-wrap';

// A delivery whose keys make another `vault.config` readable (04 §5): Dad's phone takes Mum's `family` keys while her phone wrote the newest configuration of Sam's vault, whose roots he holds.

/** How many trials ran, and what the last one that said yes had folded. */
const trials = vi.hoisted(() => ({ count: 0, settled: '' }));
vi.mock('./epoch-trial', async (load) => {
  const actual = await load<typeof import('./epoch-trial')>(), { buildModel } = await import('../model/model'), { configsKey, foldedConfigs: folded } = await import('../keys/vault-configs');
  return { ...actual, buildEpochTrial: (args: Parameters<typeof actual.buildEpochTrial>[0]) => {
    trials.count++; const result = actual.buildEpochTrial(args);
    trials.settled = configsKey(folded({ records: args.snapshot.records, model: buildModel(result.ledger), ledger: result.ledger })); return result;
  } };
});
/** The check before the key is stored, the rounds, and the last look with everything that was read. */
const MOST_TRIALS = 1 + 4 + 1;

const NOW = 1800000000, cores: Fathom[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
type Scenario = ReturnType<typeof scenario>;
/** Another device of Mum's. */
const TABLET = newDeviceKey(insecureSeededRng('settle tablet'));
/** Roots Sam's vault had before; Dad's phone holds them, but no accepted record or configuration names them. */
const OLD = ['a1', 'b2', 'c3', 'd4'].map((byte) => byte.repeat(32)), fp = (n: number) => rootFingerprint(OLD[n]!);

/** Seals a fact again under the first epoch of an older root of Sam's vault. */
function under(s: Scenario, event: VerifiedEvent, by: 'mumPhone' | 'dadPhone', tierId: string, root: string, epoch = epochId(1, root)): VerifiedEvent {
  const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('the fixture fact must open');
  const key = tierKey(root, epoch, tierId);
  try {
    const sealed = sealFact({ key: s.fx.devices[by], tierId, epochId: epoch, tierKey: key, content: opened.fact.content, counter: readFactTags(event)!.counter, createdAt: NOW, rng: insecureSeededRng('under ' + event.id) });
    s.events.splice(s.events.indexOf(event), 1, sealed); return sealed;
  } finally { key.fill(0); }
}
/** Mum's phone writes Sam's configuration, naming these older roots; the first is under the current root, a later one under the older root `at`. */
function configure(s: Scenario, names: readonly number[], at?: number): VerifiedEvent {
  const sam = s.fx.vaults.sam, roots = Object.fromEntries(names.map((n) => [fp(n), { created: '1' }]));
  const event = s.fact('mumPhone', 'sam', 'keepers', at === undefined ? { type: 'vault.config', item: sam.vaultId, op: 'create', set: { vault: sam.vaultId, roots, tiers: {} } }
    : { type: 'vault.config', item: sam.vaultId, op: 'edit', set: { roots } });
  return at === undefined ? event : under(s, event, 'mumPhone', sam.tiers.keepers!, OLD[at]!);
}
/** The removal of a device, signed by its person and carried in Sam's vault under one of its older roots: it counts wherever it is carried (02 §4 rule 1). */
function removedUnder(s: Scenario, n: number, device: string, person: 'mum' | 'dad' = 'mum'): void {
  const event = s.fx.signAs(person, { kind: 4469, created_at: 1_700_000_000, tags: [['p', device], ['cut', '0'], ['app', 'fathom']], content: '' });
  const fact = s.fact('dadPhone', 'sam', 'own', { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { by: 'identity', cut: '0', event } } });
  under(s, fact, 'dadPhone', s.fx.vaults.sam.tiers.own!, OLD[n]!);
}

async function harness(seed: (s: Scenario) => void) {
  const s = scenario({ mumTablet: { key: TABLET, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', TABLET); s.bindChild('mumPhone', TABLET); s.batch('mumPhone'); seed(s);
  const entry = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '78'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'hers' } });
  const { dad, sam, mum } = s.fx.vaults, keys = memoryKeyStore(), store = memoryStore(), device = s.fx.devices.dadPhone;
  for (const [vault, root] of [[dad, dad.root], [sam, sam.root], ...OLD.map((old) => [sam, old] as const)] as const) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(root)), fromHex(root, 32));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const open = async () => { const core = await openFathom({ store, keyStore: keys, device, person: s.fx.people.dad.pubkey, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('settle'), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(core); return core; };
  const f = await open(), tier = mum.tiers.family!, capsule = `epoch-set:${tier}`;
  const binding = f.snapshot()!.ledger.devices.get(device.pubkey)!.bindingFactId;
  const wrap = (numbers = [1], nonce = 'one', source = s.fx.devices.mumPhone) => {
    const rng = insecureSeededRng('settle wrap ' + nonce), ephemeral = newDeviceKey(rng);
    const key = nip44.getConversationKey(source.secretKey, device.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, device.pubkey);
    const epochs = Object.fromEntries(numbers.map((n) => [epochId(n, mum.root), toHex(tierKey(mum.root, epochId(n, mum.root), tier))]));
    const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', device.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify({ v: 1, type: 'epochs', vault: mum.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, source.secretKey);
    const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, source.secretKey);
    return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', device.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
  };
  const accept = (core = f, wire = wrap()) => { trials.count = 0; return core.acceptDeviceEpochEnvelope(wire, { expectedRecord: core.snapshot()!.ledger.record.eventId }); };
  /** What a phone holds: Mum's phone as bound, her entry, and the older roots Sam's configuration names. */
  const view = (core: Fathom) => { const snap = core.snapshot()!, config = foldedConfigs(snap).get(sam.vaultId) as { roots: object } | undefined;
    return { bound: snap.ledger.devices.get(s.fx.devices.mumPhone.pubkey)?.cut === null, entry: snap.ledger.status.get(entry.id)?.kind, names: config ? Object.keys(config.roots).sort() : null }; };
  return { s, f, keys, store, open, tier, capsule, wrap, accept, view, entry };
}
type Harness = Awaited<ReturnType<typeof harness>>;
const names = (...ns: number[]): string[] => ns.map(fp).sort();
const UNREAD = { bound: false, entry: 'parked', names: null };
/** Nothing of the delivery is accepted: no key is stored, and the phone, opened again too, reads what it read before. */
async function nothingTaken(h: Harness): Promise<void> {
  expect(await h.keys.get(h.capsule)).toBeNull(); expect(h.view(h.f)).toEqual(UNREAD); expect(h.view(await h.open())).toEqual(UNREAD);
}

describe('a delivery whose keys make another configuration readable', () => {
  it.each([
    ['one that names nothing', (s: Scenario) => { configure(s, []); }, names(), 2],
    ['one that names an older root', (s: Scenario) => { configure(s, [0]); }, names(0), 2],
    ['two, the second under a root the first names', (s: Scenario) => { configure(s, [0]); configure(s, [0, 1], 0); }, names(0, 1), 3],
    ['three, as many as settle in four rounds', (s: Scenario) => { configure(s, [0]); configure(s, [0, 1], 0); configure(s, [0, 1, 2], 1); }, names(0, 1, 2), 4],
  ] as const)('is accepted once it settles, and an ordinary opening then reads the same: %s', async (_name, seed, named, rounds) => {
    const h = await harness(seed); expect(h.view(h.f)).toEqual(UNREAD);
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(trials.count).toBe(rounds + 2);
    const read = { bound: true, entry: 'accepted', names: named };
    expect(h.view(h.f)).toEqual(read); expect(h.view(await h.open())).toEqual(read);
  });

  it.each([
    ['does not settle in four rounds', (s: Scenario) => { configure(s, [0]); configure(s, [0, 1], 0); configure(s, [0, 1, 2], 1); configure(s, [0, 1, 2, 3], 2); }],
    ['goes round for ever: the second is under a root it doesn\'t name itself', (s: Scenario) => { configure(s, [0]); configure(s, [], 0); }],
  ] as const)('is held, with the work bounded, when it %s', async (_name, seed) => {
    const h = await harness(seed), put = vi.spyOn(h.keys, 'put');
    expect(await h.accept()).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect(trials.count).toBeLessThanOrEqual(MOST_TRIALS); expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier)]);
    await nothingTaken(h);
    // It is kept and named, so a later change can still settle it.
    expect((await h.store.events()).some((e) => e.kind === 1059)).toBe(true);
  });

  const hides: readonly (readonly [string, (s: Scenario, device: string) => void])[] = [
    ['the first names', (s, d) => { removedUnder(s, 0, d); configure(s, [0]); }],
    ['only the second names', (s, d) => { removedUnder(s, 1, d); configure(s, [0]); configure(s, [0, 1], 0); }],
    ['only the third names', (s, d) => { removedUnder(s, 2, d); configure(s, [0]); configure(s, [0, 1], 0); configure(s, [0, 1, 2], 1); }],
    ['the first names and the second drops again', (s, d) => { removedUnder(s, 1, d); configure(s, [0, 1]); configure(s, [0], 0); }],
  ];
  // The sender's binding couldn't be read before the trial, so it is laid by, and never dropped (04 §5).
  it.each(hides)('is laid by, and nothing of it taken, when the sender\'s removal is under a root that %s', async (_name, seed) => {
    const h = await harness((s) => seed(s, TABLET.pubkey)), put = vi.spyOn(h.keys, 'put');
    expect(await h.accept(h.f, h.wrap([1], 'tablet', TABLET))).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect(trials.count).toBeLessThanOrEqual(MOST_TRIALS); expect(put.mock.calls.map(([name]) => name).sort()).toEqual([epochBringersName(h.tier), KEPT_REMOVALS_NAME].sort());
    await nothingTaken(h);
    // Her phone, which wrote the configurations and isn't removed, still gets its keys in.
    expect(await h.accept()).toMatchObject({ kind: 'accepted', added: 1, refold: 'ready' }); expect(h.view(await h.open())).toMatchObject({ bound: true, entry: 'accepted' });
  });
  it('and taken from the same device when nothing removes it', async () => {
    const h = await harness((s) => { configure(s, [0, 1]); configure(s, [0], 0); });
    expect(await h.accept(h.f, h.wrap([1], 'tablet', TABLET))).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });
  // The removal takes away the very configuration that led to it, so nothing settles: held, and nothing accepted.
  it.each(hides)('is not taken when the sender wrote the configurations itself and its removal is under a root that %s', async (_name, seed) => {
    const h = await harness((s) => seed(s, s.fx.devices.mumPhone.pubkey)), put = vi.spyOn(h.keys, 'put');
    expect((await h.accept()).kind).toBe('held');
    expect(trials.count).toBeLessThanOrEqual(MOST_TRIALS); expect(put.mock.calls.map(([name]) => name).sort()).toEqual([epochBringersName(h.tier), KEPT_REMOVALS_NAME].sort());
    await nothingTaken(h);
  });

  it('is refused when the configuration reveals the removal of this device itself', async () => {
    const h = await harness((s) => { removedUnder(s, 0, s.fx.devices.dadPhone.pubkey, 'dad'); configure(s, [0]); });
    expect(await h.accept()).toEqual({ kind: 'refused', reason: 'recipient-not-bound' }); await nothingTaken(h);
  });

  it('is held when only a key this device no longer has in storage proves the sender: the phone opened again would not know the sender', async () => {
    let batch: VerifiedEvent; const epoch = (s: Scenario) => epochId(2, s.fx.vaults.mum.root);
    const h = await harness((s) => { batch = under(s, s.events[1]!, 'mumPhone', s.fx.vaults.mum.tiers.family!, s.fx.vaults.mum.root, epoch(s)); configure(s, []); });
    const key = tierKey(h.s.fx.vaults.mum.root, epoch(h.s), h.tier);
    await storeEpochKey(h.keys, h.tier, epoch(h.s), key); await h.f.refreshKeys(); expect(h.f.canReadEpoch(h.tier, epoch(h.s))).toBe(true);
    await h.keys.delete(epochKeyName(h.tier, epoch(h.s))); await h.keys.delete(epochIndexName(h.tier));
    expect(await h.accept()).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect(await h.keys.get(h.capsule)).toBeNull(); expect(h.view(await h.open())).toEqual(UNREAD);
    // With both epochs delivered it is as any other.
    expect(await h.accept(h.f, h.wrap([1, 2], 'both'))).toMatchObject({ kind: 'accepted', refold: 'ready' });
    expect(h.view(await h.open())).toEqual({ bound: true, entry: 'accepted', names: [] }); expect(batch!.id).toBeDefined();
  });

  it('is held, not dropped, when the configuration names a root that contradicts a key delivered before', async () => {
    const h = await harness((s) => { configure(s, [0]); }), own = h.s.fx.vaults.sam.tiers.own!, epoch = epochId(1, OLD[0]!);
    // Sam's `own` tier, whose epoch this device holds with another key than the root gives.
    await storeEpochKey(h.keys, own, epoch, new Uint8Array(32).fill(7));
    expect(await h.accept()).toEqual({ kind: 'held', reason: 'missing-proof' }); await nothingTaken(h);
  });

  it('the app stopped between storing the key and the second check: opened again it reads what the trial settled on, and the same delivery changes nothing', async () => {
    const h = await harness((s) => { configure(s, [0]); configure(s, [0, 1], 0); }), put = h.keys.put.bind(h.keys);
    h.keys.put = async (name, bytes) => { await put(name, bytes); if (name === h.capsule) void h.f.close(); };
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'pending' });
    h.keys.put = put; const stored = await h.keys.get(h.capsule); expect(stored).not.toBeNull();
    const again = await h.open(), read = { bound: true, entry: 'accepted', names: names(0, 1) };
    expect(configsKey(foldedConfigs(again.snapshot()!))).toBe(trials.settled);
    expect(h.view(again)).toEqual(read);
    expect(await h.accept(again)).toEqual({ kind: 'accepted', added: 0, refold: 'ready' });
    expect(h.view(again)).toEqual(read); expect(await h.keys.get(h.capsule)).toEqual(stored);
  });
});

// A phone that missed two record versions. Both lie in entries under the very keys it is offered, and such a delivery is held while its keys show a record this phone hasn't accepted. A copy of the
// newest record waits for the one between. So the managing parent's phone sends on both, also when it had not sent the first when it signed the second (05 §5).
describe('keys that show two record versions this phone has missed', () => {
  const STORAGE = { mode: 2, relays: ['wss://relay.example'], media: [] };
  /** `copies` as made by hand, or what the managing parent's phone has waiting to be sent after both changes, none of it sent in between. */
  async function missedTwo(copies: readonly (0 | 1)[] | 'as the managing phone queues them') {
    const records: VerifiedEvent[] = [];
    const h = await harness((s) => {
      const last = s.fx.recordEvents.at(-1)!, body = JSON.parse(last.content) as { version: number };
      for (const n of [1, 2]) records.push(s.fx.signAs('mum', { kind: 4464, created_at: last.created_at + n, tags: [], content: JSON.stringify({ ...body, storage: STORAGE, version: body.version + n }) }));
      for (const record of records) s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record } });
    });
    const scope = new OpeningScope(), dadPhone = h.s.fx.devices.dadPhone.pubkey;
    const queued = async (): Promise<string[]> => {
      const { mum } = h.s.fx.people, store = memoryStore(), keyStore = memoryKeyStore(), before = h.s.fx.recordEvents, bindings = h.s.events.filter((e) => e.kind !== 4460 || !records.some((r) => JSON.stringify(openFact(e, h.s.fx.keyFor)).includes(r.id)));
      for (const vault of Object.values(h.s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
      await store.commit({ events: { put: bindings.map(row) }, meta: await sealedMeta(keyStore, { [META.anchor]: mum.pubkey, [META.familyId]: h.s.fx.familyId, [META.records]: JSON.stringify(before.map(wireJson)) }) });
      const phone = await openFathom({ store, keyStore, device: h.s.fx.devices.mumPhone, person: mum.pubkey, signer: null, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('managing phone'), outboxEndpoints: browserEndpointCodec }); cores.push(phone);
      for (const n of [1, 2]) {
        await phone.setFamily({ anchor: mum.pubkey, familyId: h.s.fx.familyId, records: [...before, ...records.slice(0, n)] });
        const expectedRecord = phone.snapshot()!.ledger.record.eventId; expect(expectedRecord).toBe(records[n - 1]!.id);
        await phone.wrapPublication().retireSuperseded({ expectedRecord }); await phone.ensureGuardianChains({ expectedRecord }); await phone.ensureRecordFanout({ expectedRecord });
      }
      const waiting = new Set((await store.outbox()).map((x) => x.ref));
      return (await store.events()).filter((x) => waiting.has(x.id) && x.kind === 1059 && x.wire.includes(`["p","${dadPhone}"]`)).map((x) => x.wire);
    };
    const wires = typeof copies === 'string' ? await queued() : copies.map((n) => buildRecordWrap({ record: records[n]!, device: h.s.fx.devices.mumPhone, recipient: dadPhone, rng: insecureSeededRng(`copy ${n}`), clock: fixedClock(NOW), scope }).wire);
    const said: string[] = [];
    // Each is offered again after every round, as the live lane does.
    for (let round = 0; round < 4; round++) {
      for (const wire of wires) { const r = await h.f.acceptDeviceRecordEnvelope(wire, { expectedRecord: h.f.snapshot()!.ledger.record.eventId }); said.push(`record ${r.kind}`); }
      const r = await h.accept(); said.push(`keys ${r.kind}${'reason' in r ? ` ${r.reason}` : ''}`);
    }
    scope.cancel();
    return { said, entry: h.view(h.f).entry, at: records.findIndex((x) => x.id === h.f.snapshot()!.ledger.record.eventId) };
  }
  it('are taken in once copies of both have come', async () => {
    expect(await missedTwo([1, 0])).toMatchObject({ entry: 'accepted', at: 1 });
  });
  it('are held each time while only a copy of the newest is there', async () => {
    const { said } = await missedTwo([1]);
    expect(new Set(said)).toEqual(new Set(['record held', 'keys held missing-record']));
  });
  it('are taken in with what the managing parent\'s phone sends, when it had not sent the first before it signed the second', async () => {
    expect(await missedTwo('as the managing phone queues them')).toMatchObject({ entry: 'accepted', at: 1 });
  });
});
