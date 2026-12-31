import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { listDevices, scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { epochId, epochIndexName, epochKeyName, fromHex, itemKey, newDeviceKey, rootFingerprint, rootKeyName, rootsIndexName, tierKey, utf8, wireJson, type DeviceKey, type Fathom } from '../core';
import { readFactTags } from '../core/events/fact-event';
import { EPOCH_FANOUT_PROOF_META_PREFIX } from '../core/keys/meta-seal';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, type Store } from '../core/store/store';
import { rotateForRemovals } from './tier-rotation';

// Rotation after removal, the delivery evidence and the staging generation (04 §6; ruling rot24, section 6). The world is the one of
// `tier-rotation-evidence-stale.test.ts`: Mum's phone is the device under test, Mum's tablet her other device (its facts are authored by the fixture and
// received with `f.receive`), Sam's device G is removed and in effect, Sam's device L is bound. Store latency, through the injected Store port, is the only
// thing the tests control; each forced order names the production await point that allows it. No session internal is patched.

const sessions: Fathom[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of sessions.splice(0)) await f.close().catch(() => undefined); });

const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `entry ${n}` } });

interface Gate { promise: Promise<void>; open(): void }
function gate(): Gate { let open!: () => void; const promise = new Promise<void>((r) => (open = r)); return { promise, open }; }

/** The phone's database with store latency the test controls, and a count of the evidence's name listings (the injected Store port; call-through). */
function probeStore(inner: Store) {
  const hooks = { metaNames: null as null | (() => Promise<void>), commit: null as null | (() => Promise<void>) };
  const counts = { listings: 0 };
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === 'metaNames') return async (prefix: string, limit: number) => {
        const page = await target.metaNames(prefix, limit);
        if (prefix === EPOCH_FANOUT_PROOF_META_PREFIX) {
          counts.listings++;
          const hook = hooks.metaNames;
          if (hook) { hooks.metaNames = null; await hook(); }
        }
        return page;
      };
      if (key === 'commit') return async (w: Parameters<Store['commit']>[0]) => {
        const hook = hooks.commit;
        if (hook && Object.keys(w.meta ?? {}).some((name) => name.startsWith(EPOCH_FANOUT_PROOF_META_PREFIX))) { hooks.commit = null; await hook(); }
        return target.commit(w);
      };
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as Store;
  return { store, hooks, counts };
}

async function world() {
  const rng = insecureSeededRng('rotation-evidence-generation');
  const tablet = newDeviceKey(rng), gone = newDeviceKey(rng), late = newDeviceKey(rng), bump = newDeviceKey(rng);
  const s = scenario({ mumTablet: { key: tablet, owner: 'mum' }, samGone: { key: gone, owner: 'sam' }, samLate: { key: late, owner: 'sam' } });
  s.standardFamily();
  listDevices(s, 'mum', tablet); listDevices(s, 'sam', gone, late);
  s.bindChild('mumPhone', tablet);
  s.bindChild('mumPhone', gone);
  s.bindChild('mumPhone', late);
  s.batch('mumPhone');
  s.fact(tablet, 'mum', 'private', ENTRY(1));
  s.batch(tablet);
  const mumVault = s.fx.vaults.mum, mum = s.fx.people.mum.pubkey, familyTier = mumVault.tiers.family!, fp = rootFingerprint(mumVault.root), fp8 = fp.slice(0, 8);
  const e1 = { id: epochId(1, mumVault.root), root_fp: fp };
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'create', set: { vault: mumVault.vaultId, roots: {}, tiers: { [familyTier]: { name: 'family', members: [mum], epochs: [e1] } } } });
  // The phone removes Sam's device G (cut at its start), batched: in effect, nothing rotated yet.
  s.removeByDevice('mumPhone', gone, '0');
  s.batch('mumPhone');
  const records = [...s.fx.recordEvents];
  const clock = fakeClock(1_800_000_000_000), locks = inProcessLocks();
  const keyStore = memoryKeyStore(), raw = memoryStore(), key = s.fx.devices.mumPhone, person = mum;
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
  const f = await openFathom({ store: probe.store, keyStore, locks, device: key as DeviceKey, person, signer: fakeSigner({ key: s.fx.people.mum.key, clock }),
    rng: insecureSeededRng('session-phone'), clock, outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
  sessions.push(f);
  /** The tablet's facts: it removed L (batched) and rotated `family` to e2 naming G and L; later in fold order than the phone's e2, so it wins. */
  const tabletFacts = () => {
    for (let i = 0; i < 6; i++) s.fact(bump, 'mum', 'private', ENTRY(100 + i));
    const removal = s.removeByDevice(tablet, late, '0');
    const config = s.fact(tablet, 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'edit', set: { tiers: { [familyTier]: { name: 'family', members: [mum],
      epochs: [e1, { id: `e2-${fp8}`, root_fp: fp, removed: [gone.pubkey, late.pubkey].sort() }] } } } });
    const batch = s.batch(tablet);
    return [removal, config, batch].map((e) => JSON.parse(wireJson(e)) as unknown);
  };
  type Epochs = { id: string; root_fp: string; removed?: string[] }[];
  const familyEpochs = (): Epochs => ((f.snapshot()!.model.items.get(itemKey(mum, mumVault.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[familyTier]!.epochs);
  const head = () => f.snapshot()!.ledger.record.eventId;
  const stage = () => f.ensureFamilyEpochFanout({ expectedRecord: head(), maxWraps: 32 });
  const isCut = (device: string) => { const b = f.snapshot()!.ledger.devices.get(device); return !!b && (b.cut !== null || b.cuts.length > 0); };
  const unobserved = f.deliveredEpochs.bind(f);
  /** The test's own look at the evidence (not counted as one of the rule's reads). */
  const proofsTo = async (device: string) => [...((await unobserved())?.get(familyTier)?.get(device) ?? [])].sort();
  /** The rule's evidence reads, counted call-through (the port `rotateForRemovals` uses; nothing is changed). */
  const reads = { n: 0, moved: 0 };
  const original = f.deliveredEpochs.bind(f);
  /** Also counts the reads during which the snapshot moved: the rule discards those and reads again (tier-rotation.ts, the check after the read). */
  const countReads = () => vi.spyOn(f, 'deliveredEpochs').mockImplementation(async () => {
    reads.n++; const before = f.snapshot(); const r = await original(); if (f.snapshot() !== before) reads.moved++; return r;
  });
  return { f, probe, tabletFacts, familyEpochs, stage, isCut, proofsTo, reads, countReads, familyTier, fp8, gone: gone.pubkey, late: late.pubkey, tablet: tablet.pubkey };
}

describe('a staging cannot add a proof for a device the snapshot shows cut (the invariant E1 rests on; ruling rot24 section 6)', () => {
  it("2': a staging called before L's removal is received, which gets the writer lock only after the removal settled, adds no proof for L", async () => {
    const w = await world(), { f } = w;
    // Before: L bound and live, `family` at e1, nothing staged yet; a staging now would deliver e1 to L.
    expect(w.isCut(w.late)).toBe(false);
    expect(await w.proofsTo(w.late)).toEqual([]);
    // The staging is called first; before it asks for the writer lock it awaits its admission and the staging module (session.ts:787,
    // `await import('./sync/epoch-fanout')`), so the receive, called next, queues on the writer lock first (session.ts:1565, FIFO in-process lock).
    const observed: { lCutAtCommit?: boolean } = {};
    w.probe.hooks.commit = async () => { observed.lCutAtCommit = w.isCut(w.late); };
    const staged = w.stage();
    const received = f.receive(w.tabletFacts());
    const [result] = await Promise.all([staged, received]);
    // The removal settled first: L is cut and e2 names it.
    expect(w.isCut(w.late)).toBe(true);
    expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone, w.late].sort() });
    // The staging was refused (its admission snapshot moved) or planned from the new snapshot, which leaves L out; either way no proof for L.
    // Refused only because the snapshot it was admitted under moved (`stale-record`); a commit only with L already cut.
    if (result.kind === 'refused') expect(result.reason).toBe('stale-record');
    else expect(result.kind).toBe('committed');
    if (result.kind === 'committed') expect(observed.lCutAtCommit).toBe(true);
    console.info(`2' outcome: ${result.kind === 'refused' ? `refused ${result.reason}` : result.kind}`);
    expect(await w.proofsTo(w.late)).toEqual([]);
    // A staging now, under the snapshot that shows L cut, adds none either (nor for G).
    const again = await w.stage();
    expect(['committed', 'unchanged']).toContain(again.kind);
    expect(await w.proofsTo(w.late)).toEqual([]);
    expect(await w.proofsTo(w.gone)).toEqual([]);
  }, 120_000);

  it("3': a staging released between the evidence's name listing and its value reads, while the snapshot shows L cut, adds no proof for L", async () => {
    const w = await world(), { f } = w;
    // e1 is staged to L while it is live (so the listing has names), then the tablet's removal of L and its e2 naming G and L are received.
    expect((await w.stage()).kind).toBe('committed');
    expect(await w.proofsTo(w.late)).toEqual([`e1-${w.fp8}`]);
    await f.receive(w.tabletFacts());
    expect(w.isCut(w.late)).toBe(true);
    // The run's read lists the proof names (epoch-delivered.ts:25) and the store is slow to hand them back; a staging runs to its commit meanwhile
    // (the read holds no lock; the staging takes the writer lock and commits, epoch-fanout.ts:108 to :212), then the value reads go on (:32).
    const during: { kind?: string; snap?: unknown; lCut?: boolean; usable?: boolean; lacksE2?: boolean } = {};
    w.probe.hooks.metaNames = async () => {
      during.snap = f.snapshot(); during.lCut = w.isCut(w.late);
      during.kind = (await w.stage()).kind;
    };
    const original = f.deliveredEpochs.bind(f);
    vi.spyOn(f, 'deliveredEpochs').mockImplementation(async () => {
      const r = await original();
      if (during.usable === undefined) { during.usable = f.snapshot() === during.snap; during.lacksE2 = !(r?.get(w.familyTier)?.get(w.late)?.has(`e2-${w.fp8}`) ?? false); }
      return r;
    });
    await rotateForRemovals(f);
    expect(during.lCut).toBe(true);
    expect(['committed', 'unchanged']).toContain(during.kind);
    // The first read either lacks e2 to L or was discarded by the snapshot check; and no proof for L under e2 exists at all.
    expect(during.usable === false || during.lacksE2 === true).toBe(true);
    expect(await w.proofsTo(w.late)).toEqual([`e1-${w.fp8}`]);
    // So `family` is not rotated again: e2 already answers G and L, and this device never delivered e2 to L. (Sam's `own` tier, which no rotation
    // answered yet, is rotated as usual.)
    expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone, w.late].sort() });
  }, 120_000);
});

describe('the cost of judging, and the staging generation (E2: a "not sent" holds only while nothing was staged since its read)', () => {
  it('test 4 (cost pin): with nothing staged between two runs, the second run reads no evidence for an already judged key', async () => {
    const w = await world(), { f } = w;
    w.countReads();
    // Run 1 rotates `family` (and Sam's `own` tier) to e2 naming G, then judges G on each (answered, removed) from its evidence: not sent.
    expect(await rotateForRemovals(f)).toBe(2);
    expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone] });
    expect(w.reads.n).toBeGreaterThan(0);
    const reads = w.reads.n, listings = w.probe.counts.listings;
    // Runs 2 and 3, nothing staged: no read at all (neither through the port nor in the store).
    expect(await rotateForRemovals(f)).toBe(0);
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(reads);
    expect(w.probe.counts.listings).toBe(listings);
  }, 120_000);

  it('a "not sent" judged before a staging commit is judged again once, by the next run, and not otherwise; a staging with nothing to stage moves nothing', async () => {
    const w = await world(), { f } = w;
    expect((await w.stage()).kind).toBe('committed'); // e1 to L (and to Sam's other devices)
    w.countReads();
    expect(await rotateForRemovals(f)).toBe(2); // `family` and Sam's `own` to e2 naming G; G judged "not sent" on both
    const r1 = w.reads.n;
    expect(r1).toBeGreaterThan(0);
    expect(await rotateForRemovals(f)).toBe(0); // nothing staged since: reused
    expect(w.reads.n).toBe(r1);
    // A staging commit (e2 to L): the judgements of G are read again by the next run, in one read.
    expect((await w.stage()).kind).toBe('committed');
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(r1 + 1);
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(r1 + 1);
    // A staging that finds nothing to stage commits nothing: the judgements stay.
    expect((await w.stage()).kind).toBe('unchanged');
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(r1 + 1);
    expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone] });
  }, 120_000);

  it('a staging that commits during the read: the "not sent" is kept under the generation observed before the read, so the next run reads again', async () => {
    const w = await world(), { f } = w;
    w.countReads();
    expect(await rotateForRemovals(f)).toBe(2); // `family` and Sam's `own` to e2 naming G; G judged "not sent" on both
    // A staging commit of Sam's `own` tier: run 2 must judge G again, in one read. Between that read's name listing (epoch-delivered.ts:25) and its value
    // reads (:32), a staging of `family` to L runs to its commit (the read holds no lock; epoch-fanout.ts:108 to :212). L is live, so it is allowed.
    expect((await f.ensureChildEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId, maxWraps: 32 })).kind).toBe('committed');
    const during: { kind?: string } = {};
    w.probe.hooks.metaNames = async () => { during.kind = (await w.stage()).kind; };
    const r1 = w.reads.n, m1 = w.reads.moved;
    expect(await rotateForRemovals(f)).toBe(0);
    expect(during.kind).toBe('committed');
    expect(w.reads.n - r1 - (w.reads.moved - m1)).toBe(1);
    // Its judgements carry the generation from before that read, which the commit during it moved on: run 3 reads again; run 4 reuses them.
    const r2 = w.reads.n, m2 = w.reads.moved;
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n - r2 - (w.reads.moved - m2)).toBe(1);
    const r3 = w.reads.n;
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(r3);
  }, 120_000);

  it('the port: every evidence read carries the staging generation observed before it began; only a committed staging moves the generation', async () => {
    const w = await world(), { f } = w;
    const g0 = f.epochStagingGeneration();
    expect((await f.deliveredEpochs())?.stagingGeneration).toBe(g0);
    // A read during which a staging commits (between its name listing and its value reads) returns the generation from before the read.
    const during: { kind?: string } = {};
    w.probe.hooks.metaNames = async () => { during.kind = (await w.stage()).kind; };
    const read = await f.deliveredEpochs();
    expect(during.kind).toBe('committed');
    expect(read?.stagingGeneration).toBe(g0);
    const g1 = f.epochStagingGeneration();
    expect(g1).toBeGreaterThan(g0);
    expect((await f.deliveredEpochs())?.stagingGeneration).toBe(g1);
    // A staging with nothing to stage, and a refused one, commit nothing and move nothing.
    expect((await w.stage()).kind).toBe('unchanged');
    expect((await f.ensureFamilyEpochFanout({ expectedRecord: '00'.repeat(32), maxWraps: 32 })).kind).toBe('refused');
    expect(f.epochStagingGeneration()).toBe(g1);
    // Unreadable (closed): null, so nothing can be judged from it.
    await f.close();
    expect(await f.deliveredEpochs()).toBeNull();
  }, 120_000);
});

describe('no loop after the re-rotation (test 5)', () => {
  it('after the concurrent-rotation re-rotation to e3 naming L, the rule settles, and a later staging commit (a fresh read) rotates nothing more', async () => {
    const w = await world(), { f } = w;
    expect(await rotateForRemovals(f)).toBe(2); // `family` and Sam's `own` to e2 naming G
    expect((await w.stage()).kind).toBe('committed'); // `family` e1 and e2 to L
    expect(await w.proofsTo(w.late)).toEqual([`e1-${w.fp8}`, `e2-${w.fp8}`]);
    await f.receive(w.tabletFacts()); // L removed; the tablet's e2 naming G and L wins
    expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone, w.late].sort() });
    w.countReads();
    expect(await rotateForRemovals(f)).toBeGreaterThanOrEqual(1);
    expect(w.familyEpochs().at(-1)).toEqual({ id: `e3-${w.fp8}`, root_fp: expect.any(String), removed: [w.late] });
    const count = w.familyEpochs().length;
    // Settled: no new cause, no rotation, no read.
    const reads = w.reads.n;
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(reads);
    // A staging commit (e3 to Sam's other devices) moves the generation: the next run judges again from a fresh read, and e3 never went to L or G, so nothing more;
    // the cached "sent" for e2 to L is for e2 and cannot cause a second rotation.
    expect((await w.stage()).kind).toBe('committed');
    expect(await w.proofsTo(w.late)).toEqual([`e1-${w.fp8}`, `e2-${w.fp8}`]);
    const before = w.reads.n, moved = w.reads.moved;
    expect(await rotateForRemovals(f)).toBe(0);
    // One usable read (a read during which the snapshot moved is discarded and made again).
    expect(w.reads.n - before - (w.reads.moved - moved)).toBe(1);
    const after = w.reads.n;
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.reads.n).toBe(after);
    expect(w.familyEpochs()).toHaveLength(count);
    expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e3-${w.fp8}`, removed: [w.late] });
  }, 120_000);
});
