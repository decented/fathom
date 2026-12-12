import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { epochId, epochIndexName, epochKeyName, fromHex, itemKey, newDeviceKey, rootFingerprint, rootKeyName, rootsIndexName, tierKey, utf8, wireJson, type DeviceKey, type Fathom } from '../core';
import { readFactTags } from '../core/events/fact-event';
import { EPOCH_FANOUT_PROOF_META_PREFIX, EPOCH_HANDOVER_RECORD_META_PREFIX } from '../core/keys/meta-seal';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, type Store } from '../core/store/store';
import { rotateForRemovals } from './tier-rotation';

// Overlapping rotation runs on one session (04 §6; ruling rot24 E4, review24 F6): the scheduler's task and `removeChildDevice` (child-devices.ts) both call
// `rotateForRemovals` on the same `Fathom`, so they share one judgement cache (`judged`, keyed by the session) and can interleave at every await. The world
// is the one of `tier-rotation-evidence-generation.test.ts`: Mum's phone is the device under test, Mum's tablet her other device, Sam's device G is removed and
// in effect, Sam's device L is bound until the tablet's facts cut it.
//
// The one honest way for a run's evidence read to lack a proof that another run's read has, for a device the snapshot shows cut, is a hand-over record
// committed for a device a removal already names: `recordEpochHandover` (ruling F8, a guardian's device recording what a hosted child profile already holds), the
// one commit allowed to that. It raises the staging generation, so a read that began before it carries the older generation. Here run A's read lists the
// hand-over records, then the record commits and a second run B runs to its end, then A's read returns without it. Nothing is patched except that B's save
// is refused once (another device saved first: a stale config), which production does; the store latency is the injected Store port's.

const sessions: Fathom[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of sessions.splice(0)) await f.close().catch(() => undefined); });

const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `entry ${n}` } });

/** The phone's database with store latency the test controls, and a count of the evidence's name listings (the injected Store port; call-through). */
function probeStore(inner: Store) {
  const hooks = { metaNames: null as null | (() => Promise<void>), handoverNames: null as null | (() => Promise<void>), commit: null as null | (() => Promise<void>) };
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
        if (prefix === EPOCH_HANDOVER_RECORD_META_PREFIX) { const hook = hooks.handoverNames; if (hook) { hooks.handoverNames = null; await hook(); } }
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


/**
 * The phone has rotated `family` to e2 naming G, and has not delivered e2 to L; the tablet then cuts L and its e2 naming G and L wins: L is answered at e2,
 * undelivered. A settling run rotates what else is owed (Sam's `own` tier, for L) and judges L "not sent". A hand-over record of e1 for L then commits
 * (`recordEpochHandover`, below), which moves the generation on without delivering e2, so the next run must judge L again: nothing else is owed, so that
 * judgement is all a run does.
 */
async function answeredUndelivered(w: Awaited<ReturnType<typeof world>>) {
  const { f } = w;
  expect(await rotateForRemovals(f)).toBe(2); // `family` and Sam's `own` to e2 naming G
  await f.receive(w.tabletFacts());
  expect(w.isCut(w.late)).toBe(true);
  expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone, w.late].sort() });
  expect(await rotateForRemovals(f)).toBe(1); // Sam's `own` tier, for L; `family` stays at e2: L is judged "not sent"
  expect(w.familyEpochs().at(-1)).toMatchObject({ id: `e2-${w.fp8}`, removed: [w.gone, w.late].sort() });
  expect(await f.recordEpochHandover(f.snapshot()!, w.late, [{ tierId: w.familyTier, epochs: [`e1-${w.fp8}`] }])).toBe('committed');
  expect(await w.proofsTo(w.late)).toEqual([`e1-${w.fp8}`]);
}

/**
 * Run A starts; its evidence read lists the hand-over records, and then (the read holds no lock) a hand-over record for L commits (what a hosted child profile's
 * give does, ruling F8) and a run B runs to its end, with `saveB` deciding what B's save does; then A's read returns, without the record. Returns A's result,
 * B's result, and what the record's commit answered.
 */
async function overlap(w: Awaited<ReturnType<typeof world>>, saveB: 'refused' | 'saved') {
  const { f } = w;
  const during: { record?: string; b?: number; generationBefore?: number; generationAfter?: number } = {};
  w.probe.hooks.handoverNames = async () => {
    during.generationBefore = f.epochStagingGeneration();
    during.record = await f.recordEpochHandover(f.snapshot()!, w.late, [{ tierId: w.familyTier, epochs: [`e2-${w.fp8}`] }]);
    during.generationAfter = f.epochStagingGeneration();
    // A stale config: another device saved first, so B's save is refused once.
    if (saveB === 'refused') vi.spyOn(f, 'saveMany').mockImplementationOnce(async () => ({ ok: false, reason: 'stale-config' }) as never);
    during.b = await rotateForRemovals(f);
  };
  const a = await rotateForRemovals(f);
  return { a, ...during };
}

describe('two rotation runs on one session overlap (E4: a cached "sent" is never replaced by an overlapping run\'s "not sent")', () => {
  it('B judges L "sent" from a read that has the hand-over record and its save is refused; A\'s older read lacks the record, and A still rotates `family` on, naming L', async () => {
    const w = await world(), { f } = w;
    await answeredUndelivered(w);
    const run = await overlap(w, 'refused');
    // The order happened as described: the record committed for a cut device and raised the generation; B ran inside A's read and saved nothing.
    expect(run.record).toBe('committed');
    expect(run.generationAfter).toBe(run.generationBefore! + 1);
    expect(run.b).toBe(0);
    // A used B's judgement of the same key, which its own older read contradicts, and rotated: `family` moved on to e3 naming L alone. (Without E4, A's older
    // "not sent" replaces B's "sent", A owes nothing and stops, and the rotation waits for a later run to read again.)
    expect(run.a).toBeGreaterThanOrEqual(1);
    expect(w.familyEpochs().at(-1)).toEqual({ id: `e3-${w.fp8}`, root_fp: expect.any(String), removed: [w.late] });
    expect((await f.deliveredEpochs())?.get(w.familyTier)?.get(w.late)?.has(`e2-${w.fp8}`)).toBe(true);
  }, 120_000);

  it('B judges L "sent" and saves the rotation while A\'s read is in progress: the rotation is saved once, and A, whose snapshot moved, saves none', async () => {
    const w = await world(), { f } = w;
    await answeredUndelivered(w);
    const count = w.familyEpochs().length;
    const run = await overlap(w, 'saved');
    expect(run.record).toBe('committed');
    expect(run.b).toBeGreaterThanOrEqual(1);
    expect(run.a).toBe(0);
    // One new epoch, e3 naming L alone; no second rotation of it, and nothing further owed.
    expect(w.familyEpochs()).toHaveLength(count + 1);
    expect(w.familyEpochs().at(-1)).toEqual({ id: `e3-${w.fp8}`, root_fp: expect.any(String), removed: [w.late] });
    expect(await rotateForRemovals(f)).toBe(0);
    expect(w.familyEpochs()).toHaveLength(count + 1);
  }, 120_000);
});
