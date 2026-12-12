import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { buildLedger, buildModel, epochId, epochKeyName, memoryKeyStore, rootFingerprint, rootKeyName, storeRoot, tierKey, type Snapshot } from '../core';
import { audiencePolicy, audienceSourceUnchanged, calendarAccess, canReadAudience } from './audience-access';
import { giveEpochKeys } from './child-profile';

const AUD = 'ac'.repeat(16);

function setup(members?: string[], epochs?: unknown[]) {
  const s = scenario(); s.standardFamily();
  const owner = s.fx.people.mum.pubkey;
  const sam = s.fx.people.sam.pubkey;
  const vault = s.fx.vaults.mum;
  const epoch = epochId(1, vault.root);
  const records = s.fx.records.map((r) => ({ ...r, vaults: r.vaults.map((v) => v.pubkey === owner ? { ...v, tiers: { ...v.tiers, audience: AUD } } : v) }));
  s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: vault.vaultId, op: 'create', set: {
    vault: vault.vaultId, roots: {}, tiers: { [AUD]: { members: members ?? [sam], epochs: epochs ?? [{ id: epoch, root_fp: rootFingerprint(vault.root) }] } },
  } });
  const snapshot = (): Snapshot => { const ledger = buildLedger({ ...s.input(), records }); return { records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater }; };
  const access = (person = sam, key = epoch) => ({ person, keyAccessRevision: '1', canReadEpoch: (tier: string, ep: string) => tier === AUD && ep === key });
  return { s, owner, sam, vault, epoch, records, snapshot, access };
}

describe('authenticated audience projection policy', () => {
  it('takes members only from the live owner config and adds current guardians', () => {
    const w = setup(); const snap = w.snapshot();
    expect(audiencePolicy(snap, AUD)).toEqual({ owner: w.owner, vaultId: w.vault.vaultId, tierId: AUD, members: [w.owner, w.s.fx.people.dad.pubkey, w.sam].sort(), epochs: [{ id: w.epoch, rootFp: rootFingerprint(w.vault.root) }] });
    expect(calendarAccess(snap, w.access(), null).audienceMembers!({ viewer: w.sam, owner: w.owner, tierId: AUD })).toContain(w.sam);
    expect(audiencePolicy(snap, w.vault.tiers.private!)).toBeNull();
    expect(audiencePolicy(snap, 'ff'.repeat(16))).toBeNull();
    expect(audiencePolicy({ ...snap, model: { ...snap.model, items: new Map() } }, AUD)).toBeNull();
  });

  it('a child needs no private config; exact capabilities belong to that viewer and epoch', () => {
    const w = setup(); const full = w.snapshot();
    const child = { ...full, model: { ...full.model, items: new Map() } };
    const adapter = calendarAccess(child, w.access(), null);
    expect(adapter.audienceMembers!({ viewer: w.sam, owner: w.owner, tierId: AUD })).toBeNull();
    expect(adapter.canReadAudience({ viewer: w.sam, owner: w.owner, tierId: AUD, epochId: w.epoch })).toBe(true);
    expect(adapter.canReadAudience({ viewer: w.sam, owner: w.owner, tierId: AUD })).toBe(false);
    expect(adapter.canReadAudience({ viewer: w.sam, owner: w.owner, tierId: AUD, epochId: 'e2-aaaaaaaa' })).toBe(false);
    expect(adapter.canReadAudience({ viewer: w.sam, owner: w.s.fx.people.dad.pubkey, tierId: AUD, epochId: w.epoch })).toBe(false);
    expect(canReadAudience(full, w.sam, AUD, w.epoch, w.access(w.owner))).toBe(false);
    expect(canReadAudience(full, w.s.fx.people.ada.pubkey, AUD, w.epoch, w.access())).toBe(false);
  });

  it('rejects malformed authenticated policies and ambiguous record ownership', () => {
    const malformed = setup(undefined, [{ id: 'e1-aaaaaaaa', root_fp: 'bb'.repeat(32) }]);
    expect(audiencePolicy(malformed.snapshot(), AUD)).toBeNull();
    const badMembers = setup(['unsigned-name']);
    expect(audiencePolicy(badMembers.snapshot(), AUD)).toBeNull();
    const w = setup(); const snap = w.snapshot();
    const record = snap.records.at(-1)!;
    const duplicate = { ...record, vaults: record.vaults.map((v) => v.pubkey === w.s.fx.people.dad.pubkey ? { ...v, tiers: { ...v.tiers, duplicate: AUD } } : v) };
    const ambiguous = { ...snap, records: [...snap.records.slice(0, -1), duplicate] };
    expect(audiencePolicy(ambiguous, AUD)).toBeNull();
    expect(canReadAudience(ambiguous, w.sam, AUD, w.epoch, w.access())).toBe(false);
  });

  it('derives only the selected owner audience keys into a child profile, never roots or keepers', async () => {
    const w = setup(); const source = memoryKeyStore();
    for (const vault of Object.values(w.s.fx.vaults)) await storeRoot(source, vault.vaultId, vault.root);
    const selected = memoryKeyStore(); const sibling = memoryKeyStore();
    const record = w.records.at(-1)!;
    await giveEpochKeys(source, selected, w.snapshot(), record, w.sam, w.owner);
    await giveEpochKeys(source, sibling, w.snapshot(), record, w.s.fx.people.ada.pubkey, w.owner);
    expect(await selected.get(epochKeyName(AUD, w.epoch))).toEqual(tierKey(w.vault.root, w.epoch, AUD));
    expect(await sibling.get(epochKeyName(AUD, w.epoch))).toBeNull();
    for (const vault of Object.values(w.s.fx.vaults)) {
      expect(await selected.get(rootKeyName(vault.vaultId, rootFingerprint(vault.root)))).toBeNull();
      if (vault.tiers.keepers) expect(await selected.get(epochKeyName(vault.tiers.keepers, epochId(1, vault.root)))).toBeNull();
    }
    const absentOwner = memoryKeyStore();
    await giveEpochKeys(source, absentOwner, w.snapshot(), record, w.sam);
    expect(await absentOwner.get(epochKeyName(AUD, w.epoch))).toBeNull();
    const differentOwner = memoryKeyStore();
    await giveEpochKeys(source, differentOwner, w.snapshot(), record, w.sam, w.s.fx.people.dad.pubkey);
    expect(await differentOwner.get(epochKeyName(AUD, w.epoch))).toBeNull();
  });

  it('cannot mint an audience capability from a delivered epoch or falsely named root', async () => {
    const w = setup(); const source = memoryKeyStore(); const child = memoryKeyStore();
    await storeRoot(source, w.vault.vaultId, w.vault.root);
    await source.put(rootKeyName(w.vault.vaultId, rootFingerprint(w.vault.root)), new Uint8Array(32).fill(7));
    await giveEpochKeys(source, child, w.snapshot(), w.records.at(-1)!, w.sam, w.owner, false);
    expect(await child.get(epochKeyName(AUD, w.epoch))).toBeNull();
    await expect(giveEpochKeys(source, child, w.snapshot(), w.records[0]!, w.sam, w.owner, false)).rejects.toThrow(/stale record/);
  });

  it('refuses a delayed grant after an owner-config edit even with the same record, and detects same-version winners', async () => {
    const w = setup(); const source = memoryKeyStore(); const child = memoryKeyStore();
    await storeRoot(source, w.vault.vaultId, w.vault.root);
    const before = w.snapshot(); let current = before;
    expect(audienceSourceUnchanged(before, current, w.owner)).toBe(true);
    const sameVersion = { ...current, records: [...current.records.slice(0, -1), { ...current.records.at(-1)!, eventId: 'ff'.repeat(32) }] };
    expect(audienceSourceUnchanged(before, sameVersion, w.owner)).toBe(false);
    let rootReads = 0;
    const delayed = { ...source, get: async (name: string) => {
      const bytes = await source.get(name);
      if (name === rootKeyName(w.vault.vaultId, rootFingerprint(w.vault.root)) && ++rootReads === 2) {
        w.s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: w.vault.vaultId, op: 'edit', set: { tiers: { [AUD]: { members: [], epochs: [{ id: w.epoch, root_fp: rootFingerprint(w.vault.root) }] } } } });
        current = w.snapshot();
      }
      return bytes;
    } };
    await expect(giveEpochKeys(delayed, child, before, before.records.at(-1)!, w.sam, w.owner, false, undefined, () => audienceSourceUnchanged(before, current, w.owner))).rejects.toMatchObject({ name: 'AbortError' });
    expect(rootReads).toBe(2);
    expect(current.records.at(-1)!.eventId).toBe(before.records.at(-1)!.eventId);
    expect(await child.get(epochKeyName(AUD, w.epoch))).toBeNull();
  });
});
