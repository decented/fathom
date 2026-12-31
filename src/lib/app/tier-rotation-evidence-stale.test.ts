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
import type { DeliveredEpochs } from '../core/sync/epoch-delivered';
import { rotateForRemovals } from './tier-rotation';

// Evidence for read 23 ("Pre-existing, not caused by retirement"): `rotateForRemovals` reads this device's staging evidence once per run (`evidence ??=`) and
// reuses it in later rounds. Here Mum's phone is the device under test and Mum's tablet is her other device. Through real core sessions:
//  - Sam's device G was removed; the phone's run rotates Mum's `family` tier to e2 naming G (round 0), then reads its evidence (round 1, outside the writer lock).
//  - While that read is in progress (names listed, values not yet read), the phone's own family fan-out stages e2 to Sam's other device L (L is still bound),
//    holding the writer lock through its store commit; the tablet's facts (L's removal, batched, and its own e2 naming G and L, later in fold order) are
//    received behind it. Store latency is the only thing the test controls, through the injected Store port.
//  - The run's round-1 save queues behind that receive, so round 2 sees L removed and answered by e2, and judges "not sent" from the round-1 read.
// The safe outcome: the phone, having staged e2 to L, rotates `family` again naming L. Test PINs are 123456 (none is needed here: no profile is locked).

const sessions: Fathom[] = [];
afterEach(async () => { for (const f of sessions.splice(0)) await f.close().catch(() => undefined); });

const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `entry ${n}` } });

interface Gate { promise: Promise<void>; open(): void }
function gate(): Gate { let open!: () => void; const promise = new Promise<void>((r) => (open = r)); return { promise, open }; }

/** The phone's database with store latency the test controls (the injected Store port; nothing in the session is patched). */
function slowStore(inner: Store) {
  const hooks = { metaNames: null as null | ((page: unknown) => Promise<void>), commit: null as null | ((w: Parameters<Store['commit']>[0]) => Promise<void>) };
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === 'metaNames') return async (prefix: string, limit: number) => {
        const page = await target.metaNames(prefix, limit);
        const hook = hooks.metaNames;
        if (hook && prefix === EPOCH_FANOUT_PROOF_META_PREFIX) { hooks.metaNames = null; await hook(page); }
        return page;
      };
      if (key === 'commit') return async (w: Parameters<Store['commit']>[0]) => {
        const hook = hooks.commit;
        if (hook && Object.keys(w.meta ?? {}).some((name) => name.startsWith(EPOCH_FANOUT_PROOF_META_PREFIX))) { hooks.commit = null; await hook(w); }
        return target.commit(w);
      };
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as Store;
  return { store, hooks };
}

async function world() {
  const rng = insecureSeededRng('rotation-evidence-stale');
  const tablet = newDeviceKey(rng), gone = newDeviceKey(rng), late = newDeviceKey(rng), bump = newDeviceKey(rng);
  const s = scenario({ mumTablet: { key: tablet, owner: 'mum' }, samGone: { key: gone, owner: 'sam' }, samLate: { key: late, owner: 'sam' } });
  s.standardFamily();
  // Mum's phone binds her tablet and two more devices of Sam's; Mum's identity batches them.
  listDevices(s, 'mum', tablet); listDevices(s, 'sam', gone, late);
  s.bindChild('mumPhone', tablet);
  s.bindChild('mumPhone', gone);
  s.bindChild('mumPhone', late);
  s.batch('mumPhone');
  s.fact(tablet, 'mum', 'private', ENTRY(1));
  s.batch(tablet);
  // Mum's vault config lists her `family` tier at e1 (both of her devices start from it).
  const mumVault = s.fx.vaults.mum, mum = s.fx.people.mum.pubkey, familyTier = mumVault.tiers.family!, fp = rootFingerprint(mumVault.root), fp8 = fp.slice(0, 8);
  const e1 = { id: epochId(1, mumVault.root), root_fp: fp };
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'create', set: { vault: mumVault.vaultId, roots: {}, tiers: { [familyTier]: { name: 'family', members: [mum], epochs: [e1] } } } });
  // The phone removes Sam's device G (cut at its start: it never wrote), batched: in effect, nothing rotated yet.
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
  const slow = slowStore(raw);
  const deps = { store: slow.store, keyStore, locks, device: key as DeviceKey, person, signer: fakeSigner({ key: s.fx.people.mum.key, clock }), rng: insecureSeededRng('session-phone'), clock,
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 };
  const f = await openFathom(deps);
  sessions.push(f);
  const reopen = async (): Promise<Fathom> => { await f.close(); const again = await openFathom(deps); sessions.push(again); return again; };

  /** The tablet's facts the relays carry next: it removed L (batched by Mum's identity) and rotated `family` to the same e2, naming G and L. Its Lamport
   * values are past the phone's (it had seen more), so its version is later in fold order and wins. Authored only now, so the phone does not hold them. */
  const tabletFacts = () => {
    for (let i = 0; i < 6; i++) s.fact(bump, 'mum', 'private', ENTRY(100 + i)); // other facts the family wrote meanwhile (never delivered here)
    const removal = s.removeByDevice(tablet, late, '0');
    const config = s.fact(tablet, 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'edit', set: { tiers: { [familyTier]: { name: 'family', members: [mum],
      epochs: [e1, { id: `e2-${fp8}`, root_fp: fp, removed: [gone.pubkey, late.pubkey].sort() }] } } } });
    const batch = s.batch(tablet);
    return [removal, config, batch].map((e) => JSON.parse(wireJson(e)) as unknown);
  };
  return { s, f, slow, reopen, tabletFacts, mumVault, familyTier, fp8, gone, late };
}

type Epochs = { id: string; root_fp: string; removed?: string[] }[];
const familyEpochs = (f: Fathom, w: { mumVault: { vaultId: string }; familyTier: string }, mum: string): Epochs =>
  ((f.snapshot()!.model.items.get(itemKey(mum, w.mumVault.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[w.familyTier]!.epochs);

describe('rotation evidence read before a staging commit, reused in a later round (read 23, pre-existing)', () => {
  it('a guardian that staged the current epoch to a device after its run read the evidence still rotates that tier again once a winning rotation names the device', async () => {
    const w = await world(), { f, slow, gone, late, fp8 } = w, mum = w.s.fx.people.mum.pubkey;
    const head = () => f.snapshot()!.ledger.record.eventId;
    // Before the run: G removed and in effect, L bound; e1 already staged to L (so the evidence has proof names to read).
    expect((await f.ensureFamilyEpochFanout({ expectedRecord: head(), maxWraps: 32 })).kind).toBe('committed');
    expect(familyEpochs(f, w, mum).map((e) => e.id)).toEqual([`e1-${fp8}`]);
    const before = await f.deliveredEpochs();
    expect(before?.get(w.familyTier)?.get(late.pubkey)?.has(`e1-${fp8}`)).toBe(true);
    expect(before?.get(w.familyTier)?.has(gone.pubkey) ?? false).toBe(false);

    // The run's evidence reads, observed (call-through: nothing is changed). The first one arms the store latency below.
    const original = f.deliveredEpochs.bind(f), reads: (DeliveredEpochs | null)[] = [], readDone = gate(), receiveQueued = gate();
    const live: { staged?: ReturnType<Fathom['ensureFamilyEpochFanout']>; received?: ReturnType<Fathom['receive']>; e2AtStaging?: unknown; snapAtListing?: unknown; firstReturn?: { sameSnapshot: boolean; lCut: boolean; receiveQueued: boolean } } = {};
    vi.spyOn(f, 'deliveredEpochs').mockImplementation(async () => {
      if (reads.length === 0) slow.hooks.metaNames = listed;
      const r = await original();
      if (reads.length === 0) { const b = f.snapshot()?.ledger.devices.get(late.pubkey); live.firstReturn = { sameSnapshot: f.snapshot() === live.snapAtListing, lCut: !!b && (b.cut !== null || b.cuts.length > 0), receiveQueued: live.received !== undefined }; }
      reads.push(r); readDone.open(); return r;
    });
    // The read's name listing has happened (epoch-delivered.ts:25); the store is slow to hand it back. Meanwhile the phone's fan-out stages e2 (now current) to L.
    const listed = async (): Promise<void> => {
      live.e2AtStaging = familyEpochs(f, w, mum).at(-1); live.snapAtListing = f.snapshot();
      slow.hooks.commit = committing;
      live.staged = f.ensureFamilyEpochFanout({ expectedRecord: head(), maxWraps: 32 });
      await receiveQueued.promise;
    };
    // The fan-out's commit (epoch-fanout.ts:212, under the writer lock) is in flight; the tablet's facts arrive and queue on the lock behind it. The commit
    // lands after the read has returned.
    const committing = async (): Promise<void> => {
      live.received = f.receive(w.tabletFacts());
      receiveQueued.open();
      await readDone.promise;
    };
    const saved = await rotateForRemovals(f);
    expect(live.e2AtStaging).toMatchObject({ id: `e2-${fp8}`, removed: [gone.pubkey] });
    expect(live.staged).toBeDefined();
    expect(await live.staged).toMatchObject({ kind: 'committed' });
    expect(live.received).toBeDefined();
    expect(await live.received).toBeDefined();

    // The interleaving happened as described: the run's first read returned under the snapshot it listed names in, with L not yet removed and the tablet's
    // facts already queued behind the fan-out commit; it lacked the e2 proof to L, which exists now; L is removed and the winning e2 names it. (Holds with or
    // without a fix that reads again in later rounds.)
    expect(live.firstReturn).toEqual({ sameSnapshot: true, lCut: false, receiveQueued: true });
    expect(reads[0]?.get(w.familyTier)?.get(late.pubkey)?.has(`e2-${fp8}`) ?? false).toBe(false);
    vi.restoreAllMocks();
    expect((await f.deliveredEpochs())?.get(w.familyTier)?.get(late.pubkey)?.has(`e2-${fp8}`)).toBe(true);
    const binding = f.snapshot()!.ledger.devices.get(late.pubkey)!;
    expect(binding.cuts.length + (binding.cut === null ? 0 : 1)).toBeGreaterThan(0);
    expect(familyEpochs(f, w, mum).find((e) => e.id === `e2-${fp8}`)?.removed).toContain(late.pubkey);
    expect(saved).toBeGreaterThanOrEqual(2);

    // The safe outcome: L holds e2 (this device staged it), so `family` moves on to e3, naming L. Checked after the run, after another run in the same session,
    // and after a reload (a new session), to tell "missed for a round" from "missed until reload" from "missed for ever".
    const rotatedAgain = (g: Fathom) => familyEpochs(g, w, mum).at(-1);
    expect(rotatedAgain(f), 'after the run').toMatchObject({ id: `e3-${fp8}`, removed: [late.pubkey] });
    await rotateForRemovals(f);
    expect(rotatedAgain(f), 'after a later run in the same session').toMatchObject({ id: `e3-${fp8}`, removed: [late.pubkey] });
    const again = await w.reopen();
    await rotateForRemovals(again);
    expect(rotatedAgain(again), 'after a reload').toMatchObject({ id: `e3-${fp8}`, removed: [late.pubkey] });
  }, 120_000);
});
