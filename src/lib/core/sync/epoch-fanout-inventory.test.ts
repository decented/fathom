import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { unacceptedGuardianWorld } from '../../../../test/fixtures/adult-audience';
import { parseFamilyRecord } from '../family/record';
import { captureEpochFanoutTargets } from './epoch-fanout-proof';
import { epochRecipient } from './device-epoch-proof';
import { sealedMeta } from '../../../../test/sealed-meta';
import { equalBytes, fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { openFact, sealFact, type OpenResult } from '../events/seal';
import { epochIndexName, epochKeyName, loadKeyRing, rootKeyName } from '../keys/keyring';
import { foldedConfigs } from '../keys/vault-configs';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { OpeningScope } from '../opening';
import { rebuild } from '../pipeline/rebuild';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore, type KeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';
import { buildSourceEpochInventory, captureSourceEpochPlan } from './epoch-fanout-inventory';
import { buildEpochTrial } from './epoch-trial';
import { buildEpochWrap } from './epoch-wrap';

type Scenario = ReturnType<typeof scenario>;
const keyPrimitives = { loadKeyRing, epochKeyName, epochIndexName, rootKeyName };
const fixtures: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of fixtures.splice(0)) await close(); });
async function put(store: KeyStore, name: string, value: Uint8Array) { try { await store.put(name, value); } finally { value.fill(0); } }
const caches = () => ({ verify: new Set<string>(), open: new Map<string, OpenResult>() });
function world(config?: (s: Scenario) => Record<string, unknown>) {
  const s = scenario(); s.standardFamily();
  if (config) s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: config(s) });
  return s;
}
function epochs(s: Scenario, count: number) {
  const v = s.fx.vaults.mum, tier = v.tiers.family!, fp = rootFingerprint(v.root);
  return { vault: v.vaultId, roots: {}, tiers: { [tier]: { name: 'family', epochs: Array.from({ length: count }, (_, index) => ({ id: epochId(index + 1, v.root), root_fp: fp })) } } };
}
async function setup(s = world(), prepare?: (store: KeyStore, s: Scenario) => Promise<void>, afterSnapshot?: (store: KeyStore, s: Scenario) => Promise<void>) {
  const v = s.fx.vaults.mum, tier = v.tiers.family!, epoch = epochId(1, v.root), store = memoryKeyStore();
  await put(store, rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  await prepare?.(store, s);
  const actual = await loadKeyRing({ records: [s.fx.record], keyStore: store, record: s.fx.record, vaultConfigs: new Map(), recipientPerson: v.owner });
  const scope = new OpeningScope(), reads = new EpochProtectedReads(store, scope, () => scope.check());
  fixtures.push(async () => { scope.cancel(); actual.close(); await reads.drain(); });
  const snapshot = (await rebuild({ removals: [], events: s.events, seedRecords: s.fx.recordEvents, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId,
    keys: async () => actual, caches: caches() }))!;
  expect(snapshot.ledger.devices.get(s.fx.devices.mumPhone.pubkey)?.person).toBe(v.owner);
  await afterSnapshot?.(store, s);
  const config = foldedConfigs(snapshot), get = vi.spyOn(store, 'get'), putSpy = vi.spyOn(store, 'put'), check = () => scope.check();
  const plan = captureSourceEpochPlan({ snapshot, person: v.owner, device: s.fx.devices.mumPhone, configs: config, reads, check });
  expect(get).not.toHaveBeenCalled();
  const baseline = await freshEpochBaseline({ keyPrimitives, actual, reads, record: snapshot.ledger.record, records: snapshot.records, vaultConfigs: config, person: v.owner, scope });
  const trial = buildEpochTrial({ snapshot, events: s.events, barriers: [], keyFor: baseline.keyFor, tierIndex: actual.tierIndex, vaultConfigs: config, caches: caches(), scope });
  baseline.check();
  const run = () => buildSourceEpochInventory({ plan, ledger: trial.ledger, baseline, reads, keyPrimitives, scope, check });
  return { s, v, tier, epoch, store, actual, scope, reads, baseline, snapshot, plan, trial, get, putSpy, run };
}
function reseal(s: Scenario, event: VerifiedEvent, root: string, n: number, author = s.fx.devices.mumPhone) {
  const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('fixture fact must open');
  const tier = s.fx.vaults.mum.tiers.family!, epoch = epochId(n, root), key = tierKey(root, epoch, tier);
  try { return sealFact({ key: author, tierId: tier, epochId: epoch, tierKey: key, content: opened.fact.content,
    counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng('inventory-real-fact') }); }
  finally { key.fill(0); }
}
function inventoryWorld(count: number, proof = 1) {
  const s = scenario(), original = s.fx.sealWith;
  s.fx.sealWith = (...args) => { const event = original(...args); return args[1] === 'mum' && args[2] === 'family' && args[3].type === 'device'
    ? reseal(s, event, s.fx.vaults.mum.root, proof) : event; };
  s.standardFamily(); s.fx.sealWith = original;
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: epochs(s, count) });
  return s;
}
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

describe('private fresh owner-family epoch inventory', () => {
  it.each([[1, 1], [65, 1], [65, 65], [256, 65]])('delivers a real fresh %s-key inventory with proof E%s through the production wire builder and actual C2 receiver', async (count, proof) => {
    const h = await setup(inventoryWorld(count, proof)), recipient = h.s.fx.devices.dadPhone, dad = h.s.fx.vaults.dad;
    const store = memoryStore(), protectedKeys = memoryKeyStore();
    await put(protectedKeys, rootKeyName(dad.vaultId, rootFingerprint(dad.root)), fromHex(dad.root, 32));
    await store.commit({ events: { put: h.s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
      v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: 1800000000 })) },
      meta: await sealedMeta(protectedKeys, { [META.anchor]: h.s.fx.people.mum.pubkey, [META.familyId]: h.s.fx.familyId, [META.records]: JSON.stringify(h.s.fx.recordEvents.map(wireJson)) }) });
    const receiver = await openFathom({ store, keyStore: protectedKeys, device: recipient, person: dad.owner, signer: null,
      locks: inProcessLocks(), clock: fixedClock(1800000000), rng: insecureSeededRng('inventory-wire-actual-c2'), pause: async () => {}, closeWaitMs: 0 });
    try {
      expect(receiver.canReadEpoch(h.tier, h.epoch)).toBe(false);
      const inventory = await h.run(), binding = receiver.snapshot()!.ledger.devices.get(recipient.pubkey)!.bindingFactId;
      const seen = new Set<string>(), senderPut = vi.spyOn(h.store, 'put');
      for (let chunkIndex = 0; chunkIndex < inventory.chunks.length; chunkIndex++) {
        const built = buildEpochWrap({ inventory, chunkIndex, device: h.s.fx.devices.mumPhone, recipient: recipient.pubkey,
          recipientBinding: binding, rng: insecureSeededRng('inventory-production-chunk-' + chunkIndex), clock: fixedClock(1800000000), scope: h.scope, check: () => h.baseline.check() });
        const chunk = inventory.chunks[chunkIndex]!, added = chunk.filter(epoch => !seen.has(epoch)).length;
        const options = { expectedRecord: receiver.snapshot()!.ledger.record.eventId };
        expect(await receiver.acceptDeviceEpochEnvelope(built.wire, options)).toEqual({ kind: 'accepted', added, refold: 'ready' });
        for (const epoch of chunk) { seen.add(epoch); expect(receiver.canReadEpoch(h.tier, epoch)).toBe(true); }
        expect(await receiver.acceptDeviceEpochEnvelope(built.wire, options)).toEqual({ kind: 'accepted', added: 0, refold: 'ready' });
      }
      expect(seen).toEqual(new Set(inventory.keys.keys())); expect(senderPut).not.toHaveBeenCalled();
      expect(await protectedKeys.get(rootKeyName(h.v.vaultId, h.plan.metadata.currentRoot))).toBeNull();
    } finally { await receiver.close(); await store.close(); }
  });

  it.each([[1, 1], [64, 1], [65, 2], [256, 5]])('owns %s complete keys in %s deterministic proof-containing chunks without writing', async (count, chunks) => {
    const h = await setup(world(s => epochs(s, count))), selected = h.actual.writeTier(h.v.owner, 'family', h.tier)!;
    expect(selected.epochId).toBe(h.epoch); selected.key.fill(0);
    const result = await h.run(), replay = await h.run();
    expect(result.keys.size).toBe(count); expect(result.currentEpoch).toBe(epochId(count, h.v.root));
    expect(result.chunks).toHaveLength(chunks);
    expect(result.chunks.map(chunk => chunk.length)).toEqual(result.chunks.map(() => Math.min(count, 64))); expect(result.chunks.at(-1)).toContain(result.currentEpoch);
    expect(result.chunks.every(chunk => chunk[0] === h.plan.proofEpoch && chunk.length <= 64 && new Set(chunk).size === chunk.length)).toBe(true);
    expect(new Set(result.chunks.flat())).toEqual(new Set(result.keys.keys()));
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/); expect(replay.digest).toBe(result.digest); expect(replay.chunks).toEqual(result.chunks);
    const copies = [...result.keys.values()];
    for (const [epoch, key] of result.keys) {
      const expected = tierKey(h.v.root, epoch, h.tier);
      expect(key).toEqual(expected); expect(replay.keys.get(epoch)).not.toBe(key); expected.fill(0);
    }
    expect(h.putSpy).not.toHaveBeenCalled(); h.scope.cancel();
    expect(copies.every(copy => copy.every(byte => byte === 0))).toBe(true); expect(result.keys.size).toBe(0); expect(replay.keys.size).toBe(0);
  });

  it('repeats the real source proof epoch in every chunk when it is not the first sorted key', async () => {
    const s = inventoryWorld(65, 65);
    const h = await setup(s), result = await h.run(), proof = epochId(65, h.v.root);
    expect(h.plan.proofEpoch).toBe(proof); expect(h.trial.ledger.facts.get(h.plan.binding)?.epochId).toBe(proof);
    expect([...result.keys.keys()][0]).toBe(h.epoch); expect(result.chunks.map(chunk => chunk[0])).toEqual([proof, proof]);
    // Both are full, though both bring the current epoch's key: a device that has only one of them so far can tell that some may be missing (04 §1).
    expect(result.chunks.map(chunk => chunk.length)).toEqual([64, 64]);
  });

  it.each(['child', 'wrong-keypair', 'unbound'] as const)('refuses a %s source in synchronous preflight without protected reads', async fault => {
    const h = await setup(), person = fault === 'child' ? h.s.fx.people.sam.pubkey : h.v.owner;
    const device = fault === 'child' || fault === 'unbound' ? h.s.fx.devices.samPhone : { pubkey: h.s.fx.devices.mumPhone.pubkey, secretKey: h.s.fx.devices.dadPhone.secretKey };
    h.get.mockClear();
    expect(() => captureSourceEpochPlan({ snapshot: h.snapshot, person, device, configs: foldedConfigs(h.snapshot), reads: h.reads, check: () => {} })).toThrow(expect.objectContaining({
      reason: fault === 'child' ? 'not-member' : fault === 'wrong-keypair' ? 'invalid-local-state' : 'sender-not-bound',
    })); expect(h.get).not.toHaveBeenCalled();
  });

  it('refuses a device the accepted record doesn\'t list (04 §5): bound, but it sends no keys to devices yet', async () => {
    const h = await setup(), { mumPhone } = h.s.fx.devices, { ledger } = h.snapshot, devices = Object.fromEntries(Object.entries(ledger.record.devices).map(([person, listed]) => [person, listed.filter((device) => device !== mumPhone.pubkey)]));
    const capture = (snapshot: typeof h.snapshot) => captureSourceEpochPlan({ snapshot, person: h.v.owner, device: mumPhone, configs: foldedConfigs(snapshot), reads: h.reads, check: () => {} });
    expect(capture(h.snapshot).device).toBe(mumPhone.pubkey);
    expect(() => capture({ ...h.snapshot, ledger: { ...ledger, record: { ...ledger.record, devices } } })).toThrow(expect.objectContaining({ reason: 'sender-not-bound' }));
  });

  it('reads an audience tier\'s guardian members from the record and only its children from the config, so a guardian the config omits is a reader (Ruling 6)', async () => {
    // Mum's audience was registered before Dad joined: its frozen config lists Mum and Sam only.
    const s = scenario({}, { audience: (prev, owner, id) => { const body = JSON.parse(prev.content) as { version: number; vaults: { pubkey: string; tiers: Record<string, string> }[] };
      body.version += 1; for (const vault of body.vaults) if (vault.pubkey === owner) vault.tiers[`a:${id}`] = id; return JSON.stringify(body); } });
    s.standardFamily();
    const v = s.fx.vaults.mum, tier = v.tiers.audience!, mum = s.fx.people.mum.pubkey, dad = s.fx.people.dad.pubkey, sam = s.fx.people.sam.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {},
      tiers: { [tier]: { name: `a:${tier}`, members: [mum, sam].sort(), epochs: [1, 2, 3].map(n => ({ id: epochId(n, v.root), root_fp: rootFingerprint(v.root) })) } } } });
    const h = await setup(s), check = () => h.scope.check();
    const plan = captureSourceEpochPlan({ snapshot: h.snapshot, person: mum, device: s.fx.devices.mumPhone, configs: foldedConfigs(h.snapshot), reads: h.reads, audience: tier, check });
    expect(plan).toMatchObject({ tierClass: 'audience', owner: mum, tier, readers: [dad, sam].sort() });
    // Every epoch the config lists goes to them (the backfill): the inventory holds all three.
    const baseline = await freshEpochBaseline({ keyPrimitives, actual: h.actual, reads: h.reads, record: h.snapshot.ledger.record, records: h.snapshot.records, vaultConfigs: foldedConfigs(h.snapshot), person: mum, scope: h.scope });
    const inventory = await buildSourceEpochInventory({ plan, ledger: h.trial.ledger, baseline, reads: h.reads, keyPrimitives, scope: h.scope, check });
    expect([...inventory.keys.keys()].sort()).toEqual([1, 2, 3].map(n => epochId(n, v.root)).sort());
  });

  it.each([['no name', {}], ['another name', { name: 'Swimming club' }], ['no members', { name: 'MEMBERS' }]] as const)('plans no audience whose config entry has %s: only an entry naming itself with the record label, with its members, registers it (U10)', async (_, shape) => {
    const s = scenario({}, { audience: (prev, owner, id) => { const body = JSON.parse(prev.content) as { version: number; vaults: { pubkey: string; tiers: Record<string, string> }[] };
      body.version += 1; for (const vault of body.vaults) if (vault.pubkey === owner) vault.tiers[`a:${id}`] = id; return JSON.stringify(body); } });
    s.standardFamily();
    const v = s.fx.vaults.mum, tier = v.tiers.audience!, mum = s.fx.people.mum.pubkey, sam = s.fx.people.sam.pubkey;
    const named = (shape as { name?: string }).name, entry: Record<string, unknown> = { epochs: [{ id: epochId(1, v.root), root_fp: rootFingerprint(v.root) }] };
    if (named === 'MEMBERS') entry.name = `a:${tier}`; else { entry.members = [mum, sam].sort(); if (named !== undefined) entry.name = named; }
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: { [tier]: entry } } });
    const h = await setup(s), check = () => h.scope.check();
    expect(() => captureSourceEpochPlan({ snapshot: h.snapshot, person: mum, device: s.fx.devices.mumPhone, configs: foldedConfigs(h.snapshot), reads: h.reads, audience: tier, check }))
      .toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  it('names no reader from a record version that was never accepted: a guardian only that version lists is no reader and gets no target (F6)', async () => {
    const { s, unaccepted } = unacceptedGuardianWorld();
    const v = s.fx.vaults.mum, tier = v.tiers.audience!, mum = s.fx.people.mum.pubkey, dad = s.fx.people.dad.pubkey, sam = s.fx.people.sam.pubkey;
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '81'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {},
      tiers: { [tier]: { name: `a:${tier}`, members: [mum, sam].sort(), epochs: [1, 2, 3].map(n => ({ id: epochId(n, v.root), root_fp: rootFingerprint(v.root) })) } } } });
    const h = await setup(s), check = () => h.scope.check(), record = h.snapshot.ledger.record;
    // The version exists and parses, but the accepted record is the one before it.
    expect(parseFamilyRecord(unaccepted)!.guardians.map(g => g.pubkey)).toContain(dad);
    expect(record.eventId).not.toBe(unaccepted.id); expect(record.guardians.map(g => g.pubkey)).toEqual([mum]);
    const plan = captureSourceEpochPlan({ snapshot: h.snapshot, person: mum, device: s.fx.devices.mumPhone, configs: foldedConfigs(h.snapshot), reads: h.reads, audience: tier, check });
    expect(plan.readers).toEqual([sam]);
    expect(captureEpochFanoutTargets(h.snapshot, plan, check).recipients.map(target => target.device)).not.toContain(s.fx.devices.dadPhone.pubkey);
    // Even named as a reader, a person the accepted record does not list is refused outright.
    expect(() => captureEpochFanoutTargets(h.snapshot, { ...plan, readers: [dad, sam].sort() }, check)).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    // The same guardian's acceptance of the key is refused: the receiver reads the accepted record too.
    expect(() => epochRecipient(h.snapshot, dad, s.fx.devices.dadPhone.pubkey)).toThrow(expect.objectContaining({ reason: 'not-member' }));
  });

  it('requires a freshly held current root even when the live ring retains it', async () => {
    const h = await setup(world(), undefined, async (store, s) => { const v = s.fx.vaults.mum; await store.delete(rootKeyName(v.vaultId, rootFingerprint(v.root))); });
    expect(h.actual.hasCurrentRoot(h.v.vaultId)).toBe(true);
    await expect(h.run()).rejects.toMatchObject({ reason: 'no-root' }); expect(h.putSpy).not.toHaveBeenCalled();
  });

  it('leaves out an earlier epoch whose key is only in the ring and no longer in the store, and says that it isn\'t all', async () => {
    const oldRoot = 'ab'.repeat(32), oldFp = rootFingerprint(oldRoot), oldEpoch = epochId(1, oldRoot);
    const s = world(s => { const v = s.fx.vaults.mum; return { vault: v.vaultId, roots: { [oldFp]: {} }, tiers: {} }; });
    const h = await setup(s, async (store, s) => { const tier = s.fx.vaults.mum.tiers.family!; await put(store, epochKeyName(tier, oldEpoch), tierKey(oldRoot, oldEpoch, tier)); await put(store, epochIndexName(tier), utf8(JSON.stringify([oldEpoch]))); },
      async store => store.delete(epochKeyName(s.fx.vaults.mum.tiers.family!, oldEpoch)));
    const old = h.baseline.keyFor(h.tier, oldEpoch); expect(old).toEqual(tierKey(oldRoot, oldEpoch, h.tier)); old!.fill(0);
    expect(h.baseline.freshKeyFor(h.tier, oldEpoch)).toBeNull();
    const result = await h.run(); expect([[...result.keys.keys()], result.currentEpoch, result.lacking, result.left]).toEqual([[h.epoch], h.epoch, 1, 0]); expect(h.putSpy).not.toHaveBeenCalled();
  });

  it('another inventory comes of it once that key is here, with nothing lacking', async () => {
    const oldRoot = 'ab'.repeat(32), oldFp = rootFingerprint(oldRoot), oldEpoch = epochId(1, oldRoot);
    const named = () => world(s => ({ vault: s.fx.vaults.mum.vaultId, roots: { [oldFp]: {} }, tiers: {} }));
    const without = await (await setup(named())).run(), h = await setup(named(), async (store, s) => { const tier = s.fx.vaults.mum.tiers.family!; await put(store, epochKeyName(tier, oldEpoch), tierKey(oldRoot, oldEpoch, tier)); }), all = await h.run();
    expect([without.lacking, without.keys.has(oldEpoch), all.lacking, all.keys.has(oldEpoch)]).toEqual([1, false, 0, true]); expect(all.digest).not.toBe(without.digest);
  });

  it('names without a key take none of the room of the ones that are here', async () => {
    const other = Array.from({ length: 200 }, (_, i) => rootFingerprint((i + 1).toString(16).padStart(64, '0'))), old = 'ab'.repeat(32), oldEpoch = epochId(1, old);
    const s = world(s => ({ vault: s.fx.vaults.mum.vaultId, roots: Object.fromEntries([...other, rootFingerprint(old)].map(fp => [fp, {}])), tiers: {} }));
    const own = Array.from({ length: 100 }, (_, i) => epochId(i + 2, s.fx.vaults.mum.root));
    const h = await setup(s, async (store, s) => { const tier = s.fx.vaults.mum.tiers.family!; await put(store, epochKeyName(tier, oldEpoch), tierKey(old, oldEpoch, tier)); await put(store, epochIndexName(tier), utf8(JSON.stringify([oldEpoch, ...own]))); });
    const result = await h.run(); expect([[...result.keys.keys()].sort(), result.lacking, result.left]).toEqual([[h.epoch, oldEpoch, ...own].sort(), 200, 0]);
  });

  it('includes the family first epoch of a root declared only by another mapped tier', async () => {
    const oldRoot = 'ab'.repeat(32), oldFp = rootFingerprint(oldRoot), oldEpoch = epochId(1, oldRoot);
    const s = world(s => { const v = s.fx.vaults.mum; return { vault: v.vaultId, roots: {}, tiers: { [v.tiers.private!]: { epochs: [{ id: epochId(8, oldRoot), root_fp: oldFp }] } } }; });
    const h = await setup(s, async (store, s) => put(store, epochKeyName(s.fx.vaults.mum.tiers.family!, oldEpoch), tierKey(oldRoot, oldEpoch, s.fx.vaults.mum.tiers.family!)));
    expect(h.plan.metadata.roots).not.toContain(oldFp); expect(h.plan.roots).toContain(oldFp);
    expect(h.baseline.hasDurable(h.tier, oldEpoch)).toBe(false);
    const result = await h.run(); expect(result.keys.get(oldEpoch)).toEqual(tierKey(oldRoot, oldEpoch, h.tier));
    expect(result.currentEpoch).toBe(h.epoch); expect(result.keys.has(epochId(8, oldRoot))).toBe(false);
  });

  it('includes accepted source-family fact epochs even after their item is tombstoned', async () => {
    const s = world(), item = '82'.repeat(16), original = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item, op: 'create', set: { date: '2026-10-19', mode: 'write', text: 'Historical' } });
    const hidden = reseal(s, original, s.fx.vaults.mum.root, 2); s.events.splice(s.events.indexOf(original), 1, hidden);
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item, op: 'tombstone' });
    const h = await setup(s), epoch = epochId(2, h.v.root);
    expect(h.trial.ledger.status.get(hidden.id)?.kind).toBe('accepted');
    expect([...h.snapshot.model.items.values()].find(value => value.item === item)?.result.state?.tombstoned).toBe(true);
    const result = await h.run(); expect(result.keys.has(epoch)).toBe(true); expect(result.currentEpoch).toBe(h.epoch);
  });

  it('rejects a directly addressed raw key that disagrees with an accepted fact epoch', async () => {
    const s = world(), v = s.fx.vaults.mum, original = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '83'.repeat(16), op: 'create', set: { date: '2026-10-19', mode: 'write', text: 'Known epoch' } });
    const hidden = reseal(s, original, v.root, 2); s.events.splice(s.events.indexOf(original), 1, hidden);
    const h = await setup(s, async store => put(store, epochKeyName(v.tiers.family!, epochId(2, v.root)), new Uint8Array(32).fill(9)));
    expect(h.trial.ledger.status.get(hidden.id)?.kind).toBe('accepted');
    await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(h.putSpy).not.toHaveBeenCalled();
  });

  it('does not turn unopened hostile headers into new protected raw-key probes', async () => {
    const s = world(), v = s.fx.vaults.mum, unknownRoot = 'ac'.repeat(32), unknownEpoch = epochId(999, unknownRoot);
    const original = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '84'.repeat(16), op: 'create', set: { date: '2026-10-19', mode: 'write', text: 'Unknown' } });
    const hostile = reseal(s, original, unknownRoot, 999, s.fx.devices.samPhone); s.events.splice(s.events.indexOf(original), 1, hostile);
    const h = await setup(s), result = await h.run();
    expect(h.trial.ledger.facts.has(hostile.id)).toBe(false); expect(result.keys.has(unknownEpoch)).toBe(false);
    expect(h.get.mock.calls.some(([name]) => name === epochKeyName(v.tiers.family!, unknownEpoch))).toBe(false);
  });

  it('clears partially built inventory immediately when a later key is another than the one held', async () => {
    const s = world(), h = await setup(s, async (store, s) => { const tier = s.fx.vaults.mum.tiers.family!, later = epochId(2, s.fx.vaults.mum.root);
      await put(store, epochKeyName(tier, later), new Uint8Array(32).fill(9)); await put(store, epochIndexName(tier), utf8(JSON.stringify([later]))); });
    const expected = tierKey(h.v.root, h.epoch, h.tier), original = Map.prototype.set, copies: Uint8Array[] = [];
    vi.spyOn(Map.prototype, 'set').mockImplementation(function(this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (key === h.epoch && value instanceof Uint8Array && equalBytes(value, expected)) copies.push(value);
      return original.call(this, key, value);
    });
    await expect(h.run()).rejects.toMatchObject({ reason: 'invalid-local-state' });
    expect(copies.length).toBeGreaterThan(0); expect(copies.every(copy => copy.every(byte => byte === 0))).toBe(true); expected.fill(0);
  });

  it('uses the canonical fresh successor root and write epoch while retaining older larger epochs', async () => {
    const successor = 'ad'.repeat(32), fp = rootFingerprint(successor);
    const s = world(s => { const v = s.fx.vaults.mum; return { vault: v.vaultId, roots: { [fp]: { current: true, n: 2 } }, tiers: {
      [v.tiers.family!]: { epochs: [{ id: epochId(9, v.root), root_fp: rootFingerprint(v.root) }, { id: epochId(2, successor), root_fp: fp }] },
    } }; });
    const h = await setup(s, async (store, s) => put(store, rootKeyName(s.fx.vaults.mum.vaultId, fp), fromHex(successor, 32)));
    const result = await h.run();
    expect(result.currentEpoch).toBe(epochId(2, successor)); expect(result.keys.has(epochId(9, h.v.root))).toBe(true);
    expect(result.keys.get(epochId(1, successor))).toEqual(tierKey(successor, epochId(1, successor), h.tier));
    expect(h.actual.hasCurrentRoot(h.v.vaultId)).toBe(true); const old = h.actual.writeTier(h.v.owner, 'family', h.tier)!;
    expect(old.epochId).toBe(h.epoch); old.key.fill(0);
  });

  it('includes strict fresh index and accepted capsule keys that no config or fact names', async () => {
    const oldRoot = 'ae'.repeat(32), oldEpoch = epochId(5, oldRoot);
    const h = await setup(world(), async (store, s) => {
      const v = s.fx.vaults.mum, tier = v.tiers.family!, key = tierKey(oldRoot, oldEpoch, tier);
      try { await put(store, `epoch-set:${tier}`, utf8(JSON.stringify({ v: 1, familyId: s.fx.familyId, recipientPerson: v.owner, vaultOwner: v.owner,
        vaultId: v.vaultId, tierId: tier, tierClass: 'family', epochs: { [oldEpoch]: toHex(key) }, receipt: {
          record: s.fx.record.eventId, recipientBinding: '11'.repeat(32), senderBinding: '22'.repeat(32), sender: s.fx.devices.dadPhone.pubkey, outer: '33'.repeat(32),
        } }))); }
      finally { key.fill(0); }
      await put(store, epochIndexName(tier), utf8(JSON.stringify([epochId(7, v.root)])));
    });
    const result = await h.run(); expect(result.keys.get(oldEpoch)).toEqual(tierKey(oldRoot, oldEpoch, h.tier));
    expect(result.keys.has(epochId(7, h.v.root))).toBe(true); expect(result.currentEpoch).toBe(epochId(7, h.v.root));
    expect(result.keys.has(epochId(1, oldRoot))).toBe(false);
  });

  it('binds the digest to complete key bytes even when the exact metadata and epoch IDs agree', async () => {
    const fp = 'fe'.repeat(32), oldEpoch = `e1-${fp.slice(0, 8)}`;
    const make = (byte: number) => setup(world(s => ({ vault: s.fx.vaults.mum.vaultId, roots: { [fp]: {} }, tiers: {} })),
      async (store, s) => put(store, epochKeyName(s.fx.vaults.mum.tiers.family!, oldEpoch), new Uint8Array(32).fill(byte)));
    const a = await make(7), b = await make(8), first = await a.run(), second = await b.run();
    expect(a.plan).toEqual(b.plan); expect(first.chunks).toEqual(second.chunks); expect(first.digest).not.toBe(second.digest);
  });

  it('binds full historical root fingerprints despite equal fp8/key tuples and normalizes root order', async () => {
    // Genuine SHA256-prefix collision: absent roots can share one freshly stored first-epoch key name.
    const fps = ['c493'.padStart(64, '0'), 'd3f4'.padStart(64, '0')].map(rootFingerprint), oldEpoch = `e1-${fps[0]!.slice(0, 8)}`;
    expect(fps[0]).not.toBe(fps[1]); expect(fps[0]!.slice(0, 8)).toBe(fps[1]!.slice(0, 8));
    const make = (roots: readonly string[]) => setup(world(s => ({ vault: s.fx.vaults.mum.vaultId, roots: Object.fromEntries(roots.map(fp => [fp, {}])), tiers: {} })),
      async (store, s) => put(store, epochKeyName(s.fx.vaults.mum.tiers.family!, oldEpoch), new Uint8Array(32).fill(7)));
    const a = await make([fps[0]!]), b = await make([fps[1]!]), first = await a.run(), second = await b.run();
    expect([...first.keys]).toEqual([...second.keys]); expect(first.chunks).toEqual(second.chunks); expect(first.digest).not.toBe(second.digest);
    const both = await make(fps), reversed = await make([...fps].reverse());
    expect((await both.run()).digest).toBe((await reversed.run()).digest);
  });

  it('sends 256 epochs where it knows 257, with the one a counting device wrote under and without the oldest that nobody needs', async () => {
    const s = world(s => epochs(s, 256)), original = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '85'.repeat(16), op: 'create', set: { date: '2026-10-19', mode: 'write', text: 'One more' } });
    const written = reseal(s, original, s.fx.vaults.mum.root, 257); s.events.splice(s.events.indexOf(original), 1, written);
    const h = await setup(s), id = (n: number) => epochId(n, h.v.root);
    expect(h.trial.ledger.status.get(written.id)?.kind).toBe('accepted');
    const sent = await h.run(); expect([sent.keys.size, sent.left, sent.currentEpoch]).toEqual([256, 1, id(256)]);
    expect([1, 2, 3, 256, 257].map(n => sent.keys.has(id(n)))).toEqual([true, false, true, true, true]);
    expect(sent.chunks.every(chunk => chunk[0] === h.plan.proofEpoch)).toBe(true); expect(new Set(sent.chunks.flat())).toEqual(new Set(sent.keys.keys()));
    expect((await h.run()).digest).toBe(sent.digest);
  });

  it.each(['head', 'binding'] as const)('refuses a changed %s basis before additional protected dispatch', async changed => {
    const h = await setup(), dispatches = h.get.mock.calls.length;
    const plan = { ...h.plan, ...(changed === 'head' ? { head: 'ff'.repeat(32) } : { binding: 'ff'.repeat(32) }) };
    await expect(buildSourceEpochInventory({ plan, ledger: h.trial.ledger, baseline: h.baseline, reads: h.reads, keyPrimitives, scope: h.scope, check: () => {} })).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(h.get).toHaveBeenCalledTimes(dispatches);
  });

  it('retires owned copies immediately while a real protected read and its provider buffer remain physically held', async () => {
    const s = world(), v = s.fx.vaults.mum, original = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '86'.repeat(16), op: 'create', set: { date: '2026-10-19', mode: 'write', text: 'Blocked epoch' } });
    const hidden = reseal(s, original, v.root, 2); s.events.splice(s.events.indexOf(original), 1, hidden);
    const h = await setup(s), started = gate<void>(), held = gate<Uint8Array | null>(), name = epochKeyName(h.tier, epochId(2, v.root));
    const get = h.store.get.bind(h.store), provider = tierKey(v.root, epochId(2, v.root), h.tier);
    h.store.get = async key => { if (key === name) { started.resolve(); return held.promise; } return get(key); };
    const expected = tierKey(v.root, h.epoch, h.tier), rawRoot = fromHex(v.root, 32), slice = Uint8Array.prototype.slice, set = Map.prototype.set, copies: Uint8Array[] = [], partial: Uint8Array[] = [];
    vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function(this: Uint8Array, start?: number, end?: number) {
      const copy = slice.call(this, start, end); if (this.length === 32 && (equalBytes(this, expected) || equalBytes(this, rawRoot))) copies.push(copy); return copy;
    });
    vi.spyOn(Map.prototype, 'set').mockImplementation(function(this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (key === h.epoch && value instanceof Uint8Array && equalBytes(value, expected)) partial.push(value);
      return set.call(this, key, value);
    });
    let settled = false; const result = h.run(); void result.then(() => { settled = true; }, () => { settled = true; });
    await started.promise; expect(partial.length).toBeGreaterThan(0); expect(copies.length).toBeGreaterThan(0);
    h.scope.cancel(); let drained = false; const drain = h.reads.drain().then(() => { drained = true; }); await Promise.resolve();
    expect(copies.every(copy => copy.every(byte => byte === 0))).toBe(true); expect(partial.every(copy => copy.every(byte => byte === 0))).toBe(true);
    expect(settled).toBe(false); expect(drained).toBe(false); expect(provider).toEqual(tierKey(v.root, epochId(2, v.root), h.tier));
    held.resolve(provider); await expect(result).rejects.toMatchObject({ name: 'AbortError' }); await drain;
    expect(provider.every(byte => byte === 0)).toBe(true); expect(h.putSpy).not.toHaveBeenCalled(); expected.fill(0); rawRoot.fill(0);
  });
});
