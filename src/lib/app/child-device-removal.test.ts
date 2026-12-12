import { describe, expect, it, vi } from 'vitest';
import { ADA, addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { newDeviceKey, type DeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { openDeviceEpochEnvelope } from '../core/sync/device-epoch-envelope';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { proveChildDeviceSetup } from '../core/sync/child-device-setup';
import { memoryStore } from '../core/store/memory';
import { installChildDevice } from './child-device-setup';
import { removeChildDevice } from './child-devices';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import type { ProfileSession } from './runtime';
import { pendingRotations } from './tier-rotation';
import { toHex } from '../core/bytes';
import { itemKey } from '../core/model/context';

// Removing a child's device over relays (02 §4, 04 §6; M4 task 10): the guardian writes the removal, the child's `own` tier and the guardian's `family` tier
// move to their next epoch, and the ordinary fan-out delivers the new epochs to the child's remaining device only.

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];

async function guardianWithChild() {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
  const row = await w.setUpGuardian(undefined, { lock: false });
  const s = await w.open(w.main.runtime, row);
  await addChild(w, s, 'sam', { ...SAM, profile: undefined });
  await s.withHost(async (host) => {
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: RELAYS, media: [] } }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
  });
  await s.settled();
  return { w, s, row, child: s.fathom().snapshot()!.ledger.record.children[0]!.pubkey };
}

/** A child device bound through the guardian's ceremony, with its setup data. */
async function bind(s: ProfileSession, w: ReturnType<typeof familyWorld>, child: string) {
  const f = s.fathom();
  const issued = await f.issueChildDeviceSetup({ child });
  if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
  const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
  const hello = buildDeviceSetupHello({ device: target, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
  expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
  const confirmed = await f.confirmChildDeviceSetup(issued.ceremony);
  if (confirmed.kind !== 'bound') throw new Error('confirm refused: ' + confirmed.reason);
  const packet = await f.childDeviceSetupPacket(issued.ceremony);
  if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
  return { qr, target, packet };
}

/** The tier ids and epochs of every epoch delivery in `wires` addressed to `device`. */
function opened(wires: readonly string[], device: DeviceKey): { tier: string; epochs: string[] }[] {
  const out: { tier: string; epochs: string[] }[] = [];
  for (const wire of wires) {
    const scope = new OpeningScope();
    try { const e = openDeviceEpochEnvelope(wire, device, scope); out.push({ tier: e.tierId, epochs: [...e.keys.keys()] }); } catch { /* not an epoch delivery to it */ } finally { scope.cancel(); }
  }
  return out;
}

/** Two audience tiers of the guardian's vault (09 §3): one with the child, one without. */
async function audiences(s: ProfileSession, w: ReturnType<typeof familyWorld>, person: string, child: string): Promise<{ withChild: string; without: string }> {
  const withChild = toHex(w.rng.bytes(16)), without = toHex(w.rng.bytes(16));
  await s.withHost(async (host) => {
    const snap = host.fathom().snapshot()!, mine = snap.ledger.record.vaults.find((v) => v.pubkey === person)!;
    const vaults = snap.ledger.record.vaults.map((v) => v.pubkey === person ? { ...v, tiers: { ...v.tiers, [`a:${withChild}`]: withChild, [`a:${without}`]: without } } : v);
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(snap), { vaults }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('record refused: ' + saved.reason);
    const after = host.fathom().snapshot()!, state = after.model.items.get(itemKey(person, mine.vaultId, 'vault.config'))?.result.state ?? null;
    const tiers = { ...((state?.fields['tiers'] as Record<string, unknown> | undefined) ?? {}) };
    const first = [{ id: 'e1-' + mine.rootFp.slice(0, 8), root_fp: mine.rootFp }];
    tiers[withChild] = { name: `a:${withChild}`, members: [person, child], epochs: first };
    tiers[without] = { name: `a:${without}`, members: [person], epochs: first };
    const content = state ? { type: 'vault.config' as const, item: mine.vaultId, op: 'edit' as const, set: { tiers } }
      : { type: 'vault.config' as const, item: mine.vaultId, op: 'create' as const, set: { vault: mine.vaultId, roots: {}, tiers } };
    const config = await host.fathom().saveMany([{ vaultOwner: person, tierName: 'private', content }], { expectedItems: [{ vaultOwner: person, item: mine.vaultId, type: 'vault.config', factIds: state?.factIds ?? null }] });
    if (!config.ok) throw new Error('config refused: ' + config.reason);
  });
  await s.settled();
  return { withChild, without };
}

describe('removing a child\'s device over relays (M4 task 10)', () => {
  it('rotates the child\'s own tier and the guardian\'s family tier; new epochs reach the remaining child device, never the removed one', async () => {
    const { w, s, row, child } = await guardianWithChild();
    const gone = await bind(s, w, child), stays = await bind(s, w, child);
    // The remaining device installs Sam's profile from its setup data.
    const scope = new OpeningScope();
    const proof = proveChildDeviceSetup({ qr: stays.qr, device: stays.target, wires: stays.packet.wires, scope });
    const installed = await installChildDevice({ db: w.db, rng: w.rng, clock: w.clock, locks: w.locks, keyStoreFor: w.keyStoreFor,
      openStore: async (device) => { if (!w.stores.has(device)) w.stores.set(device, memoryStore()); return w.stores.get(device)!; } }, { qr: stays.qr, device: stays.target, proof });
    scope.cancel();
    if (!installed.ok) throw new Error(installed.reason);
    // Staged before the removal: the fan-out so far.
    const f = s.fathom(), head = () => f.snapshot()!.ledger.record.eventId;
    await f.ensureFamilyEpochFanout({ expectedRecord: head() });
    await f.ensureChildEpochFanout({ expectedRecord: head() });
    const before = new Set((await w.store(row).events()).map((event) => event.id));
    const record = f.snapshot()!.ledger.record, ownTier = record.vaults.find((v) => v.pubkey === child)!.tiers['own']!, mine = record.vaults.find((v) => v.pubkey === row.person)!;
    const familyTier = mine.tiers['family']!, childFp8 = record.vaults.find((v) => v.pubkey === child)!.rootFp.slice(0, 8), mineFp8 = mine.rootFp.slice(0, 8);
    expect(pendingRotations(f.snapshot(), row.person, () => true)).toEqual([]);

    // The guardian removes the device it chose (confirmed in Fathom first).
    const asked: string[] = [];
    const outcome = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async (r) => (asked.push(r.kind + ':' + ('chosen' in r ? 'chosen' : '')), true) }, { device: gone.target.pubkey }, new AbortController().signal));
    expect(asked).toEqual(['cut-child-device:chosen']);
    expect(outcome.status).not.toBe('refused');
    const snap = f.snapshot()!;
    expect(snap.ledger.devices.get(gone.target.pubkey)!.cuts.length + (snap.ledger.devices.get(gone.target.pubkey)!.cut === null ? 0 : 1)).toBeGreaterThan(0);
    // Both rotations are saved and nothing more is owed; the guardian reads and writes the new epochs (its roots derive them).
    expect(pendingRotations(snap, row.person, () => true)).toEqual([]);
    expect(f.canReadEpoch(ownTier, `e2-${childFp8}`)).toBe(true);
    expect(f.canReadEpoch(familyTier, `e2-${mineFp8}`)).toBe(true);

    // The fan-out after the removal: the new epochs go to the remaining device, nothing new to the removed one.
    await f.ensureFamilyEpochFanout({ expectedRecord: head() });
    await f.ensureChildEpochFanout({ expectedRecord: head() });
    const fresh = (await w.store(row).events()).filter((event) => !before.has(event.id) && event.kind === 1059).map((event) => event.wire);
    expect(opened(fresh, gone.target)).toEqual([]);
    const toStays = opened(fresh, stays.target);
    expect(toStays.some((d) => d.tier === ownTier && d.epochs.includes(`e2-${childFp8}`))).toBe(true);
    expect(toStays.some((d) => d.tier === familyTier && d.epochs.includes(`e2-${mineFp8}`))).toBe(true);
    await s.close();
    await w.main.runtime.closeProfile();

    // The remaining device takes them and reads the new epochs.
    const cs = await w.open(w.tab().runtime, installed.profile), cf = cs.fathom();
    for (const wire of fresh) {
      const result = await cf.acceptDeviceEpochEnvelope(wire, { expectedRecord: cf.snapshot()!.ledger.record.eventId });
      expect(['accepted', 'refused']).toContain(result.kind);
    }
    expect(cf.canReadEpoch(ownTier, `e2-${childFp8}`)).toBe(true);
    expect(cf.canReadEpoch(familyTier, `e2-${mineFp8}`)).toBe(true);
    await cs.close();
  });

  it('one child\'s scope that cannot be staged holds up only itself: the other child\'s wraps are staged and the failure is reported', async () => {
    const { w, s, row, child } = await guardianWithChild();
    await addChild(w, s, 'ada', { ...ADA, profile: undefined });
    const stays = await bind(s, w, child);
    const f = s.fathom(), snap = f.snapshot()!, ada = snap.ledger.record.children.find((c) => c.pubkey !== child)!.pubkey;
    const adaVault = snap.ledger.record.vaults.find((v) => v.pubkey === ada)!;
    // Ada's config lists her `own` tier under another name: her scope's metadata is unusable here.
    const state = snap.model.items.get(itemKey(ada, adaVault.vaultId, 'vault.config'))?.result.state ?? null;
    const tiers = { ...((state?.fields['tiers'] as Record<string, unknown> | undefined) ?? {}), [adaVault.tiers['own']!]: { name: 'keepers', members: [ada] } };
    const content = state ? { type: 'vault.config' as const, item: adaVault.vaultId, op: 'edit' as const, set: { tiers } }
      : { type: 'vault.config' as const, item: adaVault.vaultId, op: 'create' as const, set: { vault: adaVault.vaultId, roots: {}, tiers } };
    const saved = await f.saveMany([{ vaultOwner: ada, tierName: 'keepers', content }], { expectedItems: [{ vaultOwner: ada, item: adaVault.vaultId, type: 'vault.config', factIds: state?.factIds ?? null }] });
    if (!saved.ok) throw new Error('config refused: ' + saved.reason);
    const before = new Set((await w.store(row).events()).map((event) => event.id));
    const result = await f.ensureChildEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId });
    expect(result).toMatchObject({ kind: 'committed', failed: ['invalid-local-state'] });
    const fresh = (await w.store(row).events()).filter((event) => !before.has(event.id) && event.kind === 1059).map((event) => event.wire);
    const ownTier = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === child)!.tiers['own']!;
    expect(opened(fresh, stays.target).some((d) => d.tier === ownTier)).toBe(true);
    await s.close();
  });

  it('rotates the guardian\'s audience tier that includes the child, never one without; the new epoch reaches the remaining device only', async () => {
    const { w, s, row, child } = await guardianWithChild();
    const gone = await bind(s, w, child), stays = await bind(s, w, child);
    const { withChild, without } = await audiences(s, w, row.person, child);
    const f = s.fathom(), head = () => f.snapshot()!.ledger.record.eventId;
    await f.ensureChildEpochFanout({ expectedRecord: head() });
    const before = new Set((await w.store(row).events()).map((event) => event.id));
    const fp8 = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === row.person)!.rootFp.slice(0, 8);
    const outcome = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: gone.target.pubkey }, new AbortController().signal));
    expect(outcome.status).not.toBe('refused');
    expect(pendingRotations(f.snapshot(), row.person, () => true)).toEqual([]);
    const mine = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === row.person)!;
    const tiers = f.snapshot()!.model.items.get(itemKey(row.person, mine.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>;
    expect(tiers[withChild]!.epochs.at(-1)).toMatchObject({ id: `e2-${fp8}`, removed: [gone.target.pubkey] });
    expect(tiers[without]!.epochs.map((e) => e.id)).toEqual([`e1-${fp8}`]);
    expect(f.canReadEpoch(withChild, `e2-${fp8}`)).toBe(true);
    await f.ensureChildEpochFanout({ expectedRecord: head() });
    const fresh = (await w.store(row).events()).filter((event) => !before.has(event.id) && event.kind === 1059).map((event) => event.wire);
    expect(opened(fresh, gone.target)).toEqual([]);
    expect(opened(fresh, stays.target).some((d) => d.tier === withChild && d.epochs.includes(`e2-${fp8}`))).toBe(true);
    expect(opened(fresh, stays.target).some((d) => d.tier === without)).toBe(false);
    await s.close();
  });

  it('delivers a guardian\'s audience tier to a child\'s device only when the audience includes the child', async () => {
    const { w, s, row, child } = await guardianWithChild();
    const stays = await bind(s, w, child);
    const scope = new OpeningScope();
    const proof = proveChildDeviceSetup({ qr: stays.qr, device: stays.target, wires: stays.packet.wires, scope });
    const installed = await installChildDevice({ db: w.db, rng: w.rng, clock: w.clock, locks: w.locks, keyStoreFor: w.keyStoreFor,
      openStore: async (device) => { if (!w.stores.has(device)) w.stores.set(device, memoryStore()); return w.stores.get(device)!; } }, { qr: stays.qr, device: stays.target, proof });
    scope.cancel();
    if (!installed.ok) throw new Error(installed.reason);
    const { withChild: withSam, without } = await audiences(s, w, row.person, child);
    const f = s.fathom(), before = new Set((await w.store(row).events()).map((event) => event.id));
    expect(await f.ensureChildEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'committed' });
    const fresh = (await w.store(row).events()).filter((event) => !before.has(event.id) && event.kind === 1059).map((event) => event.wire);
    const tiers = new Set(opened(fresh, stays.target).map((d) => d.tier));
    expect(tiers.has(withSam)).toBe(true);
    expect(tiers.has(without)).toBe(false);
    await s.close();
    await w.main.runtime.closeProfile();
    const cs = await w.open(w.tab().runtime, installed.profile), cf = cs.fathom(), fp8 = cf.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === row.person)!.rootFp.slice(0, 8);
    for (const wire of fresh) await cf.acceptDeviceEpochEnvelope(wire, { expectedRecord: cf.snapshot()!.ledger.record.eventId });
    expect(cf.canReadEpoch(withSam, `e1-${fp8}`)).toBe(true);
    expect(cf.canReadEpoch(without, `e1-${fp8}`)).toBe(false);
    await cs.close();
  });

  it('a guardian that delivered the current epoch to a device the winning rotation already names rotates that tier again, naming it (04 §6, concurrent rotations)', async () => {
    const { w, s, row, child } = await guardianWithChild();
    const gone = await bind(s, w, child), late = await bind(s, w, child);
    const f = s.fathom(), head = () => f.snapshot()!.ledger.record.eventId, signal = new AbortController().signal;
    const sam = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === child)!, ownTier = sam.tiers['own']!, fp8 = sam.rootFp.slice(0, 8);
    const config = () => f.snapshot()!.model.items.get(itemKey(child, sam.vaultId, 'vault.config'))!.result.state!;
    const ownEpochs = () => (config().fields['tiers'] as Record<string, { epochs: { id: string; root_fp: string; removed?: string[] }[] }>)[ownTier]!.epochs;
    // This guardian removes one device and rotates Sam's `own` tier to e2, naming it; then it delivers e2 to the other device.
    expect((await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: gone.target.pubkey }, signal))).status).not.toBe('refused');
    expect(ownEpochs().at(-1)).toMatchObject({ id: `e2-${fp8}`, removed: [gone.target.pubkey] });
    await f.ensureChildEpochFanout({ expectedRecord: head() });
    const delivered = await f.deliveredEpochs();
    expect(delivered?.get(ownTier)?.get(late.target.pubkey)?.has(`e2-${fp8}`)).toBe(true);
    expect(delivered?.get(ownTier)?.get(gone.target.pubkey)?.has(`e2-${fp8}`) ?? false).toBe(false);
    // Another guardian, who had seen both removals, rotated to the same e2 naming both devices, and its version won the fold: e2's `removed` names both.
    const state = config(), tiers = { ...(state.fields['tiers'] as Record<string, Record<string, unknown>>) };
    tiers[ownTier] = { ...tiers[ownTier], epochs: ownEpochs().map((e) => e.id === `e2-${fp8}` ? { ...e, removed: [gone.target.pubkey, late.target.pubkey].sort() } : e) };
    const won = await f.saveMany([{ vaultOwner: child, tierName: 'keepers', content: { type: 'vault.config', item: sam.vaultId, op: 'edit', set: { tiers } } }],
      { expectedItems: [{ vaultOwner: child, item: sam.vaultId, type: 'vault.config', factIds: state.factIds }] });
    expect(won.ok).toBe(true);
    // The second device's removal is then seen. Without this device's own evidence nothing would be owed for Sam's `own` tier (e2 already names it), yet the
    // device holds e2's key, which is the same key whichever version names it: the tier moves on to e3, naming it.
    expect((await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: late.target.pubkey }, signal))).status).not.toBe('refused');
    expect(ownEpochs().at(-1)).toEqual({ id: `e3-${fp8}`, root_fp: sam.rootFp, removed: [late.target.pubkey] });
    expect(pendingRotations(f.snapshot(), row.person, () => true)).toEqual([]);
    // Settled: e3 never went to that device, so nothing more is owed.
    const { rotateForRemovals } = await import('./tier-rotation');
    expect(await rotateForRemovals(f)).toBe(0);
    await s.close();
  });

  it('reads the delivery evidence by its own proofs: thousands of received wraps do not stop it, and more than 8192 proofs fail it', async () => {
    const { w, s, child } = await guardianWithChild();
    const gone = await bind(s, w, child), late = await bind(s, w, child);
    const f = s.fathom(), head = () => f.snapshot()!.ledger.record.eventId, signal = new AbortController().signal;
    const sam = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === child)!, ownTier = sam.tiers['own']!, fp8 = sam.rootFp.slice(0, 8);
    expect((await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: gone.target.pubkey }, signal))).status).not.toBe('refused');
    await f.ensureChildEpochFanout({ expectedRecord: head() });
    // More than 8192 wraps this device only received (never pruned): the evidence is still read.
    await s.withHost(async (host) => {
      const rows = Array.from({ length: 8200 }, (_, i) => ({ id: i.toString(16).padStart(64, 'e'), wire: '{}', kind: 1059, author: 'ab'.repeat(32), v: null, c: null, authored: false, storedAt: 1 }));
      await host.store.commit({ events: { put: rows } });
    });
    expect((await f.deliveredEpochs())?.get(ownTier)?.get(late.target.pubkey)?.has(`e2-${fp8}`)).toBe(true);
    // More than 8192 proofs: unreadable. A newly removed device is rotated all the same (the re-rotation from evidence waits for a run that can read it).
    await s.withHost(async (host) => {
      const meta: Record<string, string> = {};
      for (let i = 0; i < 8200; i++) meta[`epoch-fanout:p1:${i.toString(16).padStart(64, '0')}`] = 'x';
      await host.store.commit({ meta });
    });
    expect(await f.deliveredEpochs()).toBeNull();
    expect((await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: late.target.pubkey }, signal))).status).not.toBe('refused');
    const state = f.snapshot()!.model.items.get(itemKey(child, sam.vaultId, 'vault.config'))!.result.state!;
    const epochs = (state.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>)[ownTier]!.epochs;
    expect(epochs.at(-1)).toMatchObject({ id: `e3-${fp8}`, removed: [late.target.pubkey] });
    await s.close();
  });

  it('a newly removed device is rotated although the delivery evidence cannot be read (04 §6)', async () => {
    const { w, s, child } = await guardianWithChild();
    const gone = await bind(s, w, child), late = await bind(s, w, child);
    const f = s.fathom(), signal = new AbortController().signal;
    const sam = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === child)!, ownTier = sam.tiers['own']!, fp8 = sam.rootFp.slice(0, 8);
    const ownEpochs = () => (f.snapshot()!.model.items.get(itemKey(child, sam.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>)[ownTier]!.epochs;
    expect((await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: gone.target.pubkey }, signal))).status).not.toBe('refused');
    expect(ownEpochs().at(-1)).toMatchObject({ id: `e2-${fp8}`, removed: [gone.target.pubkey] });
    // A removal has been answered, so every run asks for the evidence; it cannot be read, and the second removal is rotated all the same.
    const read = vi.spyOn(f, 'deliveredEpochs').mockResolvedValue(null);
    expect((await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: late.target.pubkey }, signal))).status).not.toBe('refused');
    expect(read).toHaveBeenCalled();
    expect(ownEpochs().at(-1)).toMatchObject({ id: `e3-${fp8}`, removed: [late.target.pubkey] });
    await s.close();
  });
});
