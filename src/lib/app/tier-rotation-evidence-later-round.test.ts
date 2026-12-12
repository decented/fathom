/**
 * Rotation after removal, the delivery evidence and its staging generation, through the Runtime's own scheduler (04 §6; ruling rot24 E2, review24 F2 and the
 * build report's "E2 is shown at the port level only"). Two scheduler rounds, the second a later one, and no test code calls `rotateForRemovals`.
 *
 * Mum's phone is the device under test, Mum's tablet her other device (its facts are authored by the fixture and arrive with `receive`, as from a relay), Sam's
 * devices G and L are bound. A scheduler round rotates `family` to e2 naming G. The tablet then cuts L, and its e2 naming G and L wins: L is answered at e2, and
 * this device never delivered e2 to L, so the next round reads the evidence, judges "not sent" and rotates nothing. Then a hand-over record for L commits
 * (`recordEpochHandover`, ruling F8: what a guardian's device records of a hosted child profile's keys, committed even for a device a removal already names; the
 * one commit allowed to that) and raises the staging generation. The later round must judge L again from a fresh read, see that e2 was delivered to L, and
 * rotate `family` on to e3 naming L: a "not sent" cached for the session would never see the record.
 *
 * Real Core, crypto and Runtime; memory storage; no Worker, relay or phone.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fakeClock } from '../../../test/fake-signer';
import { channelHub, fakeEnv, sessionKeys } from '../../../test/fakes/runtime-fakes';
import { epochId, epochIndexName, epochKeyName, fromHex, inProcessLocks, itemKey, memoryKeyStore, memoryStore, META, newDeviceKey, readFactTags, rootFingerprint,
  rootKeyName, rootsIndexName, tierKey, utf8, wireJson, type Fathom } from '../core';
import { insecureSeededRng } from '../core/ports';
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

it('a later scheduler round judges again after a hand-over record commits for a device the snapshot already shows cut, and rotates `family` on, naming it', async () => {
  const rng = insecureSeededRng('rotation-evidence-later-round');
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

  const row = await createProfile(db, { rng, clock }, { person: mum, device: phone.pubkey, role: 'adult', name: 'mum', colour: 'blue' });
  const env = fakeEnv(), errors: unknown[] = [];
  const offline = () => ({ result: Promise.resolve({ kind: 'unavailable' as const, reason: 'offline' as const }), settled: Promise.resolve() });
  const ports: RuntimePorts = { db, locks: inProcessLocks(), clock, timers: clock, rng, env, writerChannel: channelHub().endpoint(), style: createStyleSource(),
    outboxEndpoints: browserEndpointCodec, recordMediaConsent: true, liveSync: false,
    loadOutboxTransport: async () => ({ send: async () => ({ kind: 'unavailable', reason: 'offline' }), pause() {}, close: async () => {}, subscribeConnection() { return () => {}; },
      beginFactPublication: offline, beginIdentityPublication: offline }) as unknown as OutboxTransport,
    openStore: async () => raw, keyStoreFor: () => sessionKeys(keys),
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

  // Round 1 (the page comes to the foreground): `family` to e2 naming G. No test code runs the rotation.
  const rounds = async (until: () => boolean): Promise<void> => {
    for (let i = 0; i < 300 && !until(); i++) {
      await turn(); await new Promise((yes) => setTimeout(yes, 10));
      // Later rounds come on their own: the 30 s tick while visible.
      if (i % 50 === 49) await clock.advance(30_000);
    }
  };
  const last = () => familyEpochs().at(-1);
  // The scheduler's evidence reads, observed call-through.
  const original = core.deliveredEpochs.bind(core);
  let reads = 0;
  vi.spyOn(core, 'deliveredEpochs').mockImplementation(async () => { reads++; return original(); });
  env.emit('focus');
  await rounds(() => last()?.id === `e2-${fp8}`);
  expect(last()).toMatchObject({ id: `e2-${fp8}`, removed: [gone.pubkey] });

  // The tablet cuts L and its e2 naming G and L wins. L is answered at e2, undelivered by this device. A round judges it from a read: not sent, nothing rotated.
  await core.receive(tabletFacts());
  expect(isCut(late.pubkey)).toBe(true);
  expect(last()).toMatchObject({ id: `e2-${fp8}`, removed: [gone.pubkey, late.pubkey].sort() });
  const before = reads;
  env.emit('focus');
  await rounds(() => reads > before);
  for (let i = 0; i < 30; i++) await turn(); // the round finishes: its judgement is stored and it finds nothing owed
  expect(reads, 'the round read the evidence to judge L').toBeGreaterThan(before);
  expect((await original())?.get(familyTier)?.get(late.pubkey)?.has(`e2-${fp8}`) ?? false).toBe(false);
  expect(last()).toMatchObject({ id: `e2-${fp8}`, removed: [gone.pubkey, late.pubkey].sort() });

  // The hand-over record for L (a hosted child profile's give, ruling F8) commits for a device the snapshot already shows cut, and raises the generation.
  const generation = core.epochStagingGeneration();
  expect(await core.recordEpochHandover(core.snapshot()!, late.pubkey, [{ tierId: familyTier, epochs: [`e2-${fp8}`] }])).toBe('committed');
  expect(core.epochStagingGeneration()).toBe(generation + 1);
  expect((await original())?.get(familyTier)?.get(late.pubkey)?.has(`e2-${fp8}`)).toBe(true);

  // A later scheduler round (the page comes to the foreground again) reads again, finds e2 delivered to L, and rotates `family` on, naming L alone.
  const beforeLater = reads;
  env.emit('focus');
  await rounds(() => last()?.id === `e3-${fp8}`);
  expect(reads, 'the later round read the evidence again').toBeGreaterThan(beforeLater);
  expect(last()).toMatchObject({ id: `e3-${fp8}`, removed: [late.pubkey] });
  expect(errors).toEqual([]);
}, 120_000);
