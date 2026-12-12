import { describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { readSealedMeta } from '../keys/meta-seal';
import { createVault, type Clock, type FamilyRecord, type Fathom, inProcessLocks, memoryKeyStore, memoryStore, newDeviceKey, openFathom, parseFamilyRecord, type SaveRequest, type VerifiedEvent } from '../index';
import { insecureSeededRng } from '../ports'; // test-only, not in the public API
import { META } from '../store/store';

// spec 02 §2 case 1 (a first device self-binds), 03 §3 (the identity batch covering it), 05 §3.

const START = 1_800_000_000;
const FAMILY_ID = '27'.repeat(16);

async function setup(seed: string, signerOpts: { available?: () => boolean; approve?: () => boolean } = {}) {
  const rng = insecureSeededRng(seed);
  const clock: Clock & { advance(s: number): void } = (() => {
    let t = START;
    return { nowSeconds: () => t, advance: (s: number) => void (t += s) };
  })();
  const identity = newDeviceKey(rng);
  const signer = fakeSigner({ key: identity, ...signerOpts });
  const device = newDeviceKey(rng);
  const keyStore = memoryKeyStore();
  const store = memoryStore();
  const { entry } = await createVault({ rng, keyStore, owner: identity.pubkey, tierNames: ['private', 'family'] });
  const content = JSON.stringify({
    v: 1,
    family_id: FAMILY_ID,
    version: 1,
    storage: { mode: 1 },
    managing: identity.pubkey,
    guardians: [{ pubkey: identity.pubkey, name: 'Alex', colour: 'blue' }],
    children: [],
    vaults: [{ pubkey: identity.pubkey, vault_id: entry.vaultId, root_fp: entry.rootFp, root_n: 1, tiers: entry.tiers }],
  });
  const record: VerifiedEvent = signDeterministic({ kind: 4464, created_at: START - 10, tags: [], content }, identity.secretKey);
  expect(parseFamilyRecord(record) as FamilyRecord | null).not.toBeNull();
  const fathom: Fathom = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng, device, person: identity.pubkey, signer });
  await fathom.setFamily({ anchor: identity.pubkey, familyId: FAMILY_ID, records: [record] });
  const note = (item: string): SaveRequest => ({ vaultOwner: identity.pubkey, tierName: 'private', content: { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'hello' } } });
  return { fathom, store, keyStore, device, identity, signer, clock, note };
}

describe('selfBind (spec 02 §2 case 1)', () => {
  it('a first device binds itself with its identity batch, and a following save is accepted', async () => {
    const t = await setup('selfbind-first');
    expect(t.fathom.snapshot()!.ledger.devices.has(t.device.pubkey)).toBe(false);
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: true });
    const snap = t.fathom.snapshot()!;
    expect(snap.ledger.devices.get(t.device.pubkey)).toMatchObject({ person: t.identity.pubkey, selfBound: true, cut: null });
    const mine = [...snap.ledger.facts.values()].filter((f) => f.author === t.device.pubkey);
    expect(mine.map((f) => f.content.type).sort()).toEqual(['batch', 'device']);
    expect(mine.find((f) => f.content.type === 'device')?.content.set).toMatchObject({ device: t.device.pubkey, label: 'Phone A', platform: 'web', record_version: 1 });
    const r = await t.fathom.save(t.note('0a'.repeat(16)));
    expect(r.ok).toBe(true);
  });

  it('refused once, it stays refused until the person\'s press (retryRefusedSigning), then binds (review G1-01, spec 03 §3)', async () => {
    let approve = false;
    const t = await setup('selfbind-refused', { approve: () => approve });
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: false, reason: 'signer-refused' });
    approve = true;
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: false, reason: 'signer-refused' });
    await t.fathom.retryRefusedSigning();
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: true });
    expect(t.fathom.snapshot()!.ledger.devices.get(t.device.pubkey)).toMatchObject({ selfBound: true });
  });

  it('with the signer unavailable it waits and stores nothing; a later call completes once', async () => {
    let awake = false;
    const t = await setup('selfbind-wait', { available: () => awake });
    const before = (await t.store.readAll()).events.length;
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect((await t.store.readAll()).events.length).toBe(before);
    expect(t.fathom.snapshot()!.ledger.devices.has(t.device.pubkey)).toBe(false);
    // The sealed device fact is kept, so the retry sends the same covering template and stores that very fact.
    // spec 05 §4: the plaintext request (the device's label) is sealed at rest.
    const rawPending = (await t.store.meta(META.recovery))!;
    expect(rawPending.startsWith('m1:')).toBe(true);
    expect(rawPending).not.toContain('Phone A');
    const pending = (JSON.parse((await readSealedMeta(t.store, t.keyStore, META.recovery))!) as { facts: { wire: string }[] }).facts;
    expect(pending).toHaveLength(1);
    awake = true;
    t.clock.advance(301);
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: true });
    expect(t.fathom.snapshot()!.ledger.devices.get(t.device.pubkey)).toMatchObject({ selfBound: true });
    const devices = [...t.fathom.snapshot()!.ledger.facts.values()].filter((f) => f.content.type === 'device');
    expect(devices).toHaveLength(1);
    expect((await t.store.readAll()).events.some((e) => e.wire === pending[0]!.wire)).toBe(true);
    expect(await t.store.meta(META.recovery)).toBeNull();
  });

  it('a device that is already bound gets already-bound and nothing changes', async () => {
    const t = await setup('selfbind-twice');
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: true });
    const held = (await t.store.readAll()).events.map((e) => e.id).sort();
    expect(await t.fathom.selfBind({ label: 'Phone A', platform: 'web' })).toEqual({ ok: false, reason: 'already-bound' });
    expect((await t.store.readAll()).events.map((e) => e.id).sort()).toEqual(held);
  });
});
