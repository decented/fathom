import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { removalNamedDevices } from '../core/bindings/signer-only';
import { epochKeyName } from '../core';
import { itemKey } from '../core/model/context';
import { toHex } from '../core/bytes';
import { refreshLocalChildAudienceKeys } from './child-profile';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { beginStorageMode, runStorageMode } from './storage-mode';
import type { Fathom } from '../core';

// Review condition C2 (review26-f8.md): the readiness check of `refreshLocalChildAudienceKeys` (ruling F8, read27 change 1) skips only a tier withheld from
// the child (G1b: its accepted config lists the hosted device D in `removed`), or every tier when G1 withholds the whole give. Before a correction (build
// report, deviation 11) the check latched: once one withheld tier was met, every later audience tier that includes the child was skipped unchecked, so a
// profile could be reported `withheld` while a granted tier was unreadable. Two audience tiers of Mum's include Sam: the first withheld by G1b, the second
// not. The world is that of `hosted-child-withhold.test.ts` (Mum's phone P in mode 2 hosting Sam's profile, device key D). Test PINs are 123456.

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
const signal = () => new AbortController().signal;
type Epoch = { id: string; root_fp: string; removed?: string[] };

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
  const mine = s.fathom().snapshot()!.ledger.record.vaults.find((v) => v.pubkey === row.person)!;
  expect(s.fathom().snapshot()!.ledger.record.storage.mode).toBe(2);
  return { w, s, row, sam, mine };
}

/** Saves `tiers` as the next version of a vault's config, against the config it read. */
async function saveConfig(f: Fathom, owner: string, vaultId: string, edit: (tiers: Record<string, unknown>) => void) {
  const state = f.snapshot()!.model.items.get(itemKey(owner, vaultId, 'vault.config'))!.result.state!;
  const tiers = structuredClone(state.fields['tiers'] as Record<string, unknown>);
  edit(tiers);
  const r = await f.saveMany([{ vaultOwner: owner, tierName: 'private', content: { type: 'vault.config', item: vaultId, op: 'edit', set: { tiers } } }],
    { expectedItems: [{ vaultOwner: owner, item: vaultId, type: 'vault.config', factIds: state.factIds }] });
  if (!r.ok) throw new Error('config refused: ' + r.reason + ('detail' in r ? ` ${String(r.detail)}` : ''));
}

/** A new audience tier of Mum's whose config members include Sam, with the given epochs (default: the first, from the root P holds). Appended after any earlier one. */
async function audienceWithSam(h: Awaited<ReturnType<typeof hostWithSam>>, epochs: (first: Epoch) => Epoch[]) {
  const { w, s, row, sam, mine } = h;
  const tier = toHex(w.rng.bytes(16)), first = { id: `e1-${mine.rootFp.slice(0, 8)}`, root_fp: mine.rootFp };
  await s.withHost(async (host) => {
    const snap = host.fathom().snapshot()!;
    const vaults = snap.ledger.record.vaults.map((v) => v.pubkey === row.person ? { ...v, tiers: { ...v.tiers, [`a:${tier}`]: tier } } : v);
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(snap), { vaults }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('record refused: ' + saved.reason);
    await saveConfig(host.fathom(), row.person, mine.vaultId, (tiers) => {
      tiers[tier] = { name: `a:${tier}`, members: [row.person, sam.person], epochs: epochs(first) };
    });
  });
  return { tier, epoch: first.id };
}

describe('refreshLocalChildAudienceKeys with mixed audience tiers (ruling F8, G1b; review condition C2)', () => {
  it('a tier withheld by G1b does not stop the readiness check of a later tier: that tier, unreadable, makes the profile unavailable, not withheld', async () => {
    const h = await hostWithSam(), { w, s, sam } = h;
    const withheldTier = await audienceWithSam(h, (first) => [{ ...first, removed: [sam.device] }]);
    // A root P does not hold: the epoch is listed (the child must read it) but never given.
    const unheldFp = 'ab'.repeat(32);
    const unreadable = await audienceWithSam(h, (first) => [first, { id: `e2-${unheldFp.slice(0, 8)}`, root_fp: unheldFp }]);
    expect(removalNamedDevices(s.fathom().snapshot()!.ledger).has(sam.device), 'no removal names D: only G1b applies').toBe(false);
    const result = await s.withHost((host) => refreshLocalChildAudienceKeys(host, w.familyPorts, signal()));
    expect(result, 'the second tier was checked').toEqual({ updated: [], unavailable: [sam.id], withheld: [] });
    expect(await w.innerOf(sam.id).get(epochKeyName(withheldTier.tier, withheldTier.epoch)), 'D holds no epoch of the withheld tier').toBeNull();
    expect(await w.innerOf(sam.id).get(epochKeyName(unreadable.tier, unreadable.epoch)), 'D is given what P can give of the second tier').not.toBeNull();
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('with the second tier readable the profile is reported withheld (the first tier is still not waited for) and the second tier is given', async () => {
    const h = await hostWithSam(), { w, s, sam } = h;
    const withheldTier = await audienceWithSam(h, (first) => [{ ...first, removed: [sam.device] }]);
    const readable = await audienceWithSam(h, (first) => [first]);
    const result = await s.withHost((host) => refreshLocalChildAudienceKeys(host, w.familyPorts, signal()));
    expect(result).toEqual({ updated: [], unavailable: [], withheld: [sam.id] });
    expect(await w.innerOf(sam.id).get(epochKeyName(withheldTier.tier, withheldTier.epoch)), 'D holds no epoch of the withheld tier').toBeNull();
    expect(await w.innerOf(sam.id).get(epochKeyName(readable.tier, readable.epoch)), 'D holds the epoch of the readable tier').not.toBeNull();
    expect(w.errors).toEqual([]);
    await s.close();
  });
});
