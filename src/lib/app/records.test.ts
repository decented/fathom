import { describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { type IdentitySigner, newDeviceKey, newId, parseFamilyRecord, rootFingerprint, type SignedEvent, type VaultEntry, verifySignedEvent } from '../core';
import { insecureSeededRng } from '../core/ports';
import { familyFact, nextRecord, signRecord, vaultConfigFact } from './records';

// Spec 01 §3 (the family record), 06 §4 (`family`), 06 §6 (`vault.config`); M2 plan Task 8.

const rng = insecureSeededRng('records');
const id = (): string => newId(rng);
const mum = newDeviceKey(rng);
const dev = newDeviceKey(rng);
const kid = newDeviceKey(rng);
const T0 = 1_800_000_000;

const entry = (owner: string, tiers: Record<string, string>): VaultEntry => ({ pubkey: owner, vaultId: id(), rootFp: rootFingerprint('ab'.repeat(32)), rootN: 1, tiers });
const adultVault = entry(mum.pubkey, { private: id(), family: id() });

async function v1(familyId = id()) {
  const signer = fakeSigner({ key: mum });
  const content = nextRecord(null, { familyId, managing: mum.pubkey, guardians: [{ pubkey: mum.pubkey, name: 'Alex', colour: 'blue' }], vaults: [adultVault] });
  return { signer, familyId, content, ev: await signRecord(signer, content, T0) };
}

describe('nextRecord (spec 01 §3)', () => {
  it('the first version is snake_case JSON, version 1, mode 1, no children and no devices', async () => {
    const { content, familyId } = await v1();
    expect(JSON.parse(content)).toEqual({
      v: 1,
      family_id: familyId,
      version: 1,
      storage: { mode: 1 },
      managing: mum.pubkey,
      guardians: [{ pubkey: mum.pubkey, name: 'Alex', colour: 'blue' }],
      children: [],
      vaults: [{ pubkey: mum.pubkey, vault_id: adultVault.vaultId, root_fp: adultVault.rootFp, root_n: 1, tiers: adultVault.tiers }],
    });
    expect(Object.keys(JSON.parse(content) as object)).toEqual(['v', 'family_id', 'version', 'storage', 'managing', 'guardians', 'children', 'vaults']);
  });

  it('the same change always gives the same text', async () => {
    const a = await v1('c'.repeat(32));
    const b = await v1('c'.repeat(32));
    expect(a.content).toBe(b.content);
  });

  it('the next version is +1, lists the device, and keeps everything else (including a child link verbatim)', async () => {
    const { ev, familyId } = await v1();
    const link = (await fakeSigner({ key: kid }).signEvent({ kind: 4465, created_at: T0, tags: [['p', mum.pubkey], ['app', 'fathom'], ['family', familyId]], content: '' })) as SignedEvent;
    const withChild = nextRecord(ev, { children: [{ pubkey: kid.pubkey, name: 'Sam', colour: 'teal', birth: '2016-04', links: [link] }] });
    const ev2 = await signRecord(fakeSigner({ key: mum }), withChild, T0 + 1);
    const v2 = nextRecord(ev2, { devices: { [mum.pubkey]: [dev.pubkey] } });
    const body = JSON.parse(v2) as { version: number; devices: unknown; children: { links: unknown[] }[]; family_id: string };
    expect(body.version).toBe(3);
    expect(body.family_id).toBe(familyId);
    expect(body.devices).toEqual({ [mum.pubkey]: [dev.pubkey] });
    expect(body.children[0]!.links).toEqual([link]);
    const parsed = parseFamilyRecord((await signRecord(fakeSigner({ key: mum }), v2, T0 + 2)))!;
    expect(parsed.children[0]!.links).toHaveLength(1);
    expect(parsed.devices[mum.pubkey]).toEqual([dev.pubkey]);
  });

  it('refuses a first version without its required parts, a changed family id, a prev that is not a record, and a change that does not parse', async () => {
    expect(() => nextRecord(null, { managing: mum.pubkey })).toThrow(/first version needs/);
    const { ev } = await v1();
    expect(() => nextRecord(ev, { familyId: 'd'.repeat(32) })).toThrow(/fixed/);
    const notRecord = verifySignedEvent(await fakeSigner({ key: mum }).signEvent({ kind: 1, created_at: T0, tags: [], content: '{}' }))!;
    expect(() => nextRecord(notRecord, {})).toThrow(/not a family record/);
    // spec 01 §3: a name is 1-40 characters.
    expect(() => nextRecord(ev, { guardians: [{ pubkey: mum.pubkey, name: '', colour: 'blue' }] })).toThrow(/valid family record/);
  });
});

describe('signRecord (spec 01 §3; verified before anyone relies on it)', () => {
  it('returns a verified kind-4464 event authored by the signer, with exactly the text asked for', async () => {
    const { ev, content } = await v1();
    expect(ev.kind).toBe(4464);
    expect(ev.content).toBe(content);
    expect(ev.pubkey).toBe(mum.pubkey);
    expect(ev.created_at).toBe(T0);
    expect(ev.tags).toEqual([]);
  });

  it('refuses a signer that returns a different event, a bad signature, or another key', async () => {
    const { content } = await v1();
    const real = fakeSigner({ key: mum });
    const wrap = (f: (e: SignedEvent) => SignedEvent): IdentitySigner => ({ ...real, pubkey: mum.pubkey, signEvent: async (t) => f(await real.signEvent(t)) });
    await expect(signRecord(wrap((e) => ({ ...e, content: content + ' ' })), content, T0)).rejects.toMatchObject({ name: 'BadSignature' });
    await expect(signRecord(wrap((e) => ({ ...e, sig: '0'.repeat(128) })), content, T0)).rejects.toMatchObject({ name: 'BadSignature' });
    await expect(signRecord(wrap((e) => ({ ...e, created_at: e.created_at + 1 })), content, T0)).rejects.toMatchObject({ name: 'BadSignature' });
    // A signer that answers as someone else.
    const other = fakeSigner({ key: dev });
    await expect(signRecord({ ...real, signEvent: (t) => other.signEvent(t) }, content, T0)).rejects.toMatchObject({ name: 'BadSignature' });
  });

  it("passes the signer's own errors through unchanged (their names are the adapter's, 14 §3)", async () => {
    const { content } = await v1();
    const refusing = fakeSigner({ key: mum, approve: () => false });
    await expect(signRecord(refusing, content, T0)).rejects.toMatchObject({ name: 'SignerRejected' });
  });
});

describe('familyFact (spec 06 §4)', () => {
  it('version 1 creates the family item (its id the family id) in the managing guardian\'s family tier, the record verbatim', async () => {
    const { ev, familyId } = await v1();
    const f = familyFact(ev);
    expect(f).toMatchObject({ vaultOwner: mum.pubkey, tierName: 'family', content: { type: 'family', item: familyId, op: 'create' } });
    expect(f.content.set).toEqual({ record: ev });
  });

  it('a later version edits the same item', async () => {
    const { ev, familyId } = await v1();
    const ev2 = await signRecord(fakeSigner({ key: mum }), nextRecord(ev, { devices: { [mum.pubkey]: [dev.pubkey] } }), T0 + 1);
    expect(familyFact(ev2).content).toMatchObject({ item: familyId, op: 'edit' });
  });
});

describe('vaultConfigFact (spec 06 §6)', () => {
  it("an adult's config: the root (current, n 1), and per tier its name, members and first epoch; in the private tier; item = vault id", () => {
    const fp = adultVault.rootFp;
    const f = vaultConfigFact(adultVault, { private: [mum.pubkey], family: [mum.pubkey, kid.pubkey] }, fp, '2027-01-15T08:00:00.000Z');
    expect(f).toMatchObject({ vaultOwner: mum.pubkey, tierName: 'private', content: { type: 'vault.config', item: adultVault.vaultId, op: 'create' } });
    expect(f.content.set).toEqual({
      vault: adultVault.vaultId,
      roots: { [fp]: { created: '2027-01-15T08:00:00.000Z', current: true, n: 1 } },
      tiers: {
        [adultVault.tiers.private!]: { name: 'private', members: [mum.pubkey], epochs: [{ id: `e1-${fp.slice(0, 8)}`, root_fp: fp }] },
        [adultVault.tiers.family!]: { name: 'family', members: [mum.pubkey, kid.pubkey], epochs: [{ id: `e1-${fp.slice(0, 8)}`, root_fp: fp }] },
      },
    });
  });

  it("a child's config goes in keepers (06 §4), and a tier left out of `members` has the owner alone", () => {
    const child = entry(kid.pubkey, { own: id(), keepers: id() });
    const f = vaultConfigFact(child, {}, child.rootFp, '2027-01-15T08:00:00.000Z');
    expect(f.tierName).toBe('keepers');
    const tiers = f.content.set!['tiers'] as Record<string, { members: string[] }>;
    expect(tiers[child.tiers.own!]!.members).toEqual([kid.pubkey]);
  });

  it('refuses a malformed vault id or fingerprint', () => {
    expect(() => vaultConfigFact({ ...adultVault, vaultId: 'nope' }, {}, adultVault.rootFp, 'x')).toThrow();
    expect(() => vaultConfigFact(adultVault, {}, 'nope', 'x')).toThrow();
  });
});
