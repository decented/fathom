import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { newDeviceKey } from '../events/fact-event';
import { insecureSeededRng } from '../ports';
import { allowedSigners, childRootLockTargets, familyViewOf, linkedGuardians, parseFamilyRecord, parseGuardianLink, resolveFamilyRecord } from './record';

const mum = newDeviceKey(insecureSeededRng('rec-mum'));
const dad = newDeviceKey(insecureSeededRng('rec-dad'));
const sam = newDeviceKey(insecureSeededRng('rec-sam'));
const ada = newDeviceKey(insecureSeededRng('rec-ada'));
const stranger = newDeviceKey(insecureSeededRng('rec-stranger'));
const FAMILY = '0f'.repeat(16);

function sign(sk: Uint8Array, kind: number, content: string, tags: string[][] = []): VerifiedEvent {
  return verifySignedEvent(finalizeEvent({ kind, created_at: 1_700_000_000, tags, content }, sk))!;
}

function link(child = sam, guardian = mum.pubkey, family = FAMILY) {
  return sign(child.secretKey, 4465, '', [['p', guardian], ['app', 'fathom'], ['family', family]]);
}

function recordContent(version: number, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    family_id: FAMILY,
    version,
    storage: { mode: 1 },
    managing: mum.pubkey,
    guardians: [
      { pubkey: mum.pubkey, name: 'Mum', colour: 'blue' },
      { pubkey: dad.pubkey, name: 'Dad', colour: 'green' },
    ],
    children: [{ pubkey: sam.pubkey, name: 'Sam', birth: '2016-04', colour: 'teal', links: [link(), link(sam, dad.pubkey)] }],
    vaults: [{ pubkey: sam.pubkey, vault_id: '1a'.repeat(16), root_fp: '2b'.repeat(32), root_n: 1, tiers: { own: '3c'.repeat(16), keepers: '4d'.repeat(16) } }],
    devices: { [sam.pubkey]: ['5e'.repeat(32)] },
    ...extra,
  };
}

function record(version: number, signer = mum, extra: Record<string, unknown> = {}) {
  return sign(signer.secretKey, 4464, JSON.stringify(recordContent(version, extra)));
}

describe('guardian links', () => {
  it('accepts a well-formed link and refuses others', () => {
    expect(parseGuardianLink(link(), FAMILY)).toMatchObject({ child: sam.pubkey, guardian: mum.pubkey, familyId: FAMILY });
    expect(parseGuardianLink(link(), 'ff'.repeat(16))).toBeNull();
    const extraTag = sign(sam.secretKey, 4465, '', [['p', mum.pubkey], ['app', 'fathom'], ['family', FAMILY], ['x', '1']]);
    expect(parseGuardianLink(extraTag, FAMILY)).toBeNull();
    expect(parseGuardianLink({ ...link(), content: 'x' }, FAMILY)).toBeNull();
  });
});

describe('parseFamilyRecord', () => {
  it('parses a valid record', () => {
    const r = parseFamilyRecord(record(1))!;
    expect(r).toMatchObject({ familyId: FAMILY, version: 1, managing: mum.pubkey, handoverTo: null, storage: { mode: 1 } });
    expect(r.children[0]!.links.map((l) => l.guardian).sort()).toEqual([dad.pubkey, mum.pubkey].sort());
    expect(familyViewOf(r).guardians.has(dad.pubkey)).toBe(true);
    expect(linkedGuardians(r, sam.pubkey).has(mum.pubkey)).toBe(true);
  });
  it('allowed signers: an adult signs for themself; a child, or a guardian linked from the child', () => {
    const r = parseFamilyRecord(record(1))!;
    expect([...allowedSigners(r, mum.pubkey)]).toEqual([mum.pubkey]);
    expect([...allowedSigners(r, sam.pubkey)].sort()).toEqual([sam.pubkey, ...linkedGuardians(r, sam.pubkey)].sort());
    const noLinks = { ...r, children: r.children.map((c) => ({ ...c, links: c.links.filter((l) => l.guardian !== dad.pubkey) })) };
    expect(allowedSigners(noLinks, sam.pubkey).has(dad.pubkey)).toBe(false);
    expect(allowedSigners(noLinks, sam.pubkey).has(mum.pubkey)).toBe(true);
  });
  it('refuses a record whose managing guardian is not its author', () => {
    expect(parseFamilyRecord(record(1, dad))).toBeNull();
  });
  it('drops guardian links that are not valid, and refuses bad fields', () => {
    const forged = { ...link(), sig: '00'.repeat(64) };
    const r = parseFamilyRecord(sign(mum.secretKey, 4464, JSON.stringify(recordContent(1, {
      children: [{ pubkey: sam.pubkey, name: 'Sam', birth: '2016-04', colour: 'teal', links: [forged] }],
    }))))!;
    expect(r.children[0]!.links).toEqual([]);
    expect(parseFamilyRecord(sign(mum.secretKey, 4464, JSON.stringify(recordContent(1, { storage: { mode: 2, relays: ['http://x'], media: [] } }))))).toBeNull();
    expect(parseFamilyRecord(sign(mum.secretKey, 4464, JSON.stringify(recordContent(1, { children: [{ pubkey: sam.pubkey, name: 'Sam', birth: '2016-13', colour: 'teal', links: [] }] }))))).toBeNull();
    expect(parseFamilyRecord(sign(mum.secretKey, 4464, '{'))).toBeNull();
  });
});

const samWith = (links: unknown[]) => ({ children: [{ pubkey: sam.pubkey, name: 'Sam', birth: '2016-04', colour: 'teal', links }] });
const parseWith = (extra: Record<string, unknown>) => parseFamilyRecord(record(1, mum, extra));

describe('guardian link filter', () => {
  it.each([
    ['a link signed by a different child', link(ada)],
    ['a link naming a child as guardian', link(sam, ada.pubkey)],
    ['a link naming a stranger as guardian', link(sam, stranger.pubkey)],
    ['a link for another family', link(sam, mum.pubkey, 'ff'.repeat(16))],
  ])('drops %s', (_name, bad) => {
    const r = parseWith({
      children: [
        { pubkey: sam.pubkey, name: 'Sam', birth: '2016-04', colour: 'teal', links: [bad, link()] },
        { pubkey: ada.pubkey, name: 'Ada', birth: '2018-01', colour: 'pink', links: [] },
      ],
    })!;
    expect(r.children[0]!.links.map((l) => [l.child, l.guardian])).toEqual([[sam.pubkey, mum.pubkey]]);
  });
  it('keeps one link per (child, guardian), the lower event id', () => {
    const a = link();
    const later = verifySignedEvent(finalizeEvent({ kind: 4465, created_at: 1_700_000_001, tags: [['p', mum.pubkey], ['app', 'fathom'], ['family', FAMILY]], content: '' }, sam.secretKey))!;
    const r = parseWith(samWith([a, later]))!;
    expect(r.children[0]!.links).toHaveLength(1);
    expect(r.children[0]!.links[0]!.eventId).toBe([a.id, later.id].sort()[0]);
  });
});

describe('record rejection rules and caps', () => {
  const key = (n: number) => n.toString(16).padStart(64, '0');
  it.each([
    ['the same pubkey as guardian and child', { children: [{ pubkey: dad.pubkey, name: 'Dad', birth: '2016-04', colour: 'teal', links: [] }] }],
    ['a malformed handover_to', { handover_to: 'nope' }],
    ['a devices key that is not a member', { devices: { [stranger.pubkey]: ['5e'.repeat(32)] } }],
    ['a vault whose pubkey is not a member', { vaults: [{ pubkey: stranger.pubkey, vault_id: '1a'.repeat(16), root_fp: '2b'.repeat(32), root_n: 1, tiers: {} }] }],
    ['more than 32 raw links on a child', samWith(Array.from({ length: 33 }, () => link()))],
    ['more than 16 relays', { storage: { mode: 2, relays: Array.from({ length: 17 }, (_, i) => `wss://r${i}.example`), media: [] } }],
    ['more than 16 media servers', { storage: { mode: 2, relays: [], media: Array.from({ length: 17 }, (_, i) => `https://m${i}.example`) } }],
    ['more than 32 vaults', { vaults: Array.from({ length: 33 }, () => ({ pubkey: sam.pubkey, vault_id: '1a'.repeat(16), root_fp: '2b'.repeat(32), root_n: 1, tiers: {} })) }],
    ['more than 64 device keys for a member', { devices: { [sam.pubkey]: Array.from({ length: 65 }, (_, i) => key(i + 1)) } }],
    ['more than 32 legacy keys', { legacy_keys: Array.from({ length: 33 }, (_, i) => key(i + 1)) }],
    ['a tier named __proto__', { vaults: [{ pubkey: sam.pubkey, vault_id: '1a'.repeat(16), root_fp: '2b'.repeat(32), root_n: 1, tiers: JSON.parse(`{"__proto__":"${'3c'.repeat(16)}"}`) }] }],
  ])('refuses %s', (_name, extra) => {
    expect(parseWith(extra)).toBeNull();
  });
  it('accepts the caps exactly', () => {
    expect(parseWith({ devices: { [sam.pubkey]: Array.from({ length: 64 }, (_, i) => key(i + 1)) } })).not.toBeNull();
  });
});

describe('resolveFamilyRecord', () => {
  it('follows versions signed by the managing guardian and stops at a gap', () => {
    const chain = resolveFamilyRecord([record(2), record(1), record(4)].map((e) => parseFamilyRecord(e)!), mum.pubkey, undefined, []);
    expect(chain.map((r) => r.version)).toEqual([1, 2]);
  });
  it('follows a handover to the new managing guardian', () => {
    const v1 = parseFamilyRecord(record(1, mum, { handover_to: dad.pubkey }))!;
    const v2 = parseFamilyRecord(record(2, dad, { managing: dad.pubkey }))!;
    const forgedV2 = parseFamilyRecord(record(2, mum))!;
    const chain = resolveFamilyRecord([v1, v2, forgedV2], mum.pubkey, undefined, []);
    expect(chain.map((r) => r.author)).toEqual([mum.pubkey, dad.pubkey]);
  });
  it('breaks a same-version tie by the lower event id', () => {
    const a = parseFamilyRecord(record(1, mum, { storage: { mode: 1 } }))!;
    const b = parseFamilyRecord(record(1, mum, { devices: {} }))!;
    const chain = resolveFamilyRecord([a, b], mum.pubkey, undefined, []);
    expect(chain[0]!.eventId).toBe([a.eventId, b.eventId].sort()[0]);
  });
  it('never crosses families, and can be scoped to one', () => {
    const OTHER = 'ab'.repeat(16);
    const a1 = parseFamilyRecord(record(1))!;
    const a2 = parseFamilyRecord(record(2))!;
    const b1 = parseFamilyRecord(record(1, mum, { family_id: OTHER, children: [], vaults: [], devices: {} }))!;
    const b2 = parseFamilyRecord(record(2, mum, { family_id: OTHER, children: [], vaults: [], devices: {} }))!;
    const b3 = parseFamilyRecord(record(3, mum, { family_id: OTHER, children: [], vaults: [], devices: {} }))!;
    const all = [b3, a2, b1, a1, b2];
    expect(resolveFamilyRecord(all, mum.pubkey, FAMILY, []).map((r) => r.eventId)).toEqual([a1.eventId, a2.eventId]);
    expect(resolveFamilyRecord(all, mum.pubkey, OTHER, []).map((r) => r.version)).toEqual([1, 2, 3]);
    const unscoped = resolveFamilyRecord(all, mum.pubkey, undefined, []);
    expect(new Set(unscoped.map((r) => r.familyId)).size).toBe(1);
    expect(resolveFamilyRecord(all, mum.pubkey, 'cd'.repeat(16), [])).toEqual([]);
  });
  it('returns nothing for an anchor that signed no record', () => {
    expect(resolveFamilyRecord([parseFamilyRecord(record(1))!], dad.pubkey, undefined, [])).toEqual([]);
  });
  // spec 01 §3 "The accepted chain only grows"
  describe('the chain only grows from what is held', () => {
    const parsed = (n: number) => parseFamilyRecord(record(n))!;
    const versions = (c: { version: number }[]) => c.map((r) => r.version);
    it('a device seeded at v3 starts from v3: an older carrier, with or without a gap, never replaces it', () => {
      const [v1, v2, v3, v4] = [1, 2, 3, 4].map(parsed) as [ReturnType<typeof parsed>, ReturnType<typeof parsed>, ReturnType<typeof parsed>, ReturnType<typeof parsed>];
      expect(versions(resolveFamilyRecord([v3], mum.pubkey, FAMILY, [v3]))).toEqual([3]);
      expect(versions(resolveFamilyRecord([v3, v1], mum.pubkey, FAMILY, [v3]))).toEqual([3]);
      expect(versions(resolveFamilyRecord([v3, v2], mum.pubkey, FAMILY, [v3]))).toEqual([3]);
      expect(versions(resolveFamilyRecord([v3, v2, v1], mum.pubkey, FAMILY, [v3]))).toEqual([3]);
      // It still extends.
      expect(versions(resolveFamilyRecord([v3, v1, v4], mum.pubkey, FAMILY, [v3]))).toEqual([3, 4]);
    });
    it('a held v1,v2 chain is unchanged by a carrier of v1 alone', () => {
      const [v1, v2] = [1, 2].map(parsed) as [ReturnType<typeof parsed>, ReturnType<typeof parsed>];
      expect(versions(resolveFamilyRecord([v1, v2, v1], mum.pubkey, FAMILY, [v1, v2]))).toEqual([1, 2]);
      expect(versions(resolveFamilyRecord([v2, v1], mum.pubkey, FAMILY, [v1, v2]))).toEqual([1, 2]);
    });
    it('with nothing held the lowest anchor-signed record starts it, as before', () => {
      const [v1, v3] = [1, 3].map(parsed) as [ReturnType<typeof parsed>, ReturnType<typeof parsed>];
      expect(versions(resolveFamilyRecord([v3, v1], mum.pubkey, FAMILY, []))).toEqual([1]);
      expect(versions(resolveFamilyRecord([v3], mum.pubkey, FAMILY, []))).toEqual([3]);
    });
  });
});

describe('childRootLockTargets (spec 04 §3, the child root lock sweep)', () => {
  const ana = newDeviceKey(insecureSeededRng('rec-ana'));
  const three = (extra: Record<string, unknown> = {}) => ({
    guardians: [{ pubkey: mum.pubkey, name: 'Mum', colour: 'blue' }, { pubkey: dad.pubkey, name: 'Dad', colour: 'green' }, { pubkey: ana.pubkey, name: 'Ana', colour: 'red' }],
    ...extra,
  });
  it('the managing guardian\'s devices lock to every other guardian, a hand-over\'s named one too; never to themself or a child', () => {
    expect(childRootLockTargets(parseFamilyRecord(record(2, mum, three()))!, mum.pubkey).sort()).toEqual([dad.pubkey, ana.pubkey].sort());
    expect(childRootLockTargets(parseFamilyRecord(record(2, mum, three({ handover_to: dad.pubkey })))!, mum.pubkey).sort()).toEqual([dad.pubkey, ana.pubkey].sort());
  });
  it('a guardian who does not manage locks to neither the managing guardian nor the one a hand-over names (they hold every root already)', () => {
    expect(childRootLockTargets(parseFamilyRecord(record(2, mum, three()))!, dad.pubkey)).toEqual([ana.pubkey]);
    expect(childRootLockTargets(parseFamilyRecord(record(2, mum, three({ handover_to: ana.pubkey })))!, dad.pubkey)).toEqual([]);
    // The one a hand-over names does not manage yet: nothing to the managing guardian from them either.
    expect(childRootLockTargets(parseFamilyRecord(record(2, mum, three({ handover_to: ana.pubkey })))!, ana.pubkey)).toEqual([dad.pubkey]);
  });
});

describe('the number of a vault\'s root (spec 01 §3 "A root\'s number")', () => {
  const TOP = Number.MAX_SAFE_INTEGER, one = '2b'.repeat(32), two = '3c'.repeat(32), other = '4d'.repeat(32);
  /** The chain of versions that give Sam's vault these roots and numbers, whatever order they come in. */
  const numbers = (...roots: readonly (readonly [fp: string, n: number] | null)[]): (readonly [string, number] | null)[] => {
    const all = roots.map((root, i) => parseFamilyRecord(record(i + 1, mum, { vaults: root ? [{ pubkey: sam.pubkey, vault_id: '1a'.repeat(16), root_fp: root[0], root_n: root[1], tiers: {} }] : [] }))!);
    const of = (records: typeof all) => resolveFamilyRecord(records, mum.pubkey, undefined, []).map((r) => (r.vaults[0] ? [r.vaults[0].rootFp, r.vaults[0].rootN] as const : null));
    const found = of(all);
    expect(of([...all].reverse())).toEqual(found);
    // A chain that was worked out already, with newer versions that weren't, gives the same.
    const known = resolveFamilyRecord(all.slice(0, 2), mum.pubkey, undefined, []);
    expect(resolveFamilyRecord([...all.slice(2), ...known], mum.pubkey, undefined, known).map((r) => (r.vaults[0] ? [r.vaults[0].rootFp, r.vaults[0].rootN] : null))).toEqual(found);
    return found;
  };
  const LIMIT = 2 ** 40;
  it('counts as signed up to the limit, however far above the version\'s before it, and beyond it up to 1,000 above that one', () => {
    expect(numbers([one, 1], [two, 1001], [other, 1003])).toEqual([[one, 1], [two, 1001], [other, 1003]]);
    expect(numbers([one, 1], [one, 1002], [two, 1003], [other, 5000])).toEqual([[one, 1], [one, 1002], [two, 1003], [other, 5000]]);
    expect(numbers([one, 1], [two, LIMIT], [other, LIMIT + 1], [one, LIMIT + 1001])).toEqual([[one, 1], [two, LIMIT], [other, LIMIT + 1], [one, LIMIT + 1001]]);
  });
  it('beyond that the same root keeps the number it had, in the versions that repeat it too, and the next root counts', () => {
    expect(numbers([one, 1], [one, LIMIT + 1], [one, LIMIT + 1], [two, 2], [two, TOP])).toEqual([[one, 1], [one, 1], [one, 1], [two, 2], [two, 2]]);
  });
  it('beyond that another root is the vault\'s all the same, one above the one before', () => {
    expect(numbers([one, 3], [two, TOP], [two, LIMIT + 4], [other, 5])).toEqual([[one, 3], [two, 4], [two, 4], [other, 5]]);
  });
  it('only a vault\'s first root has number 1: another one signed with it has 2, and the first one again has its own', () => {
    expect(numbers([one, 1], [two, 1], [two, 1], [other, 3])).toEqual([[one, 1], [two, 2], [two, 2], [other, 3]]);
    expect(numbers([one, 1], [two, 2], [one, 1])).toEqual([[one, 1], [two, 2], [one, 1]]);
  });
  it('a vault\'s first number is bounded too, and a vault that comes back goes on from the one it had', () => {
    expect(numbers([one, TOP], [one, 2])).toEqual([[one, 1], [one, 2]]);
    expect(numbers([one, 900], null, [one, 1900], [two, TOP])).toEqual([[one, 900], null, [one, 1900], [two, 1901]]);
  });
  it('leaves everything else in such a version as it was signed', () => {
    const v1 = parseFamilyRecord(record(1))!, v2 = parseFamilyRecord(record(2, mum, { vaults: [{ pubkey: sam.pubkey, vault_id: '1a'.repeat(16), root_fp: '2b'.repeat(32), root_n: TOP, tiers: { own: '3c'.repeat(16) } }] }))!;
    expect(resolveFamilyRecord([v1, v2], mum.pubkey, undefined, [])).toEqual([v1, { ...v2, vaults: [{ ...v2.vaults[0]!, rootN: 1 }] }]);
  });
});
