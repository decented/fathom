import { describe, expect, it } from 'vitest';
import { addChild, ADA, familyWorld, SAM } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { newDeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { removalNamedDevices } from '../core/bindings/signer-only';
import { deviceItemId } from '../core/facts/fields';
import { epochIndexName, epochKeyName, type Fathom } from '../core';
import { itemKey } from '../core/model/context';
import { toHex } from '../core/bytes';
import { beginCalendarAudience, runCalendarAudience } from './calendar-audience';
import { beginChildProfile, refreshLocalChildAudienceKeys, runChildProfile } from './child-profile';
import { removeChildDevice } from './child-devices';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import type { ProfileSession } from './runtime';
import { beginStorageMode, runStorageMode } from './storage-mode';
import { rotationConfig } from './tier-rotation';

// Ruling F8 (f8-ruling.md section 6, read27-f8-ruling.md changes 1, 2 and 8): a guardian's device P never gives an epoch to a hosted child profile whose
// device D a pending or in-effect removal names (G1), and never gives D any epoch of a tier whose accepted config lists D in `removed` on any epoch (G1b).
// The world is the one of `hosted-child-removed-keys.test.ts`: Mum's phone P in mode 2 with Sam's child profile (device key D) hosted on it. As there, the
// other device T is stood in for by P's own guardian session writing what `removeChildDevice` writes. Every test goes through entry points that exist on the
// source before the change (the child pass by Try again, `runCalendarAudience`, `runChildProfile`, `refreshLocalChildAudienceKeys`), and records are found
// under their literal namespace. Test PINs are 123456 (the world's default lock).

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
const HANDOVER = 'epoch-handover:p1:';
const signal = () => new AbortController().signal;
type Epochs = { id: string; root_fp: string; removed?: string[] }[];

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
  const ownTier = samVault.tiers['own']!, familyTier = mine.tiers['family']!;
  const e = (n: number) => ({ own: `e${n}-${samVault.rootFp.slice(0, 8)}`, family: `e${n}-${mine.rootFp.slice(0, 8)}` });
  const held = async (n: number) => ({
    own: (await w.innerOf(sam.id).get(epochKeyName(ownTier, e(n).own))) !== null,
    family: (await w.innerOf(sam.id).get(epochKeyName(familyTier, e(n).family))) !== null,
  });
  const tiersOf = (owner: string, vaultId: string, tierId: string): Epochs =>
    (f.snapshot()!.model.items.get(itemKey(owner, vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[tierId]!.epochs;
  const ownEpochs = () => tiersOf(sam.person, samVault.vaultId, ownTier);
  const childPass = async () => { s.retry(); await s.settled(); };
  const delivered = async (tierId: string, device = sam.device) => [...((await f.deliveredEpochs())?.get(tierId)?.get(device) ?? [])].sort();
  const handoverNames = async () => (await w.stores.get(row.device)!.metaNames(HANDOVER, 8192)).names;
  return { w, s, row, sam, f, ownTier, familyTier, samVault, mine, e, held, ownEpochs, childPass, delivered, handoverNames };
}

/** Writes what `removeChildDevice` writes for `device`, as another device would, pending (no batch) or in effect (batched, then the rotation). */
async function removeHosted(s: ProfileSession, child: string, device: string, batch: boolean, rotate = true) {
  await s.withHost(async (host) => {
    const f = host.fathom(), snap = f.snapshot()!;
    const chain = snap.ledger.chainFor(device, child);
    const cut = chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
    const saved = await f.saveMany([{ vaultOwner: child, tierName: 'own', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { cut, by: 'device' } } } }]);
    if (!saved.ok) throw new Error('removal refused: ' + saved.reason);
    if (!batch) return;
    expect((await f.requestBatch())?.state).toBe('signed');
    if (rotate) {
      const { rotateForRemovals } = await import('./tier-rotation');
      await rotateForRemovals(f);
    }
  });
}

/** A second, remote device of Sam's, bound through the guardian's set-up ceremony (as hosted-child-removed-keys.test.ts). */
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

/** Saves `tiers` as the next version of a vault's config, against the config it read. */
async function saveConfig(f: Fathom, owner: string, vaultId: string, tierName: 'keepers' | 'private', edit: (tiers: Record<string, unknown>) => void) {
  const state = f.snapshot()!.model.items.get(itemKey(owner, vaultId, 'vault.config'))!.result.state!;
  const tiers = structuredClone(state.fields['tiers'] as Record<string, unknown>);
  edit(tiers);
  const r = await f.saveMany([{ vaultOwner: owner, tierName, content: { type: 'vault.config', item: vaultId, op: 'edit', set: { tiers } } }],
    { expectedItems: [{ vaultOwner: owner, item: vaultId, type: 'vault.config', factIds: state.factIds }] });
  if (!r.ok) throw new Error('config refused: ' + r.reason + ('detail' in r ? ` ${String(r.detail)}` : ''));
}

/** A new audience tier of Mum's whose config members include Sam (as hosted-child-removed-keys.test.ts, the pending arm). */
async function audienceWithSam(h: Awaited<ReturnType<typeof hostWithSam>>) {
  const { w, s, row, sam, mine } = h;
  const tier = toHex(w.rng.bytes(16)), epoch = `e1-${mine.rootFp.slice(0, 8)}`;
  await s.withHost(async (host) => {
    const snap = host.fathom().snapshot()!;
    const vaults = snap.ledger.record.vaults.map((v) => v.pubkey === row.person ? { ...v, tiers: { ...v.tiers, [`a:${tier}`]: tier } } : v);
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(snap), { vaults }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('record refused: ' + saved.reason);
    await saveConfig(host.fathom(), row.person, mine.vaultId, 'private', (tiers) => {
      tiers[tier] = { name: `a:${tier}`, members: [row.person, sam.person], epochs: [{ id: epoch, root_fp: mine.rootFp }] };
    });
  });
  return { tier, epoch };
}

describe('a hosted child profile whose device a removal names is given no epoch (ruling F8, G1 and G1b)', () => {
  it('2: calendar audience: with D named by a removal, an owner audience grant that includes Sam finishes, D is reported withheld and gains no epoch of the new tier', async () => {
    const h = await hostWithSam(), { w, s, sam, mine } = h;
    await removeHosted(s, sam.person, sam.device, false);
    expect(removalNamedDevices(h.f.snapshot()!.ledger).has(sam.device)).toBe(true);
    let tierId = '';
    const outcome = await s.withHost(async (host) => {
      const begun = await beginCalendarAudience(host, w.familyPorts, { children: [sam.person] });
      if (!begun.ok) throw new Error('not begun: ' + begun.reason);
      tierId = begun.tierId;
      return runCalendarAudience(host, w.familyPorts, signal());
    });
    await s.settled();
    // The run delivers nothing since 25 November 2026 (the calendar save stall): the child pass is the delivery, so F8 is checked on it.
    await h.childPass();
    const epoch = `e1-${mine.rootFp.slice(0, 8)}`;
    expect(await w.innerOf(sam.id).get(epochKeyName(tierId, epoch)), 'hosted profile D holds the audience epoch while its removal is pending').toBeNull();
    expect(outcome, 'the audience grant finishes').toEqual({ status: 'done' });
    const again = await s.withHost((host) => refreshLocalChildAudienceKeys(host, w.familyPorts, signal()));
    expect(again).toMatchObject({ updated: [], unavailable: [], withheld: [sam.id] });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('2a: creation: a child profile flow resumed at `rowed` after its device D is named gives D nothing, does not throw and does not wait for ever', async () => {
    const h = await hostWithSam(), { w, s } = h;
    await addChild(w, s, 'ada', { ...ADA, profile: undefined });
    const ada = s.fathom().snapshot()!.records.at(-1)!.children.find((c) => c.name === 'Ada')!.pubkey;
    const begun = await s.withHost((host) => beginChildProfile(host, w.familyPorts, { child: ada, label: 'Ada on the family tablet', platform: 'web' }));
    if (!begun.ok) throw new Error('not begun: ' + begun.reason);
    // At `rowed` the device D is listed and its device fact saved: another device's removal of D lands here, before the give (as the re-key resume can find it).
    let named = false;
    w.control.checkpoint = async (point) => {
      if (point !== 'after-persist:child-profile:rowed' || named) return;
      named = true;
      const row = (await w.db.profile(begun.profileId))!;
      await removeHosted(s, ada, row.device, false);
    };
    const outcome = await s.withHost((host) => runChildProfile(host, w.familyPorts, begun.profileId, signal()));
    w.control.checkpoint = null;
    await s.settled();
    expect(named).toBe(true);
    const row = (await w.db.profile(begun.profileId))!;
    const snap = s.fathom().snapshot()!, rec = snap.records.at(-1)!;
    expect(removalNamedDevices(snap.ledger).has(row.device)).toBe(true);
    const adaVault = rec.vaults.find((v) => v.pubkey === ada)!, mine = rec.vaults.find((v) => v.pubkey === h.row.person)!;
    const inner = w.innerOf(row.id);
    expect({
      own: await inner.get(epochIndexName(adaVault.tiers['own']!)), family: await inner.get(epochIndexName(mine.tiers['family']!)),
      ownKey: await inner.get(epochKeyName(adaVault.tiers['own']!, `e1-${adaVault.rootFp.slice(0, 8)}`)), familyKey: await inner.get(epochKeyName(mine.tiers['family']!, `e1-${mine.rootFp.slice(0, 8)}`)),
    }, 'the new profile of a named device holds no epoch').toEqual({ own: null, family: null, ownKey: null, familyKey: null });
    expect(outcome.status, 'the flow ends (not waiting for ever)').not.toBe('waiting');
    expect(outcome).toEqual({ status: 'done' });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('3: refreshLocalChildAudienceKeys with D named by a removal gives D nothing and reports it withheld', async () => {
    const h = await hostWithSam(), { w, s, sam } = h;
    await removeHosted(s, sam.person, sam.device, false);
    const { tier, epoch } = await audienceWithSam(h);
    const result = await s.withHost((host) => refreshLocalChildAudienceKeys(host, w.familyPorts, signal()));
    expect(await w.innerOf(sam.id).get(epochKeyName(tier, epoch)), 'hosted profile D holds the audience epoch').toBeNull();
    expect(result).toEqual({ updated: [], unavailable: [], withheld: [sam.id] });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('1b: a config whose `removed` lists D, saved before any removal fact names D: no epoch of that tier is given to D', async () => {
    const h = await hostWithSam(), { w, s, sam, f, samVault, e, held, ownEpochs, childPass } = h;
    expect(await held(1)).toEqual({ own: true, family: true });
    // The config arrives first (it is a `vault.config` edit in Sam's vault; the removal is a `device` edit in Sam's `own` tier, and relays do not order them).
    await s.withHost(async (host) => {
      const change = rotationConfig(host.fathom().snapshot()!, samVault, ['own'], [sam.device])!;
      const state = host.fathom().snapshot()!.model.items.get(itemKey(sam.person, samVault.vaultId, 'vault.config'))?.result.state ?? null;
      const r = await host.fathom().saveMany([change.req], { expectedItems: [{ vaultOwner: sam.person, item: samVault.vaultId, type: 'vault.config', factIds: state?.factIds ?? null }] });
      if (!r.ok) throw new Error('config refused: ' + r.reason);
    });
    expect(ownEpochs().at(-1)).toMatchObject({ id: e(2).own, removed: [sam.device] });
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device), 'no removal fact names D yet').toBe(false);
    await childPass();
    expect(w.errors).toEqual([]);
    expect((await held(2)).own, 'hosted profile D holds the epoch of a config that lists D').toBe(false);
    await s.close();
  });

  it('4b: a G1b-withheld tier (an epoch of an earlier root lists D) is neither given nor recorded as about to be written; a tier that does not list D is', async () => {
    const h = await hostWithSam(), { w, s, sam, row, f, samVault, ownTier, familyTier, e, held, ownEpochs, childPass, delivered } = h;
    const remote = await bindRemote(s, w, sam.person);
    expect(await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: remote.pubkey }, signal()))).not.toMatchObject({ status: 'refused' });
    await s.settled();
    expect(ownEpochs().at(-1)).toMatchObject({ id: e(2).own, removed: [remote.pubkey] });
    // Sam's own tier also lists an epoch of an earlier root (a re-root restarts `n`, so it sorts after e2 by number) whose `removed` names D.
    const oldFp = 'ab'.repeat(32);
    await s.withHost((host) => saveConfig(host.fathom(), sam.person, samVault.vaultId, 'keepers', (tiers) => {
      const t = tiers[ownTier] as { epochs: Epochs };
      t.epochs = [...t.epochs, { id: `e3-${oldFp.slice(0, 8)}`, root_fp: oldFp, removed: [sam.device] }];
    }));
    expect(ownEpochs().some((x) => x.removed?.includes(sam.device))).toBe(true);
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(false);
    expect(await held(2)).toEqual({ own: false, family: false });
    await childPass();
    expect(w.errors).toEqual([]);
    expect(await held(2), 'D is given family e2 but not own e2').toEqual({ own: false, family: true });
    expect(await delivered(ownTier), 'own: only what D held is recorded').not.toContain(e(2).own);
    expect(await delivered(familyTier), 'family: the given epoch is recorded').toContain(e(2).family);
    expect(row.person).not.toBe(sam.person);
    await s.close();
  });
});
