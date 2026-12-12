import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { newDeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { removalNamedDevices } from '../core/bindings/signer-only';
import { deviceItemId } from '../core/facts/fields';
import { epochKeyName } from '../core';
import { itemKey } from '../core/model/context';
import { toHex } from '../core/bytes';
import { removeChildDevice } from './child-devices';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import type { ProfileSession } from './runtime';
import { beginStorageMode, runStorageMode } from './storage-mode';
import { pendingRotations, rotateForRemovals } from './tier-rotation';

// A child profile hosted on a guardian's device P has its own device key D (15 §3; child-profile.ts `prepareChildKeys`). When another of the guardian's
// devices removes D, the rotation names D (04 §6). Spec 04 §6: "No device delivers a root or an epoch to a device that a pending or in-effect removal names."
// These tests ask whether P's child pass (runtime.ts `childSession` -> `giveEpochKeys`) still installs into D's key store the epoch that names D.
//
// Stand-in for the other device: `removeChildDevice` on P refuses D (D is a profile on P, so it is in `keep`), so P's guardian session writes what that
// flow writes (the `device` edit with `removal: { cut, by: 'device' }`), asks for its batch and runs `rotateForRemovals`, as another device would.
// P's snapshot then holds the same removal and rotation it would hold after receiving them. Test PINs are 123456 (the world's default lock).

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
const signal = () => new AbortController().signal;

/** Mum's phone P in mode 2, with Sam's child profile hosted on it. */
async function hostWithSam() {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
  const row = await w.setUpGuardian();
  const s = await w.open(w.main.runtime, row);
  await addChild(w, s, 'sam', SAM);
  await s.withHost(async (host) => {
    expect(await beginStorageMode(host, { mode: 2, relays: RELAYS, media: [] }, browserEndpointCodec)).toMatchObject({ ok: true });
    expect(await runStorageMode(host, w.familyPorts, signal())).toEqual({ status: 'done' });
  });
  await s.settled();
  const sam = (await w.db.profiles()).find((p) => p.role === 'child')!;
  const f = s.fathom(), record = () => f.snapshot()!.ledger.record;
  const samVault = record().vaults.find((v) => v.pubkey === sam.person)!, mine = record().vaults.find((v) => v.pubkey === row.person)!;
  expect(record().storage.mode).toBe(2);
  expect(f.snapshot()!.ledger.devices.get(sam.device)?.person).toBe(sam.person);
  const ownTier = samVault.tiers['own']!, familyTier = mine.tiers['family']!;
  const e = (n: number) => ({ own: `e${n}-${samVault.rootFp.slice(0, 8)}`, family: `e${n}-${mine.rootFp.slice(0, 8)}` });
  const held = async (n: number) => ({
    own: (await w.innerOf(sam.id).get(epochKeyName(ownTier, e(n).own))) !== null,
    family: (await w.innerOf(sam.id).get(epochKeyName(familyTier, e(n).family))) !== null,
  });
  const ownEpochs = () => (f.snapshot()!.model.items.get(itemKey(sam.person, samVault.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>)[ownTier]!.epochs;
  /** P's next child pass, as the person's Try again starts it (manual trigger: the pass looks at every child profile). */
  const childPass = async () => { s.retry(); await s.settled(); };
  return { w, s, row, sam, f, ownTier, familyTier, samVault, mine, e, held, ownEpochs, childPass };
}

/** A second, remote device of Sam's, bound through the guardian's set-up ceremony (as child-device-removal.test.ts). */
async function bindRemote(s: ProfileSession, w: ReturnType<typeof familyWorld>, child: string) {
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
  return target;
}

/** Writes what `removeChildDevice` writes for D, as the other device would, and makes it take effect (batched) or leaves it pending. */
async function removeHosted(s: ProfileSession, child: string, device: string, batch: boolean) {
  await s.withHost(async (host) => {
    const f = host.fathom(), snap = f.snapshot()!;
    const chain = snap.ledger.chainFor(device, child);
    const cut = chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
    const saved = await f.saveMany([{ vaultOwner: child, tierName: 'own', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { cut, by: 'device' } } } }]);
    if (!saved.ok) throw new Error('removal refused: ' + saved.reason);
    if (!batch) return;
    expect((await f.requestBatch())?.state).toBe('signed');
    await rotateForRemovals(f);
  });
}

describe('a guardian device that hosts a child profile and the removal of that profile\'s device (04 §6)', () => {
  it('control: after a rotation that names another device of Sam\'s, the child pass gives the hosted profile the new epoch', async () => {
    const { w, s, row, sam, f, e, held, ownEpochs, childPass } = await hostWithSam();
    const remote = await bindRemote(s, w, sam.person);
    expect(await held(1)).toEqual({ own: true, family: true });
    const outcome = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: remote.pubkey }, signal()));
    expect(outcome.status).not.toBe('refused');
    expect(ownEpochs().at(-1)).toMatchObject({ id: e(2).own, removed: [remote.pubkey] });
    expect(pendingRotations(f.snapshot(), row.person, () => true)).toEqual([]);
    await childPass();
    expect(await held(2)).toEqual({ own: true, family: true });
    await s.close();
  });

  it('red if the gap is real: once the hosted profile\'s device is removed, the child pass does not give it the epoch that names it', async () => {
    const { w, s, row, sam, f, ownTier, familyTier, e, held, ownEpochs, childPass } = await hostWithSam();
    expect(await held(1)).toEqual({ own: true, family: true });
    await removeHosted(s, sam.person, sam.device, true);
    // Preconditions: the removal is in effect on P (D has cuts), both tiers moved to e2 naming D, nothing more is owed, and P's fan-out staged nothing to D.
    const b = f.snapshot()!.ledger.devices.get(sam.device)!;
    expect(b.cuts.length + (b.cut === null ? 0 : 1)).toBeGreaterThan(0);
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(true);
    expect(ownEpochs().at(-1)).toMatchObject({ id: e(2).own, removed: [sam.device] });
    expect(pendingRotations(f.snapshot(), row.person, () => true)).toEqual([]);
    await f.ensureFamilyEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId });
    await f.ensureChildEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId });
    const delivered = await f.deliveredEpochs();
    expect(delivered?.get(ownTier)?.get(sam.device)?.has(e(2).own) ?? false).toBe(false);
    expect(delivered?.get(familyTier)?.get(sam.device)?.has(e(2).family) ?? false).toBe(false);
    await childPass();
    expect(w.errors).toEqual([]);
    // The safe outcome: D's key store does not hold e2 of either tier.
    expect(await held(2), 'hosted profile D holds the epoch that names D as removed').toEqual({ own: false, family: false });
    await s.close();
  });

  it('red if the gap is real: while D\'s removal is pending (no batch yet), a new audience epoch that includes Sam is not given to D', async () => {
    const { w, s, row, sam, f, mine, childPass } = await hostWithSam();
    await removeHosted(s, sam.person, sam.device, false);
    // A new audience tier of Mum's whose config members include Sam (as child-device-removal.test.ts `audiences`), saved while D's removal is pending.
    const tier = toHex(w.rng.bytes(16)), epoch = `e1-${mine.rootFp.slice(0, 8)}`;
    await s.withHost(async (host) => {
      const snap = host.fathom().snapshot()!;
      const vaults = snap.ledger.record.vaults.map((v) => v.pubkey === row.person ? { ...v, tiers: { ...v.tiers, [`a:${tier}`]: tier } } : v);
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(snap), { vaults }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('record refused: ' + saved.reason);
      const after = host.fathom().snapshot()!, state = after.model.items.get(itemKey(row.person, mine.vaultId, 'vault.config'))?.result.state ?? null;
      const tiers = { ...((state?.fields['tiers'] as Record<string, unknown> | undefined) ?? {}) };
      tiers[tier] = { name: `a:${tier}`, members: [row.person, sam.person], epochs: [{ id: epoch, root_fp: mine.rootFp }] };
      const content = state ? { type: 'vault.config' as const, item: mine.vaultId, op: 'edit' as const, set: { tiers } }
        : { type: 'vault.config' as const, item: mine.vaultId, op: 'create' as const, set: { vault: mine.vaultId, roots: {}, tiers } };
      const config = await host.fathom().saveMany([{ vaultOwner: row.person, tierName: 'private', content }], { expectedItems: [{ vaultOwner: row.person, item: mine.vaultId, type: 'vault.config', factIds: state?.factIds ?? null }] });
      if (!config.ok) throw new Error('config refused: ' + config.reason);
    });
    await childPass();
    expect(w.errors).toEqual([]);
    // Still pending at the time of the check: named by the removal, no cut yet.
    const b = f.snapshot()!.ledger.devices.get(sam.device)!;
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(true);
    expect({ cuts: b.cuts.length, cut: b.cut }).toEqual({ cuts: 0, cut: null });
    expect(await w.innerOf(sam.id).get(epochKeyName(tier, epoch)), 'hosted profile D holds an audience epoch delivered while its removal is pending').toBeNull();
    await s.close();
  });
});
