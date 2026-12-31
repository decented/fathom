/**
 * Rotation after removal, through the Runtime's own scheduler (04 §6; ruling rot24, section 6: "one Runtime-level test through the real scheduler in which
 * no test code calls the second run"). Mum's phone is the device under test, Mum's tablet her other device (its facts are authored by the fixture and
 * arrive with `receive`, as from a relay), Sam's devices G and L are bound.
 *
 * The tablet removes G. A scheduler round (`removal-rotation`, runtime.ts) rotates `family` to e2 naming G, then reads the phone's delivery evidence to judge G.
 * While that read is in progress (names listed, values not yet read, epoch-delivered.ts:25 and :32, no lock), the phone stages e2 to L (L is still bound;
 * the publish lane is stopped here, so the test calls the staging the lane would make), and the tablet's removal of L and its winning e2 naming G and L queue
 * on the writer lock behind the staging's commit (epoch-fanout.ts:212; session.ts:1565, FIFO). The phone, having staged e2 to L, must rotate `family` again,
 * naming L: the scheduler does that, without the test calling `rotateForRemovals`.
 *
 * Real Core, crypto and Runtime; memory storage; store latency through the Runtime's own `openStore` port; no Worker, relay or phone.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { listDevices, scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { epochId, epochIndexName, epochKeyName, fromHex, inProcessLocks, itemKey, memoryKeyStore, memoryStore, META, newDeviceKey, readFactTags, rootFingerprint,
  rootKeyName, rootsIndexName, tierKey, utf8, wireJson, type Fathom } from '../core';
import { insecureSeededRng } from '../core/ports';
import { EPOCH_FANOUT_PROOF_META_PREFIX } from '../core/keys/meta-seal';
import type { Store } from '../core/store/store';
import { createStyleSource } from '../ui/style';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { memoryDeviceDb } from './device-db-memory';
import { createProfile } from './profiles';
import { writeDeviceKey } from './key-names';
import { createRuntime } from './runtime';
import type { RuntimePorts } from './runtime-ports';
import type { OutboxTransport } from './outbox-driver';

const NOW = 1_800_000_000;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
async function turn() { await setImmediate(); for (let i = 0; i < 80; i++) await Promise.resolve(); }

const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `entry ${n}` } });
interface Gate { promise: Promise<void>; open(): void }
function gate(): Gate { let open!: () => void; const promise = new Promise<void>((r) => (open = r)); return { promise, open }; }

it('a scheduler round rotates `family` again, naming L, when this device staged e2 to L during the round\'s evidence read and a winning rotation then named L', async () => {
  const rng = insecureSeededRng('rotation-evidence-runtime');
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
  const records = [...s.fx.recordEvents];

  const clock = fakeClock(NOW * 1000), db = memoryDeviceDb(), raw = memoryStore(), keys = memoryKeyStore(), phone = s.fx.devices.mumPhone;
  cleanup.push(() => raw.close());
  for (const v of [s.fx.vaults.mum, s.fx.vaults.sam, s.fx.vaults.ada]) {
    const vfp = rootFingerprint(v.root);
    await keys.put(rootKeyName(v.vaultId, vfp), fromHex(v.root, 32));
    await keys.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([vfp])));
  }
  const dad = s.fx.vaults.dad, dadEpoch = epochId(1, dad.root), dadKey = tierKey(dad.root, dadEpoch, dad.tiers.family!);
  try { await keys.put(epochKeyName(dad.tiers.family!, dadEpoch), dadKey); } finally { dadKey.fill(0); }
  await keys.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([dadEpoch])));
  await writeDeviceKey(keys, phone);
  const mine = s.events.filter((e) => e.pubkey === phone.pubkey).map((e) => readFactTags(e)!.counter);
  await raw.commit({
    events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: e.pubkey === phone.pubkey, storedAt: NOW })) },
    // Mum's device batched just now, so no batch is due and nothing asks a signer.
    meta: await sealedMeta(keys, { [META.anchor]: mum, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: String(Math.max(0, ...mine)), [META.lastBatchAt]: String(NOW) }),
  });

  // The phone's database with store latency the test controls (the Runtime's own `openStore` port; call-through, nothing in the session is patched).
  const hooks = { metaNames: null as null | (() => Promise<void>), commit: null as null | (() => Promise<void>) };
  const store = new Proxy(raw, {
    get(target, key) {
      if (key === 'metaNames') return async (prefix: string, limit: number) => {
        const page = await target.metaNames(prefix, limit);
        const hook = hooks.metaNames;
        if (hook && prefix === EPOCH_FANOUT_PROOF_META_PREFIX) { hooks.metaNames = null; await hook(); }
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

  const row = await createProfile(db, { rng, clock }, { person: mum, device: phone.pubkey, role: 'adult', name: 'mum', colour: 'blue' });
  const env = fakeEnv(), errors: unknown[] = [];
  const offline = () => ({ result: Promise.resolve({ kind: 'unavailable' as const, reason: 'offline' as const }), settled: Promise.resolve() });
  const ports: RuntimePorts = { db, locks: inProcessLocks(), clock, timers: clock, rng, env, writerChannel: channelHub().endpoint(), style: createStyleSource(),
    outboxEndpoints: browserEndpointCodec, recordMediaConsent: true, liveSync: false,
    loadOutboxTransport: async () => ({ send: async () => ({ kind: 'unavailable', reason: 'offline' }), pause() {}, close: async () => {}, subscribeConnection() { return () => {}; },
      beginFactPublication: offline, beginIdentityPublication: offline }) as unknown as OutboxTransport,
    openStore: async () => store, keyStoreFor: () => sessionKeys(keys),
    reconnectSigner: async () => { throw Error('no signer in this test'); }, openChildKeyStore: async () => { throw Error('no child profiles'); }, onError: (error) => errors.push(error) };
  const runtime = createRuntime(ports); cleanup.push(() => runtime.closeProfile());
  const opened = await runtime.openProfile(row); if (!opened.ok) throw Error(opened.reason);
  const session = opened.session; await session.ready();
  // The publish lane is stopped: the one staging in this test is the one the test makes, at the point the lane could make it.
  await session.stopOutbox();
  const core: Fathom = session.fathom();
  for (let i = 0; i < 20; i++) await turn();
  type Epochs = { id: string; root_fp: string; removed?: string[] }[];
  const familyEpochs = (): Epochs => ((core.snapshot()!.model.items.get(itemKey(mum, mumVault.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[familyTier]!.epochs);
  const isCut = (device: string) => { const b = core.snapshot()!.ledger.devices.get(device); return !!b && (b.cut !== null || b.cuts.length > 0); };
  expect(familyEpochs().map((e) => e.id)).toEqual([`e1-${fp8}`]);
  expect(isCut(gone.pubkey)).toBe(false);

  // The tablet removes G (batched); received now, as from a relay. A receive does not start a scheduler round.
  const removeGone = [s.removeByDevice(tablet, gone, '0'), s.batch(tablet)].map((e) => JSON.parse(wireJson(e)) as unknown);
  await core.receive(removeGone);
  expect(isCut(gone.pubkey)).toBe(true);

  // The tablet's next facts: it removed L (batched) and rotated `family` to e2 naming G and L, later in fold order than the phone's e2, so it wins.
  const tabletFacts = () => {
    for (let i = 0; i < 6; i++) s.fact(bump, 'mum', 'private', ENTRY(100 + i));
    const removal = s.removeByDevice(tablet, late, '0');
    const config = s.fact(tablet, 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'edit', set: { tiers: { [familyTier]: { name: 'family', members: [mum],
      epochs: [e1, { id: `e2-${fp8}`, root_fp: fp, removed: [gone.pubkey, late.pubkey].sort() }] } } } });
    const batch = s.batch(tablet);
    return [removal, config, batch].map((e) => JSON.parse(wireJson(e)) as unknown);
  };

  // The scheduler's evidence reads, observed call-through; the first one arms the store latency (as in tier-rotation-evidence-stale.test.ts).
  const original = core.deliveredEpochs.bind(core), readDone = gate(), receiveQueued = gate();
  const live: { reads: number; staged?: Promise<unknown>; received?: Promise<unknown>; e2AtStaging?: unknown; firstLacksE2?: boolean; lCutAtFirstReturn?: boolean } = { reads: 0 };
  vi.spyOn(core, 'deliveredEpochs').mockImplementation(async () => {
    const first = live.reads++ === 0;
    if (first) hooks.metaNames = listed;
    const r = await original();
    if (first) { live.firstLacksE2 = !(r?.get(familyTier)?.get(late.pubkey)?.has(`e2-${fp8}`) ?? false); live.lCutAtFirstReturn = isCut(late.pubkey); readDone.open(); }
    return r;
  });
  const listed = async (): Promise<void> => {
    live.e2AtStaging = familyEpochs().at(-1);
    hooks.commit = committing;
    live.staged = core.ensureFamilyEpochFanout({ expectedRecord: core.snapshot()!.ledger.record.eventId, maxWraps: 32 });
    await receiveQueued.promise;
  };
  const committing = async (): Promise<void> => {
    live.received = core.receive(tabletFacts());
    receiveQueued.open();
    await readDone.promise;
  };

  // A scheduler round (the page comes to the foreground). No test code runs the rotation.
  env.emit('focus');
  const last = () => familyEpochs().at(-1);
  for (let i = 0; i < 300 && !(last()?.id === `e3-${fp8}`); i++) {
    await turn(); await new Promise((yes) => setTimeout(yes, 10));
    // Later rounds come on their own: the 30 s tick while visible.
    if (i % 50 === 49) await clock.advance(30_000);
  }
  // The order happened as described: the round's first read ran while e2 named only G, lacked e2 to L, and returned before L's removal settled.
  expect(live.e2AtStaging).toMatchObject({ id: `e2-${fp8}`, removed: [gone.pubkey] });
  expect(await live.staged).toMatchObject({ kind: 'committed' });
  expect(await live.received).toBeDefined();
  expect(live.firstLacksE2).toBe(true);
  expect(live.lCutAtFirstReturn).toBe(false);
  expect(isCut(late.pubkey)).toBe(true);
  expect(familyEpochs().find((e) => e.id === `e2-${fp8}`)?.removed).toContain(late.pubkey);
  vi.restoreAllMocks();
  expect((await core.deliveredEpochs())?.get(familyTier)?.get(late.pubkey)?.has(`e2-${fp8}`)).toBe(true);
  // The safe outcome, by the scheduler alone: `family` moved on to e3, naming L.
  expect(last()).toMatchObject({ id: `e3-${fp8}`, removed: [late.pubkey] });
  expect(errors).toEqual([]);
}, 120_000);
