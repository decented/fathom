import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { getPublicKey } from 'nostr-tools/pure';
import { addChild, familyWorld, GUARDIAN_ANSWERS, SAM } from '../../fakes/family-world';
import { makeExport } from '../../../src/lib/app/backup';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../../src/lib/app/records';
import { type DeviceKey, deviceItemId, rootKeyName, toHex } from '../../../src/lib/core';

// The one person the browser build's fake My Signet signs in as (see fixtures/exports.ts).
const secretKey = sha256(new TextEncoder().encode('fathom test signer: the one person'));
export const PERSON: DeviceKey = { secretKey, pubkey: getPublicKey(secretKey) };

export interface SyncFamilySpec {
  /** The fixture relays' endpoints: the family's mode-2 servers. */
  relays: string[];
  /** The device key of the browser that will restore this file second. It is bound to the person here (a `device` fact by the exporting device, batched), so that browser's restore
   * finds itself already bound and leaves the replaced key's device alone (spec 02 §2 "listed or not"). Spec 02 allows no restore while a third live device is listed in the record. */
  otherDevice?: string;
  /** Devices of the person bound here by the exporting device AND listed in the record. A browser whose key is given restores this file, or an export made after it, already bound and listed:
   * no recovery runs there, so nothing is asked about any device and the exporting device stays live (spec 02 §2). */
  listed?: { device: string; label: string }[];
  /** Entries the exporting profile holds. */
  facts: number;
  /** The family's media servers (bare https origins). Default none. */
  media?: string[];
}

/** A solo adult's mode-2 profile (the fake person, `relays` as the family's relays) with `facts` entries and, when `otherDevice` is given, a bound but unlisted second device (the `listed` ones bound and listed), exported to `dir/name`.
 * `configTier` is the tier id the person's `vault.config` is saved under (spec 04 §6: `keepers` when the vault has one, else `private`), the `v` tag of a re-root's successor note. */
export async function makeSyncFamilyFixture(dir: string, name: string, spec: SyncFamilySpec): Promise<{ path: string; configTier: string; privateTier: string; familyRoot: string; factIds: string[]; familyId: string; recordVersion: number; exportingDevice: string }> {
  mkdirSync(dir, { recursive: true });
  const world = familyWorld({ identity: PERSON, startMs: Date.now() - 30 * 24 * 3600 * 1000 });
  const profile = await world.setUpGuardian({ ...GUARDIAN_ANSWERS, kind: 'solo', name: 'Sync Mum' }, { lock: false });
  const session = await world.open(world.main.runtime, profile);
  try {
    await session.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!);
      if (!previous) throw new Error('fixture: no accepted record');
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: spec.relays, media: spec.media ?? [] } }), world.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok || host.fathom().snapshot()?.ledger.record.eventId !== record.id) throw new Error('fixture: the mode-2 record was not accepted');
    });
    const f = session.fathom();
    const entries = Array.from({ length: spec.facts }, (_, n) => ({
      vaultOwner: profile.person, tierName: 'private' as const,
      content: { type: 'entry' as const, item: (n + 1).toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-09-15', mode: 'write', title: `Seed entry ${n + 1}`, text: `Text of seed entry ${n + 1}.` } },
    }));
    const other = spec.otherDevice;
    const listed = spec.listed ?? [];
    const bound = [...(other === undefined ? [] : [{ device: other, label: 'Second browser' }]), ...listed];
    const saved = await f.saveMany([...entries, ...bound.map(({ device, label }) => ({ vaultOwner: profile.person, tierName: 'family' as const,
      content: { type: 'device' as const, item: deviceItemId(device), op: 'create' as const, set: { device, label, platform: 'web' } } }))]);
    if (!saved.ok) throw new Error(`fixture: save refused: ${saved.reason}`);
    if (listed.length > 0) await session.withHost(async (host) => {
      const snap = host.fathom().snapshot()!, had = snap.records.at(-1)!.devices;
      const devices = { ...had, [profile.person]: [...(had[profile.person] ?? []), ...listed.map((d) => d.device)] };
      const record = await signRecord(host.signer, nextRecord(latestRecordEvent(snap)!, { devices }), world.clock.nowSeconds());
      const result = await host.fathom().save(familyFact(record));
      if (!result.ok || host.fathom().snapshot()?.ledger.record.eventId !== record.id) throw new Error('fixture: the record listing the devices was not accepted');
    });
    const batch = await f.requestBatch();
    if (batch === null || batch.state !== 'signed') throw new Error(`fixture: batch not signed (${batch?.state ?? 'none'})`);
    await session.settled();
    const exported = await session.withHost((host) => makeExport(host, { clock: world.clock, rng: world.rng, app: 'fathom sync fixture' }));
    if (!exported.ok) throw new Error('fixture: export failed: ' + exported.reason);
    const path = join(dir, name);
    writeFileSync(path, exported.bytes);
    const tiers = f.snapshot()!.ledger.record.vaults.find((vault) => vault.pubkey === profile.person)!.tiers;
    // Test-only inspection material, never written to the export or evidence. It lets a relay witness identify the actual record rather than count unrelated facts.
    const vault = f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === profile.person)!;
    const root = await session.withHost((host) => host.keyStore.get(rootKeyName(vault.vaultId, vault.rootFp)));
    if (!root) throw new Error('fixture: no family root');
    const familyRoot = toHex(root); root.fill(0);
    const exportingDevice = await session.withHost((host) => Promise.resolve(host.device.pubkey));
    return { path, exportingDevice, configTier: tiers['keepers'] ?? tiers['private']!, privateTier: tiers['private']!, familyRoot,
      factIds: [...f.snapshot()!.ledger.facts.keys()], familyId: f.snapshot()!.ledger.record.familyId, recordVersion: f.snapshot()!.ledger.record.version };
  } finally { await session.close(); }
}

/** A guardian's family in mode 2 (the fake person manages it, `relays` as the family's relays) with one child, Sam, linked to the guardian, and no device of
 * Sam's yet; the guardian holds an adult-only entry in their `private` tier. Exported to `dir/name` (M4 task 10). Returns the tier ids the e2e checks. */
export async function makeChildFamilyFixture(dir: string, name: string, spec: { relays: string[] }): Promise<{ path: string; child: string; privateTier: string; familyTier: string; ownTier: string }> {
  mkdirSync(dir, { recursive: true });
  const world = familyWorld({ identity: PERSON, startMs: Date.now() - 30 * 24 * 3600 * 1000 });
  const profile = await world.setUpGuardian({ ...GUARDIAN_ANSWERS, kind: 'family', name: 'Sync Mum' }, { lock: false });
  const session = await world.open(world.main.runtime, profile);
  try {
    await addChild(world, session, 'sam', { ...SAM, profile: undefined });
    await session.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!);
      if (!previous) throw new Error('fixture: no accepted record');
      const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: spec.relays, media: [] } }), world.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok || host.fathom().snapshot()?.ledger.record.eventId !== record.id) throw new Error('fixture: the mode-2 record was not accepted');
    });
    const f = session.fathom();
    const saved = await f.saveMany([{ vaultOwner: profile.person, tierName: 'private', content: { type: 'entry', item: '1'.padStart(32, '0'), op: 'create',
      set: { date: '2026-09-15', mode: 'write', title: 'Adult-only seed', text: 'Only the guardian reads this.' } } }]);
    if (!saved.ok) throw new Error(`fixture: save refused: ${saved.reason}`);
    const batch = await f.requestBatch();
    if (batch === null || batch.state !== 'signed') throw new Error(`fixture: batch not signed (${batch?.state ?? 'none'})`);
    await session.settled();
    const exported = await session.withHost((host) => makeExport(host, { clock: world.clock, rng: world.rng, app: 'fathom child fixture' }));
    if (!exported.ok) throw new Error('fixture: export failed: ' + exported.reason);
    const path = join(dir, name);
    writeFileSync(path, exported.bytes);
    const record = f.snapshot()!.ledger.record, child = record.children[0]!.pubkey;
    const mine = record.vaults.find((vault) => vault.pubkey === profile.person)!.tiers, theirs = record.vaults.find((vault) => vault.pubkey === child)!.tiers;
    return { path, child, privateTier: mine['private']!, familyTier: mine['family']!, ownTier: theirs['own']! };
  } finally { await session.close(); }
}
