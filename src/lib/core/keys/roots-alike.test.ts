import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { openFact, sealFact, standsForSeveral } from '../events/seal';
import { insecureSeededRng, memoryKeyStore, type Rng } from '../ports';
import { fromHex } from '../bytes';
import { epochSetName } from './epoch-set';
import { ensureRoot, loadKeyRing, storeEpochKey, storeRoot } from './keyring';
import { epochId, newRootApart, rootFingerprint, tierKey } from './vault';

// spec 04 §6 "Which root serves an epoch": two roots of one vault whose fingerprints begin with the same 8 hex have epochs with the same ids. A name alone, of a root that isn't here, changes nothing; of roots
// that are here each is tried, and writing goes by the full fingerprint.
const FIRST = 'c493'.padStart(64, '0'), SECOND = 'd3f4'.padStart(64, '0'), first = rootFingerprint(FIRST), second = rootFingerprint(SECOND), nobodys = first.slice(0, 8) + 'cd'.repeat(28);
const f = makeFixtureFamily(), key = f.devices.mumPhone, person = '11'.repeat(32);
const VAULTS = [['a parent\'s own vault', 'mum', 'family'], ['a child\'s vault', 'sam', 'own']] as const;
type Who = 'mum' | 'sam';
const of = (who: Who, tierName: 'family' | 'own') => ({ entry: f.record.vaults.find((e) => e.pubkey === f.vaults[who].owner)!, tierId: (f.vaults[who].tiers as Record<string, string>)[tierName]!, owner: f.vaults[who].owner });
type At = ReturnType<typeof of>;
/** The record as it would name `fp` for that vault. */
const names = ({ entry }: At, rootFp: string, rootN: number) => ({ ...f.record, vaults: f.record.vaults.map((e) => (e === entry ? { ...e, rootFp, rootN } : e)) });
const config = ({ entry, tierId }: At, roots: Record<string, unknown>, epochs: unknown[] = []) => new Map<string, unknown>([[entry.vaultId, { vault: entry.vaultId, roots, tiers: { [tierId]: { name: tierId === f.vaults.mum.tiers.family ? 'family' : 'own', members: [], epochs } } }]]);
let n = 0;
const fact = ({ tierId }: At, root: string, epoch = epochId(1, root)) => sealFact({ key, tierId, epochId: epoch, tierKey: tierKey(root, epoch, tierId), counter: ++n, createdAt: 1_700_000_000, rng: insecureSeededRng(`fact ${n}`),
  content: { v: 1, l: String(n), type: 'entry', item: 'ab'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'words' } } as never });
const store = async (at: At, roots: readonly string[]) => { const ks = memoryKeyStore(); for (const root of roots) await storeRoot(ks, at.entry.vaultId, root); return ks; };

describe.each(VAULTS)('%s names a root that isn\'t here and is like one that is', (_what, who, tierName) => {
  const at = of(who, tierName), e1 = epochId(1, FIRST), mine = tierKey(FIRST, e1, at.tierId);
  it.each([['later', [first, nobodys]], ['first', [nobodys, first]]] as const)('in a version of the record, named %s: the one that is here goes on reading', async (_when, order) => {
    const ring = await loadKeyRing({ keyStore: await store(at, [FIRST]), record: names(at, order[1]!, 2), records: [names(at, order[0]!, 1), names(at, order[1]!, 2)], vaultConfigs: new Map() });
    expect(ring.keyFor(at.tierId, e1)).toEqual(mine); expect(openFact(fact(at, FIRST), ring.keyFor)).toMatchObject({ ok: true });
  });

  it('in the configuration, as current or not and for the very same epoch: what is here goes on reading, and writes unless the other is current', async () => {
    for (const current of [false, true]) {
      const ring = await loadKeyRing({ keyStore: await store(at, [FIRST]), record: names(at, first, 1), records: [names(at, first, 1)], vaultConfigs: config(at, { [first]: { created: '1', current: !current, n: 1 }, [nobodys]: { created: '2', current, n: 2 } }, [{ id: e1, root_fp: nobodys }]) });
      expect(ring.keyFor(at.tierId, e1)).toEqual(mine); expect(openFact(fact(at, FIRST), ring.keyFor)).toMatchObject({ ok: true });
      const w = ring.writeTier(at.owner, tierName); if (current) expect(w).toBeNull(); else expect(w).toMatchObject({ epochId: e1, key: mine });
    }
  });

  it('what lies under the one that isn\'t here is said to want a key, and opens once it comes', async () => {
    const record = names(at, second, 2), records = [names(at, first, 1), record], ks = await store(at, [FIRST]), theirs = fact(at, SECOND);
    expect(openFact(theirs, (await loadKeyRing({ keyStore: ks, record, records, vaultConfigs: new Map() })).keyFor)).toEqual({ ok: false, reason: 'no-key' });
    await storeRoot(ks, at.entry.vaultId, SECOND); expect(openFact(theirs, (await loadKeyRing({ keyStore: ks, record, records, vaultConfigs: new Map() })).keyFor)).toMatchObject({ ok: true });
  });
});

describe.each(VAULTS)('%s has two roots that are alike', (_what, who, tierName) => {
  const at = of(who, tierName), e1 = epochId(1, FIRST), keyOf = { [first]: tierKey(FIRST, e1, at.tierId), [second]: tierKey(SECOND, e1, at.tierId) };
  it.each([[first, second], [second, first]] as const)('both here: each fact opens with its own, whichever was named first, and writing goes under the current one', async (before, now) => {
    for (const askedFirst of [true, false]) {
      const ring = await loadKeyRing({ keyStore: await store(at, [FIRST, SECOND]), record: names(at, now, 2), records: [names(at, before, 1), names(at, now, 2)], vaultConfigs: new Map() });
      // What was asked for before makes no difference either.
      if (askedFirst) for (const root of [FIRST, SECOND]) expect(openFact(fact(at, root), ring.keyFor)).toMatchObject({ ok: true });
      expect(ring.writeTier(at.owner, tierName)).toMatchObject({ epochId: e1, key: keyOf[now] }); expect(ring.keyFor(at.tierId, e1)).toEqual(keyOf[now]);
      for (const root of [SECOND, FIRST]) expect(openFact(fact(at, root), ring.keyFor)).toMatchObject({ ok: true });
      ring.close(); expect(openFact(fact(at, FIRST), ring.keyFor)).toEqual({ ok: false, reason: 'no-key' });
    }
  });

  it('neither of them current: the one key asked for is the same whatever the order of the names', async () => {
    const root = f.vaults[who].root, record = names(at, rootFingerprint(root), 3), got = [];
    for (const order of [[first, second], [second, first]]) got.push((await loadKeyRing({ keyStore: await store(at, [FIRST, SECOND, root]), record, records: [...order.map((fp, i) => names(at, fp, i + 1)), record], vaultConfigs: new Map() })).keyFor(at.tierId, e1));
    expect(got[0]).toEqual(got[1]); expect(got[0]).not.toBeNull();
  });

  it('one here and a key sent for the other: both open', async () => {
    const ks = await store(at, [FIRST]); await storeEpochKey(ks, at.tierId, e1, keyOf[second]!);
    const ring = await loadKeyRing({ keyStore: ks, record: names(at, second, 2), records: [names(at, first, 1), names(at, second, 2)], vaultConfigs: new Map() });
    for (const root of [FIRST, SECOND]) expect(openFact(fact(at, root), ring.keyFor)).toMatchObject({ ok: true });
  });

  it('one that is only held, beside one that is only a name: it is never the key for the epoch, and still opens what lies under it', async () => {
    const ring = await loadKeyRing({ keyStore: await store(at, [SECOND]), record: names(at, nobodys, 2), records: [names(at, nobodys, 2)], vaultConfigs: new Map() });
    expect(ring.keyFor(at.tierId, e1)).toBeNull(); expect(ring.writeTier(at.owner, tierName)).toBeNull(); expect(openFact(fact(at, SECOND), ring.keyFor)).toMatchObject({ ok: true });
  });

  it('two that nothing names: neither is the key for the epoch, and each opens what lies under it', async () => {
    const root = f.vaults[who].root, record = names(at, rootFingerprint(root), 2), ring = await loadKeyRing({ keyStore: await store(at, [FIRST, SECOND]), record, records: [record], vaultConfigs: new Map() });
    expect(ring.keyFor(at.tierId, e1)).toBeNull(); for (const x of [FIRST, SECOND]) expect(openFact(fact(at, x), ring.keyFor)).toMatchObject({ ok: true });
  });

  it('a set of keys taken in for one of them loads beside the other, whichever is here', async () => {
    const accepted = new TextEncoder().encode(JSON.stringify({ v: 1, familyId: f.record.familyId, recipientPerson: person, vaultOwner: at.owner, vaultId: at.entry.vaultId, tierId: at.tierId, tierClass: tierName,
      epochs: { [e1]: Buffer.from(keyOf[second]!).toString('hex') }, receipt: Object.fromEntries(['record', 'recipientBinding', 'senderBinding', 'sender', 'outer'].map((k) => [k, '22'.repeat(32)])) }));
    for (const list of [[], [{ id: e1, root_fp: first }]]) {
      const ks = await store(at, [FIRST]); await ks.put(epochSetName(at.tierId), accepted.slice());
      const ring = await loadKeyRing({ keyStore: ks, record: names(at, second, 2), records: [names(at, first, 1), names(at, second, 2)], recipientPerson: person, vaultConfigs: config(at, { [first]: { created: '1', current: false, n: 1 }, [second]: { created: '2', current: true, n: 2 } }, list) });
      for (const root of [FIRST, SECOND]) expect(openFact(fact(at, root), ring.keyFor)).toMatchObject({ ok: true });
    }
  });
});

it('a reader who has keys alone: what a key sent for the one root with that name doesn\'t open is refused, as ever, and wants a key only where a second such root is named', async () => {
  const at = of('mum', 'family'), e1 = epochId(1, FIRST), ks = memoryKeyStore(); await storeEpochKey(ks, at.tierId, e1, tierKey(FIRST, e1, at.tierId));
  for (const [names1, reason] of [[[first], 'decrypt-failed'], [[first, second], 'no-key']] as const) {
    const ring = await loadKeyRing({ keyStore: ks, record: names(at, first, 1), records: names1.map((fp, i) => names(at, fp, i + 1)), vaultConfigs: new Map() });
    expect(openFact(fact(at, FIRST), ring.keyFor)).toMatchObject({ ok: true }); expect(openFact(fact(at, SECOND), ring.keyFor)).toEqual({ ok: false, reason });
  }
});

describe('an epoch id stands for several keys only where several roots with a name share it', () => {
  const at = of('mum', 'family'), e1 = epochId(1, FIRST);
  it.each([['a key of no root, beside the one root with that name', [FIRST], [first], true, false], ['a root without a name, beside the one that has it', [FIRST, SECOND], [first], false, false],
    ['a root without a name, beside a key sent for the one that has it', [SECOND], [first], true, false], ['two with a name, both here', [FIRST, SECOND], [first, second], false, true], ['two with a name, one of them not here', [FIRST], [first, second], false, true]] as const)('%s', async (_what, held, named, sent, several) => {
    const ks = await store(at, held); if (sent) await storeEpochKey(ks, at.tierId, e1, new Uint8Array(32).fill(9));
    // The second version of the vault's root: from then on the device's own list of kept roots is read, so one without a name is here too.
    const ring = await loadKeyRing({ keyStore: ks, record: names(at, first, 2), records: named.map((fp, i) => names(at, fp, i + 2)), vaultConfigs: new Map() });
    if (held.includes(SECOND as never)) expect(openFact(fact(at, SECOND), ring.keyFor), 'it is here').toMatchObject({ ok: true });
    expect(standsForSeveral(ring.keyFor, at.tierId, e1)).toBe(several);
    if (sent && held[0] === FIRST) expect(ring.keyFor.all!(at.tierId, e1).keys.map((x) => x.root), 'the key of no root counts for nothing').toEqual([first]);
  });
});

describe('a new root', () => {
  /** Gives these 32 bytes in turn. */
  const gives = (...roots: string[]): Rng => ({ bytes: () => fromHex(roots.shift()!, 32) });
  it('is never like one that has a name already: another is made', () => {
    const other = '77'.repeat(32);
    expect(newRootApart(gives(FIRST, SECOND, other), [first])).toBe(other); expect(newRootApart(gives(SECOND, other), [nobodys])).toBe(other); expect(newRootApart(gives(SECOND, other), [])).toBe(SECOND);
    expect(() => newRootApart({ bytes: () => fromHex(SECOND, 32) }, [first])).toThrow();
  });

  it('nor like one whose name this device keeps, where the root itself is gone', async () => {
    const at = of('mum', 'family'), ks = memoryKeyStore(), other = '77'.repeat(32); await ks.put(`roots:${at.entry.vaultId}`, new TextEncoder().encode(JSON.stringify([first])));
    expect(await ensureRoot(ks, at.entry.vaultId, gives(SECOND, other))).toMatchObject({ root: other, created: true });
  });
});
