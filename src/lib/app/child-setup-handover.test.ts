import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { epochIndexName, epochKeyName, epochId, fromHex, itemKey, newDeviceKey, rootFingerprint, rootKeyName, rootsIndexName, tierKey, utf8, wireJson, type DeviceKey, type Fathom } from '../core';
import { readFactTags } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, type Store, type Write } from '../core/store/store';
import { buildChildSetupPacket, childSetupSource } from '../core/sync/child-device-setup';
import { openDeviceEpochEnvelope } from '../core/sync/device-epoch-envelope';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import type { SessionOutbox } from '../core/sync/outbox-session';
import { createChildDeviceSetupSource } from '../ui/setup/child-device-setup-source.svelte';
import { rotateForRemovals } from './tier-rotation';

// Ruling F7 (f7-ruling.md section 6, read25-f7-ruling.md changes 1 to 8): a child's set-up packet records the epoch keys it hands over as delivery evidence,
// so the rotation rule (04 §6) sees them. The world is the one of `child-setup-packet-rotation.test.ts`: Mum's phone P is the device under test (a real core
// session over a memory Store), Mum's tablet T and Dad's phone are her and Dad's other devices (their facts are authored by the fixture and received with
// `f.receive`), Sam's device G is removed and in effect, and Sam's new device C is set up by P through the real ceremony. The injected Store port (latency,
// a refused commit, a call-through count) is the only thing the tests control; each forced order names the production await point that allows it. Records
// are found under their literal namespace, so that every test runs against the source as it was before the change. Test PINs are 123456 (none is needed).

const HANDOVER = 'epoch-handover:p1:';
const sessions: Fathom[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of sessions.splice(0)) await f.close().catch(() => undefined); });

const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-11-24', mode: 'write', text: `entry ${n}` } });
type Epochs = { id: string; root_fp: string; removed?: string[] }[];

/** The phone's database through the injected Store port: hooks the test sets (each fires once), a refused hand-over commit, and every commit seen. */
function probeStore(inner: Store) {
  const hooks = {
    readAll: null as null | (() => void),
    commit: null as null | ((w: Write) => Promise<void> | void),
    metaNames: null as null | ((prefix: string, names: readonly string[]) => Promise<void>),
    failHandover: false,
    /** Names whose value the store reads back as absent although it is stored and listed (a store fault: nothing is deleted). */
    readsAbsent: new Set<string>(),
  };
  const commits: Write[] = [];
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === 'readAll') return async () => { const hook = hooks.readAll; if (hook) { hooks.readAll = null; hook(); } return target.readAll(); };
      if (key === 'commit') return async (w: Write) => {
        if (hooks.failHandover && Object.keys(w.meta ?? {}).some((name) => name.startsWith(HANDOVER))) throw new Error('injected store failure');
        const hook = hooks.commit;
        if (hook) await hook(w);
        commits.push(w);
        return target.commit(w);
      };
      if (key === 'metaNames') return async (prefix: string, limit: number) => {
        const page = await target.metaNames(prefix, limit);
        const hook = hooks.metaNames;
        if (hook && prefix === HANDOVER) { hooks.metaNames = null; await hook(prefix, page.names); }
        return page;
      };
      if (key === 'meta') return async (name: string) => (hooks.readsAbsent.has(name) ? null : target.meta(name));
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as Store;
  return { store, hooks, commits };
}

async function world(seed: string, opts: { samConfig?: boolean } = {}) {
  const rng = insecureSeededRng(seed);
  const tablet = newDeviceKey(rng), gone = newDeviceKey(rng), fresh = newDeviceKey(rng), bump = newDeviceKey(rng);
  const s = scenario({ mumTablet: { key: tablet, owner: 'mum' }, samGone: { key: gone, owner: 'sam' }, samFresh: { key: fresh, owner: 'sam' } });
  s.standardFamily();
  s.bindChild('mumPhone', tablet);
  s.bindChild('mumPhone', gone);
  s.batch('mumPhone');
  s.fact(tablet, 'mum', 'private', ENTRY(1));
  s.batch(tablet);
  const mumVault = s.fx.vaults.mum, mum = s.fx.people.mum.pubkey, familyTier = mumVault.tiers.family!, fp = rootFingerprint(mumVault.root), fp8 = fp.slice(0, 8);
  const samVault = s.fx.vaults.sam, sam = s.fx.people.sam.pubkey, ownTier = samVault.tiers.own!, sfp = rootFingerprint(samVault.root), sfp8 = sfp.slice(0, 8);
  const e1 = { id: epochId(1, mumVault.root), root_fp: fp }, s1 = { id: epochId(1, samVault.root), root_fp: sfp };
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'create', set: { vault: mumVault.vaultId, roots: {}, tiers: { [familyTier]: { name: 'family', members: [mum], epochs: [e1] } } } });
  // Sam's vault config at e1 (test 3: Dad's phone edits it against e1, as T edits Mum's).
  if (opts.samConfig) s.fact('mumPhone', 'sam', 'keepers', { type: 'vault.config', item: samVault.vaultId, op: 'create', set: { vault: samVault.vaultId, roots: {}, tiers: { [ownTier]: { name: 'own', members: [sam], epochs: [s1] } } } });
  // G removed (cut at its start: it never wrote), batched: in effect, nothing rotated yet.
  s.removeByDevice('mumPhone', gone, '0');
  s.batch('mumPhone');
  const records = [...s.fx.recordEvents];
  const clock = fakeClock(1_800_000_000_000), locks = inProcessLocks();
  const keyStore = memoryKeyStore(), raw = memoryStore(), key = s.fx.devices.mumPhone;
  for (const v of [s.fx.vaults.mum, s.fx.vaults.sam, s.fx.vaults.ada]) {
    const vfp = rootFingerprint(v.root);
    await keyStore.put(rootKeyName(v.vaultId, vfp), fromHex(v.root, 32));
    await keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([vfp])));
  }
  const dad = s.fx.vaults.dad, dadEpoch = epochId(1, dad.root), dadKey = tierKey(dad.root, dadEpoch, dad.tiers.family!);
  await keyStore.put(epochKeyName(dad.tiers.family!, dadEpoch), dadKey);
  await keyStore.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([dadEpoch])));
  const mine = s.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter);
  await raw.commit({
    events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: e.pubkey === key.pubkey, storedAt: 1_800_000_000 })) },
    meta: await sealedMeta(keyStore, { [META.anchor]: mum, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: String(Math.max(0, ...mine)) }),
  });
  const probe = probeStore(raw);
  const f = await openFathom({ store: probe.store, keyStore, locks, device: key as DeviceKey, person: mum, signer: fakeSigner({ key: s.fx.people.mum.key, clock }),
    rng: insecureSeededRng(seed + '-phone'), clock, outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
  sessions.push(f);
  const tiersOf = (vaultOwner: string, vaultId: string, tierId: string): Epochs =>
    ((f.snapshot()!.model.items.get(itemKey(vaultOwner, vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[tierId]!.epochs);
  const familyEpochs = () => tiersOf(mum, mumVault.vaultId, familyTier), ownEpochs = () => tiersOf(sam, samVault.vaultId, ownTier);
  /** Moves the scenario's Lamport clock to `l` with facts never delivered to P (as the stale-evidence test does), so the next fact is later in fold order. */
  const bumpTo = (l: number) => { for (let i = 0; s.events.length < l; i++) s.fact(bump, 'mum', 'private', ENTRY(100 + i)); };
  const wiresOf = (...events: { id: string }[]) => events.map((e) => JSON.parse(wireJson(e as never)) as unknown);
  const handoverNames = async () => (await raw.metaNames(HANDOVER, 8192)).names;
  const head = () => f.snapshot()!.ledger.record.eventId;
  const isCut = (device: string) => { const b = f.snapshot()!.ledger.devices.get(device); return !!b && (b.cut !== null || b.cuts.length > 0); };
  return { s, f, rng, clock, raw, probe, mum, sam, mumVault, samVault, familyTier, ownTier, fp, fp8, sfp, sfp8, e1, s1, tablet, gone, fresh, familyEpochs, ownEpochs,
    bumpTo, wiresOf, handoverNames, head, isCut };
}
type World = Awaited<ReturnType<typeof world>>;

/** P's ceremony for Sam's new device C up to the binding (issue, hello, confirm), as `child-setup-packet-rotation.test.ts` runs it. */
async function ceremony(w: World) {
  const issued = await w.f.issueChildDeviceSetup({ child: w.sam });
  if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
  const qr = parseChildDeviceSetupQr(issued.qr);
  const hello = buildDeviceSetupHello({ device: w.fresh, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
  expect((await w.f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
  const confirmed = await w.f.confirmChildDeviceSetup(issued.ceremony);
  if (confirmed.kind !== 'bound') throw new Error('confirm refused: ' + confirmed.reason);
  return { qr, id: issued.ceremony, binding: confirmed.fact };
}

async function setUp(w: World) {
  const c = await ceremony(w);
  const packet = await w.f.childDeviceSetupPacket(c.id);
  if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
  return { ...c, packet };
}

/** Tier id → the epoch ids of the epoch deliveries in `wires` addressed to `device`. */
function delivered(wires: readonly string[], device: DeviceKey): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const wire of wires) {
    const scope = new OpeningScope();
    try { const e = openDeviceEpochEnvelope(wire, device, scope); const set = out.get(e.tierId) ?? new Set<string>(); for (const epoch of e.keys.keys()) set.add(epoch); out.set(e.tierId, set); }
    catch { /* not an epoch delivery to it */ } finally { scope.cancel(); }
  }
  return new Map([...out].map(([tier, set]) => [tier, [...set].sort()]));
}
const sorted = (set: ReadonlySet<string> | undefined): string[] => [...(set ?? [])].sort();

/** P's first rotation task run: `family` and Sam's `own` move to e2 naming G (the scheduler's `removal-rotation`, runtime.ts:1530-1539). */
async function answerG(w: World) {
  expect(await rotateForRemovals(w.f)).toBe(2);
  expect(w.familyEpochs().at(-1)).toEqual({ id: `e2-${w.fp8}`, root_fp: w.fp, removed: [w.gone.pubkey] });
  expect(w.ownEpochs().at(-1)).toEqual({ id: `e2-${w.sfp8}`, root_fp: w.sfp, removed: [w.gone.pubkey] });
}

describe('a child\'s set-up packet records what it hands over (ruling F7)', () => {
  it('2: the hand-over records name exactly the epoch ids the packet carried; after P\'s own rotation answering C, nothing loops', async () => {
    const w = await world('f7-handover-2'), { f } = w;
    await answerG(w);
    const { packet } = await setUp(w);
    const carried = delivered(packet.wires, w.fresh);
    expect(carried.get(w.familyTier)).toEqual([w.e1.id, `e2-${w.fp8}`]);
    expect(carried.get(w.ownTier)).toEqual([w.s1.id, `e2-${w.sfp8}`]);
    const evidence = await f.deliveredEpochs();
    expect(sorted(evidence?.get(w.familyTier)?.get(w.fresh.pubkey)), 'family epochs recorded for C').toEqual(carried.get(w.familyTier));
    expect(sorted(evidence?.get(w.ownTier)?.get(w.fresh.pubkey)), 'own epochs recorded for C').toEqual(carried.get(w.ownTier));
    // T's e2 (the same id, the same key) naming G and C wins the fold (as in test 1); P rotates `family` on to e3 naming C.
    const bindingL = Number(f.snapshot()!.ledger.facts.get(f.snapshot()!.ledger.devices.get(w.fresh.pubkey)!.bindingFactId)!.l);
    w.bumpTo(bindingL);
    const removal = w.s.removeByDevice(w.tablet, w.fresh, '0');
    const config = w.s.fact(w.tablet, 'mum', 'private', { type: 'vault.config', item: w.mumVault.vaultId, op: 'edit', set: { tiers: { [w.familyTier]: { name: 'family', members: [w.mum],
      epochs: [w.e1, { id: `e2-${w.fp8}`, root_fp: w.fp, removed: [w.gone.pubkey, w.fresh.pubkey].sort() }] } } } });
    await f.receive(w.wiresOf(removal, config, w.s.batch(w.tablet)));
    expect(w.familyEpochs().at(-1)).toEqual({ id: `e2-${w.fp8}`, root_fp: w.fp, removed: [w.gone.pubkey, w.fresh.pubkey].sort() });
    expect(await rotateForRemovals(f)).toBeGreaterThanOrEqual(1);
    expect(w.familyEpochs().at(-1)).toEqual({ id: `e3-${w.fp8}`, root_fp: w.fp, removed: [w.fresh.pubkey] });
    // No loop: e3 was never in a packet or a delivery to C. Nothing more, not after another run, nor after a staging commit moves the generation.
    expect(await rotateForRemovals(f)).toBe(0);
    expect(['committed', 'unchanged']).toContain((await f.ensureFamilyEpochFanout({ expectedRecord: w.head(), maxWraps: 32 })).kind);
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.familyEpochs().at(-1)).toEqual({ id: `e3-${w.fp8}`, root_fp: w.fp, removed: [w.fresh.pubkey] });
    expect(sorted((await f.deliveredEpochs())?.get(w.familyTier)?.get(w.fresh.pubkey))).toEqual(carried.get(w.familyTier));
  }, 120_000);

  it('3: Sam\'s `own` tier, rotated to the same e2 by another guardian\'s device holding Sam\'s root (Dad\'s phone): P rotates `own` on to e3 naming C', async () => {
    const w = await world('f7-handover-3', { samConfig: true }), { f } = w;
    await answerG(w);
    const { packet } = await setUp(w);
    expect(delivered(packet.wires, w.fresh).get(w.ownTier)).toEqual([w.s1.id, `e2-${w.sfp8}`]);
    // Dad's phone has seen C's binding and C's removal but not P's e2 of Sam's config: it edits against e1, naming G and C at e2. Its Lamport value follows
    // C's binding, which P wrote after its own e2 config, so Dad's version is later in fold order (05 §3) and wins. C's removal is T's (batched by Mum).
    const bindingL = Number(f.snapshot()!.ledger.facts.get(f.snapshot()!.ledger.devices.get(w.fresh.pubkey)!.bindingFactId)!.l);
    w.bumpTo(bindingL);
    const removal = w.s.removeByDevice(w.tablet, w.fresh, '0'), batchT = w.s.batch(w.tablet);
    const config = w.s.fact('dadPhone', 'sam', 'keepers', { type: 'vault.config', item: w.samVault.vaultId, op: 'edit', set: { tiers: { [w.ownTier]: { name: 'own', members: [w.sam],
      epochs: [w.s1, { id: `e2-${w.sfp8}`, root_fp: w.sfp, removed: [w.gone.pubkey, w.fresh.pubkey].sort() }] } } } });
    await f.receive(w.wiresOf(removal, batchT, config, w.s.batch('dadPhone')));
    expect(w.isCut(w.fresh.pubkey)).toBe(true);
    expect(w.ownEpochs().at(-1), 'Dad\'s e2 won the fold').toEqual({ id: `e2-${w.sfp8}`, root_fp: w.sfp, removed: [w.gone.pubkey, w.fresh.pubkey].sort() });
    await rotateForRemovals(f);
    expect(w.ownEpochs().at(-1), 'Sam\'s own tier after the run').toEqual({ id: `e3-${w.sfp8}`, root_fp: w.sfp, removed: [w.fresh.pubkey] });
    // Settled.
    expect(await rotateForRemovals(f)).toBe(0);
  }, 120_000);

  it('4: a hand-over commit the store refuses returns no packet: the core answers a refusal, does not throw, records nothing and leaves the generation', async () => {
    const w = await world('f7-handover-4'), { f } = w;
    await answerG(w);
    const c = await ceremony(w);
    const before = f.epochStagingGeneration();
    w.probe.hooks.failHandover = true;
    const call = f.childDeviceSetupPacket(c.id);
    await expect(call).resolves.toEqual({ kind: 'refused', reason: 'state-not-ready' });
    expect(await w.handoverNames()).toEqual([]);
    expect(f.epochStagingGeneration()).toBe(before);
    // Send again once the store takes the commit: the packet, with its records.
    w.probe.hooks.failHandover = false;
    expect((await f.childDeviceSetupPacket(c.id)).kind).toBe('packet');
    expect(await w.handoverNames()).toHaveLength(2);
  }, 120_000);

  it('4: the guardian\'s screen reaches send-failed when the hand-over commit is refused, and nothing is sent', async () => {
    const w = await world('f7-handover-4-screen'), { f } = w;
    await answerG(w);
    // The real core, with a call-through on issue so the test's C can answer the code it shows.
    let issuedQr: string | null = null;
    const core = Object.create(f, { issueChildDeviceSetup: { value: async (input: { child: string }) => {
      const issued = await f.issueChildDeviceSetup(input); if (issued.ok) issuedQr = issued.qr; return issued; } } }) as Fathom;
    const send = vi.fn(async () => {});
    const source = createChildDeviceSetupSource(core, w.sam, {
      collect: (async ({ accept }: { accept(wire: string): Promise<void> }) => {
        const qr = parseChildDeviceSetupQr(issuedQr!);
        await accept(buildDeviceSetupHello({ device: w.fresh, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire);
      }) as never,
      send: send as never,
    });
    try {
      await source.start();
      await vi.waitFor(() => expect(source.state.phase).toBe('words'), { timeout: 20_000 });
      w.probe.hooks.failHandover = true;
      await source.confirm();
      await vi.waitFor(() => expect(['send-failed', 'sent']).toContain(source.state.phase), { timeout: 20_000 });
      expect(source.state.phase).toBe('send-failed');
      expect(send).not.toHaveBeenCalled();
      expect(await w.handoverNames()).toEqual([]);
    } finally { await source.close(); }
  }, 120_000);

  it('4a: a receive of C\'s removal issued while the packet call holds the writer lock waits for it: the records for C exist before the removal lands', async () => {
    const w = await world('f7-handover-4a'), { f } = w;
    await answerG(w);
    const c = await ceremony(w);
    const removal = w.s.removeByDevice(w.tablet, w.fresh, '0'), wires = w.wiresOf(removal, w.s.batch(w.tablet));
    // The packet path reads the rows (`deps.rows()`, child-device-setup-source.ts:189) inside its writer-lock turn (`deps.locked`, session.ts:622); the receive
    // issued there queues on the same lock (`receiveHeld`, session.ts:1601). It is not awaited inside the hook, which would wait on the lock it is inside.
    let receiving: Promise<unknown> | null = null;
    const atRemoval: { names?: number } = {};
    w.probe.hooks.readAll = () => { receiving = f.receive(wires); };
    w.probe.hooks.commit = async (write) => {
      if (!write.events?.put?.some((row) => row.id === removal.id)) return;
      w.probe.hooks.commit = null;
      atRemoval.names = (await w.raw.metaNames(HANDOVER, 8192)).names.length;
    };
    const packet = await f.childDeviceSetupPacket(c.id);
    expect(receiving).not.toBeNull();
    await receiving;
    expect(packet.kind).toBe('packet');
    expect(atRemoval.names, 'hand-over records present when the removal was committed').toBe(2);
    expect(w.isCut(w.fresh.pubkey)).toBe(true);
    expect((await f.deliveredEpochs())?.get(w.familyTier)?.get(w.fresh.pubkey)?.has(`e2-${w.fp8}`)).toBe(true);
  }, 120_000);

  it('4a (pin, green on baseline): a receive that holds the writer lock first makes the packet refuse, with nothing committed', async () => {
    const w = await world('f7-handover-4a-pin'), { f } = w;
    await answerG(w);
    const c = await ceremony(w);
    const removal = w.s.removeByDevice(w.tablet, w.fresh, '0'), wires = w.wiresOf(removal, w.s.batch(w.tablet));
    // The receive commits inside its writer-lock turn (`receiveHeld`, session.ts:1601); a packet call issued there queues on the lock behind it.
    let packing: ReturnType<Fathom['childDeviceSetupPacket']> | null = null;
    w.probe.hooks.commit = (write) => {
      if (!write.events?.put?.some((row) => row.id === removal.id)) return;
      w.probe.hooks.commit = null;
      packing = f.childDeviceSetupPacket(c.id);
    };
    const commitsBefore = w.probe.commits.length;
    await f.receive(wires);
    expect(packing).not.toBeNull();
    const packet = await packing!;
    expect(packet.kind).toBe('refused');
    expect(w.isCut(w.fresh.pubkey)).toBe(true);
    expect(await w.handoverNames()).toEqual([]);
    expect(w.probe.commits.slice(commitsBefore).some((write) => Object.keys(write.meta ?? {}).some((name) => name.startsWith(HANDOVER)))).toBe(false);
  }, 120_000);

  it('4c: a build in which one epoch has no key carries, and so names for the record, only the epochs it put into the wraps', async () => {
    const w = await world('f7-handover-4c-build'), { f } = w;
    await answerG(w);
    const c = await ceremony(w);
    const snapshot = f.snapshot()!;
    const source = childSetupSource(snapshot, w.mum, w.s.fx.devices.mumPhone.pubkey, w.sam);
    const configs = new Map<string, unknown>(([[w.mum, w.mumVault], [w.sam, w.samVault]] as const).map(([owner, v]) => [v.vaultId, snapshot.model.items.get(itemKey(owner, v.vaultId, 'vault.config'))?.result.state?.fields]));
    expect(configs.get(w.mumVault.vaultId), 'the accepted family config is the builder\'s input').toBeDefined();
    const roots = new Map([[w.familyTier, w.mumVault.root], [w.ownTier, w.samVault.root]]);
    // The builder's injected key lookup is the seam: `family` e2 has no key here (`epochWraps` leaves it out, child-device-setup.ts:101).
    const keyFor = (tier: string, epoch: string): Uint8Array | null => tier === w.familyTier && epoch === `e2-${w.fp8}` ? null : roots.has(tier) ? tierKey(roots.get(tier)!, epoch, tier) : null;
    const scope = new OpeningScope();
    try {
      const built = buildChildSetupPacket({ snapshot, source, configs, keyFor, device: w.s.fx.devices.mumPhone, target: w.fresh.pubkey, binding: c.binding, chain: [], facts: [],
        rng: w.rng, clock: w.clock, scope, check: () => {} });
      const wires = delivered(built.wires, w.fresh);
      expect(wires.get(w.familyTier)).toEqual([w.e1.id]);
      expect(built.carried, 'the carried ids the builder returns').toEqual([
        { tierId: w.ownTier, epochs: [w.s1.id, `e2-${w.sfp8}`] },
        { tierId: w.familyTier, epochs: [w.e1.id] },
      ]);
    } finally { scope.cancel(); }
  }, 120_000);

  it('leaves epochs out of a tier with more than a device takes, and never the current one or the first', async () => {
    const w = await world('f7-handover-many'), { f } = w;
    await answerG(w);
    const c = await ceremony(w), snapshot = f.snapshot()!, source = childSetupSource(snapshot, w.mum, w.s.fx.devices.mumPhone.pubkey, w.sam);
    const fields = snapshot.model.items.get(itemKey(w.mum, w.mumVault.vaultId, 'vault.config'))!.result.state!.fields, id = (n: number) => `e${n}-${w.fp8}`;
    const configs = new Map<string, unknown>([[w.mumVault.vaultId, { ...fields, tiers: { [w.familyTier]: { name: 'family', epochs: Array.from({ length: 300 }, (_, n) => ({ id: id(n + 1), root_fp: w.e1.root_fp })) } } }]]);
    const roots = new Map([[w.familyTier, w.mumVault.root], [w.ownTier, w.samVault.root]]), scope = new OpeningScope();
    try {
      const built = buildChildSetupPacket({ snapshot, source, configs, keyFor: (tier, epoch) => roots.has(tier) ? tierKey(roots.get(tier)!, epoch, tier) : null, device: w.s.fx.devices.mumPhone, target: w.fresh.pubkey,
        binding: c.binding, chain: [], facts: [], rng: w.rng, clock: w.clock, scope, check: () => {} });
      const carried = built.carried.find((value) => value.tierId === w.familyTier)!.epochs;
      expect(carried).toHaveLength(256); expect([1, 3, 300].map((n) => carried.includes(id(n)))).toEqual([true, false, true]);
      expect(new Set(delivered(built.wires, w.fresh).get(w.familyTier))).toEqual(new Set(carried));
    } finally { scope.cancel(); }
  }, 120_000);

  it('4c: an identical send again writes the same record names; a later packet that carries more epochs adds records and keeps the earlier ones', async () => {
    const w = await world('f7-handover-4c-again'), { f } = w;
    await answerG(w);
    const c = await ceremony(w);
    expect((await f.childDeviceSetupPacket(c.id)).kind).toBe('packet');
    const first = await w.handoverNames();
    expect(first, 'one record per tier carried').toHaveLength(2);
    expect((await f.childDeviceSetupPacket(c.id)).kind).toBe('packet');
    expect(await w.handoverNames(), 'send again').toEqual(first);
    // Sam's phone is removed (by T, batched); P's next run moves `family` and `own` to e3, and the bound ceremony's next packet carries them.
    await f.receive(w.wiresOf(w.s.removeByDevice(w.tablet, 'samPhone', '0'), w.s.batch(w.tablet)));
    expect(await rotateForRemovals(f)).toBe(2);
    const packet = await f.childDeviceSetupPacket(c.id);
    if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
    expect(delivered(packet.wires, w.fresh).get(w.familyTier)).toEqual([w.e1.id, `e2-${w.fp8}`, `e3-${w.fp8}`]);
    const later = await w.handoverNames();
    expect(later).toHaveLength(4);
    expect(later).toEqual(expect.arrayContaining(first));
    expect(sorted((await f.deliveredEpochs())?.get(w.familyTier)?.get(w.fresh.pubkey))).toEqual([w.e1.id, `e2-${w.fp8}`, `e3-${w.fp8}`]);
  }, 120_000);

  it('5: the hand-over commit raises the staging generation, so a "not sent" cached before the set-up is judged again by the next run, once', async () => {
    const w = await world('f7-handover-5'), { f } = w;
    // The rule's evidence reads, counted call-through (the port `rotateForRemovals` uses; nothing is changed), as in the rot24 generation test.
    const reads = { n: 0 }, original = f.deliveredEpochs.bind(f);
    vi.spyOn(f, 'deliveredEpochs').mockImplementation(async () => { reads.n++; return original(); });
    await answerG(w); // G judged "not sent" on `family` and `own`
    const r1 = reads.n;
    expect(r1).toBeGreaterThan(0);
    expect(await rotateForRemovals(f)).toBe(0);
    expect(reads.n, 'nothing committed since: reused').toBe(r1);
    const g0 = f.epochStagingGeneration();
    const c = await ceremony(w);
    expect(f.epochStagingGeneration(), 'the binding is not a delivery').toBe(g0);
    expect((await f.childDeviceSetupPacket(c.id)).kind).toBe('packet');
    expect(f.epochStagingGeneration(), 'raised by the hand-over commit').toBe(g0 + 1);
    expect(await rotateForRemovals(f)).toBe(0);
    expect(reads.n, 'judged again after the hand-over commit').toBe(r1 + 1);
    expect(await rotateForRemovals(f)).toBe(0);
    expect(reads.n).toBe(r1 + 1);
  }, 120_000);

  it('6 (pin, green on baseline): the packet stages nothing to publish; staging, publication inspection and retirement see only the fan-out\'s own work', async () => {
    const w = await world('f7-handover-6'), { f } = w;
    await answerG(w);
    const c = await ceremony(w);
    const fanoutNames = async () => (await w.raw.metaNames('epoch-fanout:', 8192)).names;
    const look = async () => { const all = await w.raw.readAll(); return { events: all.events.length, outbox: all.outbox.length, fanout: await fanoutNames() }; };
    const before = await look(), commitsBefore = w.probe.commits.length;
    expect((await f.childDeviceSetupPacket(c.id)).kind).toBe('packet');
    expect(await look(), 'no event row, queue row or fan-out evidence from the packet').toEqual(before);
    for (const write of w.probe.commits.slice(commitsBefore)) {
      expect(write.events ?? {}).toEqual({}); expect(write.outbox ?? {}).toEqual({});
      expect(Object.keys(write.meta ?? {}).filter((name) => !name.startsWith(HANDOVER))).toEqual([]);
    }
    const records = await w.handoverNames();
    // The fan-out after the set-up stages to C as to any newly bound device: no hand-over record counts as an existing staging.
    const staged = await f.ensureFamilyEpochFanout({ expectedRecord: w.head(), maxWraps: 32 });
    if (staged.kind === 'refused') throw new Error('staging refused: ' + staged.reason);
    expect(staged.kind).toBe('committed');
    expect(staged.existing).toBe(0);
    expect((await fanoutNames()).length).toBe(before.fanout.length + 2 * staged.created);
    expect(await w.handoverNames(), 'the fan-out leaves the hand-over records as they are').toEqual(records);
    expect(sorted((await f.deliveredEpochs())?.get(w.familyTier)?.get(w.fresh.pubkey))).toEqual([w.e1.id, `e2-${w.fp8}`]);
    // Publication and the keys line: every staged wrap inspects as current evidence (no covered, superseded or waiting answer from the records), and
    // retirement finds nothing superseded.
    const port = f.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id;
    const wraps = (await w.raw.readAll()).events.filter((row) => row.kind === 1059 && !row.authored).map((row) => row.id);
    expect(wraps.length).toBe(staged.created);
    for (const wrapId of wraps) {
      const inspected = await port.inspectEpochPublication({ expectedRecord: w.head(), wrapId, endpoint });
      expect(inspected.kind === 'refused' ? inspected.reason : inspected.kind, wrapId).toBe('current-epoch-evidence');
    }
    expect(await f.wrapPublication().retireSuperseded({ expectedRecord: w.head() })).toEqual({ kind: 'retired', count: 0 });
  }, 120_000);
});

describe('the delivered-epochs read with hand-over records (ruling F7 test 7)', () => {
  it('7: a hand-over record that does not open is skipped, and the rest of the evidence is still read', async () => {
    const w = await world('f7-handover-7-skip'), { f } = w;
    await answerG(w);
    await setUp(w);
    await w.raw.commit({ meta: { [HANDOVER + 'f'.repeat(64)]: 'm1:not-a-sealed-record' } });
    const evidence = await f.deliveredEpochs();
    expect(evidence).not.toBeNull();
    expect(evidence!.get(w.familyTier)?.get(w.fresh.pubkey)?.has(`e2-${w.fp8}`)).toBe(true);
  }, 120_000);

  it('7: more hand-over records than the namespace\'s own bound (8,192) make the read unreadable', async () => {
    const w = await world('f7-handover-7-bound'), { f } = w;
    await answerG(w);
    await setUp(w);
    const meta: Record<string, string> = {};
    for (let i = 0; i < 8193; i++) meta[HANDOVER + i.toString(16).padStart(64, '0')] = 'x';
    await w.raw.commit({ meta });
    expect(await f.deliveredEpochs()).toBeNull();
  }, 120_000);

  it('7: a listed hand-over record whose value reads back absent (a store fault; the record is still stored) makes the read unreadable, and a healthy read finds it again', async () => {
    const w = await world('f7-handover-7-absent'), { f } = w;
    await answerG(w);
    await setUp(w);
    // No production code deletes a hand-over record (the namespace is written only by `commitHandover` in session.ts, with sealed values, for the packet and for a hosted child's give; nothing writes `null` there), so a
    // delete between the listing and the value read is not an order this app can make. What it can meet is its store failing the read: the evidence read lists
    // names, then reads each value (no lock; epoch-delivered.ts), and one listed name reads back absent (an eviction or a cleared origin racing the read, an
    // inconsistent store). Here the store is faulted at the port, for the first listed name, and nothing is deleted: the record stays stored.
    const fired = { names: [] as readonly string[] };
    w.probe.hooks.metaNames = async (_prefix, names) => { fired.names = names; w.probe.hooks.readsAbsent.add(names[0]!); };
    expect(await f.deliveredEpochs()).toBeNull();
    expect(fired.names).toHaveLength(2);
    expect(await w.raw.meta(fired.names[0]!), 'the record was not deleted').not.toBeNull();
    // The fault passes: the same record is read again and the evidence is whole.
    w.probe.hooks.readsAbsent.clear();
    expect((await f.deliveredEpochs())?.get(w.familyTier)?.get(w.fresh.pubkey)?.has(`e2-${w.fp8}`)).toBe(true);
  }, 120_000);

  it('7 (pin, green on baseline): more fan-out proofs than that namespace\'s own bound make the read unreadable', async () => {
    const w = await world('f7-handover-7-fanout'), { f } = w;
    await answerG(w);
    const meta: Record<string, string> = {};
    for (let i = 0; i < 8193; i++) meta[`epoch-fanout:p1:${i.toString(16).padStart(64, '0')}`] = 'x';
    await w.raw.commit({ meta });
    expect(await f.deliveredEpochs()).toBeNull();
  }, 120_000);
});
