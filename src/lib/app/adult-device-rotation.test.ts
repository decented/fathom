import { afterEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { fromHex, utf8 } from '../core/bytes';
import type { VerifiedEvent } from '../core/events/event';
import { type DeviceKey, newDeviceKey, readFactTags } from '../core/events/fact-event';
import { wireJson } from '../core/events/wire';
import { epochIndexName, epochKeyName, rootKeyName } from '../core/keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../core/keys/vault';
import { itemKey } from '../core/model/context';
import { OpeningScope } from '../core/opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom, type Fathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, type EventRow, type Store } from '../core/store/store';
import { openDeviceEpochEnvelope } from '../core/sync/device-epoch-envelope';
import { pendingRotations, rotateForRemovals } from './tier-rotation';

// Two adults (04 §5–6, M4 task 11c): Mum removes her laptop; Dad's device, which reads Mum's `family` tier (her device facts and batches), rotates his own
// `family` tier naming the laptop, and his fan-out delivers the new epoch to every remaining device of the family, never to the laptop. Opened as Dad's phone
// over the spec 16 §1 fixture family (mode 2), with Dad's root and his children's roots, and Mum's `family` epoch delivered to him.

const NOW = 1_800_000_000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

async function dadsPhone(remove: 'batched' | 'pending' | 'void') {
  const laptop = newDeviceKey(insecureSeededRng('two-adult-mum-laptop'));
  const s = scenario({ laptop: { key: laptop, owner: 'mum' } }); s.standardFamily();
  s.bindChild('mumPhone', laptop); s.batch('mumPhone');
  if (remove === 'void') { s.removeByDevice('mumPhone', 'mumPhone', '0'); s.batch('mumPhone'); }
  else { s.removeByDevice('mumPhone', laptop, '0'); if (remove === 'batched') s.batch('mumPhone'); }
  const keys = memoryKeyStore(), store = memoryStore(); stores.push(store);
  for (const name of ['dad', 'sam', 'ada'] as const) { const v = s.fx.vaults[name]; await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); }
  const mum = s.fx.vaults.mum, mumEpoch = epochId(1, mum.root), key = tierKey(mum.root, mumEpoch, mum.tiers.family!);
  try { await keys.put(epochKeyName(mum.tiers.family!, mumEpoch), key); } finally { key.fill(0); }
  await keys.put(epochIndexName(mum.tiers.family!), utf8(JSON.stringify([mumEpoch])));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey,
    [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore: keys, locks: inProcessLocks(), device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null,
    rng: insecureSeededRng('two-adult-dad-phone'), clock: fixedClock(NOW), outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 });
  cores.push(f);
  return { s, f, store, laptop };
}

/** The epochs of Dad's `family` tier in every staged epoch delivery addressed to `device`. */
async function delivered(store: Store, device: DeviceKey, tier: string): Promise<string[]> {
  const out: string[] = [];
  for (const event of (await store.events()).filter((value) => value.kind === 1059)) {
    const scope = new OpeningScope();
    try { const opened = openDeviceEpochEnvelope(event.wire, device, scope); if (opened.tierId === tier) out.push(...opened.keys.keys()); } catch { /* not an epoch delivery to it */ } finally { scope.cancel(); }
  }
  return [...new Set(out)].sort();
}

describe('another adult\'s device removed: this adult rotates its own tiers (M4 task 11c)', () => {
  it('Dad\'s device rotates his family tier naming Mum\'s laptop; the new epoch reaches Mum\'s phone and the children\'s devices, never the laptop', async () => {
    const { s, f, store, laptop } = await dadsPhone('batched'), dad = s.fx.vaults.dad, fp = rootFingerprint(dad.root), fp8 = fp.slice(0, 8);
    const tier = dad.tiers.family!;
    expect(f.snapshot()!.ledger.devices.get(laptop.pubkey)!.cut).not.toBeNull();
    expect(pendingRotations(f.snapshot(), s.fx.people.dad.pubkey, () => true).map((step) => step.removed)).toEqual([[laptop.pubkey]]);

    expect(await rotateForRemovals(f)).toBe(1);
    const config = f.snapshot()!.model.items.get(itemKey(dad.owner, dad.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: unknown[] }>;
    expect(config[tier]!.epochs.at(-1)).toEqual({ id: `e2-${fp8}`, root_fp: fp, removed: [laptop.pubkey] });
    expect(f.canReadEpoch(tier, `e2-${fp8}`)).toBe(true);
    // Nothing more is owed, and a second run saves nothing.
    expect(pendingRotations(f.snapshot(), s.fx.people.dad.pubkey, () => true)).toEqual([]);
    expect(await rotateForRemovals(f)).toBe(0);

    const staged = await f.ensureFamilyEpochFanout({ expectedRecord: f.snapshot()!.ledger.record.eventId });
    expect(staged.kind).toBe('committed');
    expect(await delivered(store, laptop, tier)).toEqual([]);
    for (const device of [s.fx.devices.mumPhone, s.fx.devices.samPhone, s.fx.devices.tabletSam, s.fx.devices.tabletAda]) {
      expect(await delivered(store, device, tier)).toContain(`e2-${fp8}`);
    }
    // Only Dad's own vault changed: no other vault's config was written.
    for (const name of ['mum', 'sam', 'ada'] as const) {
      const v = s.fx.vaults[name];
      expect(f.snapshot()!.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))).toBeUndefined();
    }
  });

  it('a pending removal withholds deliveries to the laptop but rotates nothing; a void removal rotates nothing', async () => {
    const pending = await dadsPhone('pending');
    expect(pending.f.snapshot()!.ledger.devices.get(pending.laptop.pubkey)!.cut).toBeNull();
    expect(await rotateForRemovals(pending.f)).toBe(0);
    await pending.f.ensureFamilyEpochFanout({ expectedRecord: pending.f.snapshot()!.ledger.record.eventId });
    expect(await delivered(pending.store, pending.laptop, pending.s.fx.vaults.dad.tiers.family!)).toEqual([]);

    const voided = await dadsPhone('void');
    expect(voided.f.snapshot()!.ledger.devices.get(voided.s.fx.devices.mumPhone.pubkey)!.cut).toBeNull();
    expect(await rotateForRemovals(voided.f)).toBe(0);
    // The void removal named Mum's phone; it withholds nothing, so her phone gets Dad's family epoch.
    await voided.f.ensureFamilyEpochFanout({ expectedRecord: voided.f.snapshot()!.ledger.record.eventId });
    expect(await delivered(voided.store, voided.s.fx.devices.mumPhone, voided.s.fx.vaults.dad.tiers.family!)).toEqual([epochId(1, voided.s.fx.vaults.dad.root)]);
  });
});
