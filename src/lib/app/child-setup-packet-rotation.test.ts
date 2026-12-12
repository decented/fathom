import { afterEach, describe, expect, it } from 'vitest';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { epochIndexName, epochKeyName, epochId, fromHex, itemKey, newDeviceKey, openFact, rootFingerprint, rootKeyName, rootsIndexName, tierKey, toHex, utf8, wireJson, type DeviceKey, type Fathom } from '../core';
import { readFactTags } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META } from '../core/store/store';
import { proveChildDeviceSetup } from '../core/sync/child-device-setup';
import { openDeviceEpochEnvelope } from '../core/sync/device-epoch-envelope';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { rotateForRemovals } from './tier-rotation';

// Finding F7 (review 24): a child's set-up packet hands over every epoch of the guardian's `family` tier and writes no staging evidence (spec 04 §6). Through
// real core sessions, with Mum's phone P as the device under test and Mum's tablet T as her other device:
//  1. Sam's device G is removed; P's rotation task rotates Mum's `family` tier to e2 naming G.
//  2. P sets up Sam's new device C through the real ceremony (issue, hello, confirm, packet). The packet carries `family` e2.
//  3. T, which has seen C's binding and C's removal but not P's e2 config, writes its own e2 (same id, so the same key) naming G and C. Its Lamport value is
//     one more than the highest it has seen, C's binding, which P wrote after its e2 config, so T's version is later in fold order (05 §3) and wins.
//  4. P receives T's facts and runs its rotation task again.
// Two arms on separate worlds. Control: P's publish lane stages its family fan-out after the binding (so its evidence shows e2 sent to C). Hole: it does not
// (the lane stages only while the app is visible and online, session-outbox-lifecycle.ts:116-118; P is put away or goes offline once the packet is sent).
// The safe outcome in both arms: P rotates `family` on to e3 naming C, and a family entry written afterwards is not readable with C's keys.
// Test PINs are 123456 (none is needed here: no profile is locked).

const sessions: Fathom[] = [];
afterEach(async () => { for (const f of sessions.splice(0)) await f.close().catch(() => undefined); });

const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-11-24', mode: 'write', text: `entry ${n}` } });
type Epochs = { id: string; root_fp: string; removed?: string[] }[];

async function world(seed: string) {
  const rng = insecureSeededRng(seed);
  const tablet = newDeviceKey(rng), gone = newDeviceKey(rng), fresh = newDeviceKey(rng), bump = newDeviceKey(rng);
  const s = scenario({ mumTablet: { key: tablet, owner: 'mum' }, samGone: { key: gone, owner: 'sam' }, samFresh: { key: fresh, owner: 'sam' } });
  s.standardFamily();
  // Mum's phone binds her tablet and Sam's device G; Mum's identity batches them.
  s.bindChild('mumPhone', tablet);
  s.bindChild('mumPhone', gone);
  s.batch('mumPhone');
  s.fact(tablet, 'mum', 'private', ENTRY(1));
  s.batch(tablet);
  const mumVault = s.fx.vaults.mum, mum = s.fx.people.mum.pubkey, familyTier = mumVault.tiers.family!, fp = rootFingerprint(mumVault.root), fp8 = fp.slice(0, 8);
  const e1 = { id: epochId(1, mumVault.root), root_fp: fp };
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'create', set: { vault: mumVault.vaultId, roots: {}, tiers: { [familyTier]: { name: 'family', members: [mum], epochs: [e1] } } } });
  // G removed (cut at its start: it never wrote), batched: in effect, nothing rotated yet. Both of Mum's devices have this.
  s.removeByDevice('mumPhone', gone, '0');
  s.batch('mumPhone');
  const records = [...s.fx.recordEvents];
  const clock = fakeClock(1_800_000_000_000), locks = inProcessLocks();

  const keyStore = memoryKeyStore(), store = memoryStore(), key = s.fx.devices.mumPhone;
  for (const v of [s.fx.vaults.mum, s.fx.vaults.sam, s.fx.vaults.ada]) {
    const vfp = rootFingerprint(v.root);
    await keyStore.put(rootKeyName(v.vaultId, vfp), fromHex(v.root, 32));
    await keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([vfp])));
  }
  const dad = s.fx.vaults.dad, dadEpoch = epochId(1, dad.root), dadKey = tierKey(dad.root, dadEpoch, dad.tiers.family!);
  await keyStore.put(epochKeyName(dad.tiers.family!, dadEpoch), dadKey);
  await keyStore.put(epochIndexName(dad.tiers.family!), utf8(JSON.stringify([dadEpoch])));
  const mine = s.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter);
  await store.commit({
    events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: e.pubkey === key.pubkey, storedAt: 1_800_000_000 })) },
    meta: await sealedMeta(keyStore, { [META.anchor]: mum, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: String(Math.max(0, ...mine)) }),
  });
  const deps = { store, keyStore, locks, device: key as DeviceKey, person: mum, signer: fakeSigner({ key: s.fx.people.mum.key, clock }), rng: insecureSeededRng(seed + '-phone'), clock,
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 };
  const f = await openFathom(deps);
  sessions.push(f);
  const reopen = async (g: Fathom): Promise<Fathom> => { await g.close(); const again = await openFathom(deps); sessions.push(again); return again; };

  /** The tablet's facts the relays carry next: it removed C (batched by Mum's identity) and rotated `family` to e2, naming G and C, against the e1 config (it has
   * not seen P's e2). Its Lamport values follow the highest it has seen, C's binding (05 §3); the scenario's clock is moved there with facts never delivered here. */
  const tabletFacts = (bindingL: number) => {
    for (let i = 0; s.events.length < bindingL; i++) s.fact(bump, 'mum', 'private', ENTRY(100 + i));
    const removal = s.removeByDevice(tablet, fresh, '0');
    const config = s.fact(tablet, 'mum', 'private', { type: 'vault.config', item: mumVault.vaultId, op: 'edit', set: { tiers: { [familyTier]: { name: 'family', members: [mum],
      epochs: [e1, { id: `e2-${fp8}`, root_fp: fp, removed: [gone.pubkey, fresh.pubkey].sort() }] } } } });
    const batch = s.batch(tablet);
    return { config, wires: [removal, config, batch].map((e) => JSON.parse(wireJson(e)) as unknown) };
  };
  const familyEpochs = (g: Fathom): Epochs => ((g.snapshot()!.model.items.get(itemKey(mum, mumVault.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[familyTier]!.epochs);
  return { s, f, rng, clock, mum, mumVault, familyTier, fp8, gone, fresh, tabletFacts, familyEpochs, reopen };
}

/** P sets up Sam's new device C through the guardian's ceremony (as `bind` in child-device-removal.test.ts), with C's key made up front. */
async function setUp(w: Awaited<ReturnType<typeof world>>) {
  const f = w.f, child = w.s.fx.people.sam.pubkey;
  const issued = await f.issueChildDeviceSetup({ child });
  if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
  const qr = parseChildDeviceSetupQr(issued.qr);
  const hello = buildDeviceSetupHello({ device: w.fresh, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
  expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
  const confirmed = await f.confirmChildDeviceSetup(issued.ceremony);
  if (confirmed.kind !== 'bound') throw new Error('confirm refused: ' + confirmed.reason);
  const packet = await f.childDeviceSetupPacket(issued.ceremony);
  if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
  return { qr, packet };
}

/** The `family` epochs in the epoch deliveries of `wires` addressed to `device`, with each key's hex. */
function familyDelivered(wires: readonly string[], device: DeviceKey, familyTier: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const wire of wires) {
    const scope = new OpeningScope();
    try { const e = openDeviceEpochEnvelope(wire, device, scope); if (e.tierId === familyTier) for (const [epoch, k] of e.keys) out.set(epoch, toHex(k)); } catch { /* not an epoch delivery to it */ } finally { scope.cancel(); }
  }
  return out;
}

async function run(arm: 'control' | 'hole') {
  const w = await world(`f7-setup-packet-${arm}`), { f, fresh, gone, fp8, familyTier, mum } = w;
  const head = () => f.snapshot()!.ledger.record.eventId;
  const e2 = `e2-${fp8}`, mumRoot = w.s.fx.vaults.mum.root;

  // 1. P's rotation task (the scheduler's `removal-rotation`, runtime.ts:1530-1539) answers G's removal: `family` moves to e2 naming G.
  expect(await rotateForRemovals(f)).toBeGreaterThanOrEqual(1);
  expect(w.familyEpochs(f).at(-1)).toEqual({ id: e2, root_fp: rootFingerprint(mumRoot), removed: [gone.pubkey] });
  const configState = f.snapshot()!.model.items.get(itemKey(mum, w.mumVault.vaultId, 'vault.config'))!.result.state!;
  const phoneE2L = Math.max(...configState.factIds.map((id) => Number(f.snapshot()!.ledger.facts.get(id)!.l)));

  // 2. P sets up C. The packet hands C the `family` tier's e2, whose key is the one derived from Mum's root, e2 and the tier.
  const { qr, packet } = await setUp(w);
  const handed = familyDelivered(packet.wires, fresh, familyTier);
  expect(handed.get(e2)).toBe(toHex(tierKey(mumRoot, e2, familyTier)));
  const binding = f.snapshot()!.ledger.devices.get(fresh.pubkey)!, bindingL = Number(f.snapshot()!.ledger.facts.get(binding.bindingFactId)!.l);
  expect(bindingL).toBeGreaterThan(phoneE2L);
  // Flipped by ruling F7 (read25 change 7): this assertion used to pin the defect, that the packet left no evidence for C. What a packet hands over counts as
  // delivered: its hand-over record shows e2 delivered to C. That the packet staged no fan-out wrap is shown by test 6 (child-setup-handover.test.ts).
  expect((await f.deliveredEpochs())?.get(familyTier)?.get(fresh.pubkey)?.has(e2)).toBe(true);

  if (arm === 'control') {
    // The publish lane's next pass after the binding (wrap-publisher.ts:312-327: a new bound-device set stages again) stages `family` to C.
    expect((await f.ensureFamilyEpochFanout({ expectedRecord: head(), maxWraps: 32 })).kind).toBe('committed');
    expect((await f.deliveredEpochs())?.get(familyTier)?.get(fresh.pubkey)?.has(e2)).toBe(true);
  }

  // 3. The tablet's facts arrive (sync receive). T's config is later in fold order than P's e2 config, as 05 §3 implies, and wins: e2 now names G and C.
  const t = w.tabletFacts(bindingL);
  await f.receive(t.wires);
  expect(Number(f.snapshot()!.ledger.facts.get(t.config.id)!.l)).toBeGreaterThan(phoneE2L);
  const b = f.snapshot()!.ledger.devices.get(fresh.pubkey)!;
  expect(b.cuts.length + (b.cut === null ? 0 : 1)).toBeGreaterThan(0);
  expect(w.familyEpochs(f).at(-1)).toEqual({ id: e2, root_fp: rootFingerprint(mumRoot), removed: [gone.pubkey, fresh.pubkey].sort() });
  const evidence = await f.deliveredEpochs();
  expect(evidence).not.toBeNull();
  // Flipped by ruling F7 (read25 change 7), as above: with no fan-out staged, the hand-over record alone shows e2 delivered to C.
  if (arm === 'hole') expect(evidence!.get(familyTier)?.get(fresh.pubkey)?.has(e2)).toBe(true);

  // 4. P's rotation task runs again after the receive.
  await rotateForRemovals(f);
  const after = w.familyEpochs(f).at(-1);
  // A family entry P writes now; C's keys are those the packet handed over, as C's own proof of it keeps them (02 §3).
  const scope = new OpeningScope();
  const proof = proveChildDeviceSetup({ qr, device: fresh, wires: packet.wires, scope });
  const saved = await f.save({ vaultOwner: mum, tierName: 'family', content: ENTRY(900) });
  if (!saved.ok) throw new Error('entry refused: ' + saved.reason);
  const entryEpoch = f.snapshot()!.ledger.facts.get(saved.event.id)!.epochId;
  const cOpens = openFact(saved.event, (tier, epoch) => proof.keys.get(tier)?.get(epoch)?.slice() ?? null).ok;
  // After a reload (a new session, an empty judgement cache) and another run.
  const again = await w.reopen(f);
  await rotateForRemovals(again);
  const afterReload = w.familyEpochs(again).at(-1);
  scope.cancel();
  return { after, entryEpoch, cOpens, afterReload, e3: `e3-${fp8}`, fresh: fresh.pubkey };
}

describe('a child\'s set-up packet and a concurrent same-id rotation (review 24, F7)', () => {
  it('a guardian that handed the current family epoch to a child\'s device in its set-up packet rotates again once a winning rotation names that device', async () => {
    const control = await run('control');
    expect(control.after, 'control (fan-out staged to C): after the run').toMatchObject({ id: control.e3, removed: [control.fresh] });
    expect(control.cOpens, 'control: C opens a family entry written after its removal').toBe(false);

    const hole = await run('hole');
    expect(hole.after, 'hole (packet only): after the run').toMatchObject({ id: hole.e3, removed: [hole.fresh] });
    expect(hole.entryEpoch, 'hole: epoch of a family entry written after the run').toBe(hole.e3);
    expect(hole.cOpens, 'hole: C opens a family entry written after its removal').toBe(false);
    expect(hole.afterReload, 'hole: after a reload and another run').toMatchObject({ id: hole.e3, removed: [hole.fresh] });
  }, 120_000);
});
