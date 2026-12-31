import { afterEach, describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import type { DeviceName, PersonName } from '../../../../test/fixtures/family';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { buildBatchTemplate } from '../batches/batch';
import { fromHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import { openFact, sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { epochIndexName, epochKeyName, rootKeyName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { catchUpAuthors } from '../pipeline/rebuild';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';
import { FINITE_RECEIVE_MAX_AUTHORS } from './finite-receive-types';
import { helloKeysNow, WAITING_A_TURN, WAITING_KEYS_MAX, type HelloKey } from './hello-keys';

const NOW = 1_800_000_000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
const keyNamed = (seed: string): DeviceKey => newDeviceKey(insecureSeededRng('hello-keys-' + seed));

/**
 * Dad doesn't manage the family. He has restored: his new device closed his lost phone, removed it, bound itself, and said so in a hello. `who`'s phone (Mum's, who manages, unless said) has the
 * family as it was before, and nothing of the new device.
 */
async function restored(o: { who?: 'mum' | 'dad'; seed?: (s: ReturnType<typeof scenario>) => void } = {}) {
  const fresh = keyNamed('fresh'), later = keyNamed('later'), s = scenario({ fresh: { key: fresh, owner: 'dad' }, later: { key: later, owner: 'dad' } }), { people, devices, vaults } = s.fx, who = o.who ?? 'mum';
  s.standardFamily(); o.seed?.(s);
  const had = [...s.events];
  /** What a device of `person` writes as it binds itself after a loss, and its hello. `signer`: whose identity signs the batch in the hello; `at`: when. */
  const hello = (key: DeviceKey, fact: VerifiedEvent, p: { member?: PersonName; signer?: PersonName; at?: number } = {}): HelloKey => ({ member: people[p.member ?? 'dad'].pubkey, device: key.pubkey, deviceFact: fact,
    batch: s.fx.signAs(p.signer ?? p.member ?? 'dad', buildBatchTemplate({ device: key.pubkey, n: 1, prev: null, range: [1, 1], factIds: [fact.id], saltHex: '6b'.repeat(16), createdAt: p.at ?? 1_700_000_000 })) });
  const recover = (key: DeviceKey, lost: DeviceName | DeviceKey): VerifiedEvent => { s.removeByIdentity(key, lost, 'dad', s.closeBy(key, lost).cut); return s.selfBind(key, 2); };
  const self = recover(fresh, 'dadPhone'), its = s.events.slice(had.length);
  /** A `device` fact of any key, for a hello that shouldn't be believed. */
  const claim = (key: DeviceKey, member: PersonName = 'dad') => s.fx.sealWith(key, member, member === 'dad' || member === 'mum' ? 'family' : 'own', { l: '900', type: 'device', item: deviceItemId(key.pubkey), op: 'create', set: { device: key.pubkey, label: 'Device', platform: 'web', record_version: 2 } }, 900);
  const keys = memoryKeyStore(), store = memoryStore(), me = vaults[who], other = vaults[who === 'mum' ? 'dad' : 'mum'], tier = other.tiers.family!, epoch = epochId(1, other.root); stores.push(store);
  await keys.put(rootKeyName(me.vaultId, rootFingerprint(me.root)), fromHex(me.root, 32));
  await keys.put(epochKeyName(tier, epoch), tierKey(other.root, epoch, tier)); await keys.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
  await store.commit({ events: { put: had.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
  let time = NOW;
  const f = await openFathom({ store, keyStore: keys, device: devices[who === 'mum' ? 'mumPhone' : 'dadPhone'], person: people[who].pubkey, signer: null, locks: inProcessLocks(), clock: { nowSeconds: () => ++time }, rng: insecureSeededRng('hello-keys'),
    outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0 }); cores.push(f);
  /** Whose facts this device asks a relay for now; the reason instead when it can't read at all. */
  const asksFor = async (): Promise<readonly string[] | string> => {
    const open = await f.openFiniteFactReceive({}); if (open.kind !== 'ready') return open.reason;
    const { authors } = open.operation.query.filter; open.operation.cancel(); return authors;
  };
  /** What a relay gives for that question, taken in as catch-up takes it. */
  const fetch = async (events: readonly VerifiedEvent[]): Promise<number> => {
    let taken = 0;
    for (const event of events) {
      const open = await f.openFiniteFactReceive({}); if (open.kind !== 'ready') throw Error(open.reason);
      const result = await open.operation.ingest(wireJson(event)); open.operation.cancel();
      if (result.kind === 'processed') taken += result.admitted;
    }
    return taken;
  };
  /** The family's next record, as Mum's phone would write it. */
  const record = (change: (last: Record<string, unknown>) => Record<string, unknown>): VerifiedEvent => {
    const last = JSON.parse(s.fx.recordEvents.at(-1)!.content) as Record<string, unknown>;
    const next = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...last, ...change(last), version: (last['version'] as number) + 1 }) });
    s.fx.recordEvents.push(next);
    return s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'edit', set: { record: next } });
  };
  const listing = (person: PersonName, key: DeviceKey) => record((last) => { const listed = last['devices'] as Record<string, string[]>, at = people[person].pubkey; return { devices: { ...listed, [at]: [...(listed[at] ?? []), key.pubkey] } }; });
  const base = new Set(await asksFor() as readonly string[]);
  /** The keys this device asks for beyond those it asked for at the start. */
  const added = async () => { const now = await asksFor(); return typeof now === 'string' ? now : now.filter((key) => !base.has(key)); };
  /** One fact of this device's facts-to-come, sealed again under the next epoch of Dad's `family` tier, whose key this phone hasn't got (`giveKey`); `false`: it has a made-up one. */
  const next = epochId(2, vaults.dad.root), dads = vaults.dad.tiers.family!;
  const underNext = (event: VerifiedEvent, by: DeviceKey): VerifiedEvent => {
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw Error('the fixture fact must open');
    return sealFact({ key: by, tierId: dads, epochId: next, tierKey: tierKey(vaults.dad.root, next, dads), content: opened.fact.content, counter: readFactTags(event)!.counter, createdAt: NOW, rng: insecureSeededRng('next ' + event.id) });
  };
  const giveKey = async (right = true): Promise<void> => {
    await keys.put(epochKeyName(dads, next), right ? tierKey(vaults.dad.root, next, dads) : fromHex('ee'.repeat(32), 32));
    await keys.put(epochIndexName(dads), utf8(JSON.stringify([epochId(1, vaults.dad.root), next]))); await f.refreshKeys();
  };
  return { s, f, fresh, later, self, its, hello, claim, recover, asksFor, added, fetch, record, listing, people, devices, store, underNext, giveKey };
}

describe('the key a waiting hello names is fetched before the record lists it (02 §2, 05 §6)', () => {
  it('without the hello nothing asks for it, nor takes it; with it, its facts come, the lost phone is removed at its cut, the new device is bound, and the record then names it for good', async () => {
    const h = await restored(), dad = h.people.dad.pubkey, lost = h.devices.dadPhone.pubkey;
    expect(await h.added()).toEqual([]);
    expect(await h.fetch(h.its)).toBe(0);
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(true);
    expect(h.f.followedKeys()).toEqual([{ member: dad, device: h.fresh.pubkey }]);
    expect(await h.added()).toEqual([h.fresh.pubkey]);
    // The same hello again changes nothing, so nothing starts over for it.
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(false);
    expect(h.f.snapshot()!.ledger.devices.get(lost)!.cut).toBeNull();
    // In any order: the removal arriving first doesn't stop the rest of what the hello stands for.
    expect(await h.fetch([...h.its].reverse())).toBe(h.its.length);
    expect(h.f.snapshot()!.ledger.devices.get(lost)).toMatchObject({ by: 'identity', cut: expect.stringMatching(/^2:/) });
    expect(h.f.snapshot()!.ledger.devices.get(h.fresh.pubkey)).toMatchObject({ person: dad, by: null });
    expect(await h.added()).toEqual([h.fresh.pubkey]);
    await h.f.receive([h.listing('dad', h.fresh)]);
    expect(h.f.followedKeys()).toEqual([]);
    expect(await h.added()).toEqual([h.fresh.pubkey]);
  });

  it('being followed binds nothing: facts that don\'t prove the device leave it unbound, and the lost phone in place', async () => {
    const h = await restored();
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(true);
    // Everything but the removal.
    await h.fetch(h.its.filter((event) => event.id !== h.its[1]!.id));
    expect(h.f.snapshot()!.ledger.devices.has(h.fresh.pubkey)).toBe(false);
    expect(h.f.snapshot()!.ledger.devices.get(h.devices.dadPhone.pubkey)!.cut).toBeNull();
  });
});

describe('the notices of every device that waits are asked for (02 §4)', () => {
  it('also of the one whose facts nobody asks for, because another hello for the same person was signed later; until it is answered or doesn\'t stand any more', async () => {
    const h = await restored(), other = h.hello(h.later, h.claim(h.later), { at: 1_700_000_001 }), before = h.f.noticeAuthors(); expect(before).not.toContain(h.fresh.pubkey);
    h.f.followHello(h.hello(h.fresh, h.self)); h.f.followHello(other); expect(h.f.followedKeys().map(({ device }) => device)).toEqual([h.later.pubkey]);
    expect(h.f.noticeAuthors()).toEqual([...before, h.fresh.pubkey, h.later.pubkey].sort()); expect(h.f.noticeAuthors(0)).toEqual(h.f.noticeAuthors());
    // The other way round it is the same.
    h.f.endHello(h.later.pubkey); h.f.followHello(other); h.f.followHello(h.hello(h.fresh, h.self)); expect(h.f.noticeAuthors()).toContain(h.fresh.pubkey);
    h.f.endHello(h.fresh.pubkey); expect(h.f.noticeAuthors()).toEqual([...before, h.later.pubkey].sort());
    // Nobody is asked for whose hello no guardian's identity stands behind.
    h.f.followHello(h.hello(h.fresh, h.self, { signer: 'sam' })); expect(h.f.noticeAuthors()).not.toContain(h.fresh.pubkey);
  });
  it('sixteen at a time, in turn, so that many hellos keep nobody\'s from being asked for; no more than 256 are kept in mind', async () => {
    const h = await restored(), before = new Set(h.f.noticeAuthors()), keys = Array.from({ length: 40 }, (_, n) => keyNamed('many ' + n)), waiting = (turn?: number) => h.f.noticeAuthors(turn).filter((key) => !before.has(key));
    for (const [n, key] of keys.entries()) h.f.followHello(h.hello(key, h.claim(key), { at: 1_700_000_100 + n }));
    // The last of them is also the one whose facts are asked for, so it is in every turn.
    const last = keys[39]!.pubkey, turns = [0, 1, 2].map(waiting); expect(waiting()).toHaveLength(40); expect(turns.map((turn) => turn.filter((key) => key !== last).length)).toEqual([WAITING_A_TURN, WAITING_A_TURN, 7]);
    expect(new Set(turns.flat()).size).toBe(40); expect(waiting(3)).toEqual(turns[0]);
    for (let n = 0; n < WAITING_KEYS_MAX; n++) { const key = keyNamed('flood ' + n); h.f.followHello(h.hello(key, h.claim(key))); }
    expect(waiting().filter((key) => key !== last)).toHaveLength(WAITING_KEYS_MAX);
  }, 60_000);
});

describe('the notices of a device named only in a version of the record that lost are asked for (02 §4)', () => {
  /** A version of the record that isn't in the accepted chain, in the `family` fact of one of the family's phones, and the devices it names beyond those of the last one. */
  const beside = (h: Awaited<ReturnType<typeof restored>>, version: number, keys: readonly string[], o: { by?: PersonName; family?: string } = {}): VerifiedEvent => {
    const last = JSON.parse(h.s.fx.recordEvents.at(-1)!.content) as { family_id: string; version: number; guardians: { pubkey: string }[]; children: { pubkey: string }[]; devices: Record<string, string[]> }, dad = h.people.dad.pubkey, by = h.people[o.by ?? 'mum'].pubkey;
    // A record names whoever signs it as managing, and as a guardian: Sam's own claims that, and leaves him out as a child.
    const claimed = { managing: by, ...(last.guardians.some((g) => g.pubkey === by) ? {} : { guardians: [...last.guardians, { ...last.guardians[0]!, pubkey: by }], children: last.children.filter((c) => c.pubkey !== by) }) };
    const make = (at: number) => h.s.fx.signAs(o.by ?? 'mum', { kind: 4464, created_at: at, tags: [], content: JSON.stringify({ ...last, ...claimed, ...(o.family ? { family_id: o.family } : {}), version, devices: { ...last.devices, [dad]: [...last.devices[dad]!, ...keys] } }) });
    let made = make(NOW), at = NOW; const same = h.s.fx.recordEvents.find((event) => (JSON.parse(event.content) as { version: number }).version === version);
    while (same && made.id < same.id) made = make(++at);
    return h.s.fact(o.by === 'dad' ? 'dadPhone' : 'mumPhone', o.by === 'dad' ? 'dad' : 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'edit', set: { record: made } });
  };
  const hex = (n: number): string => n.toString(16).padStart(64, '0');

  it('where a guardian signed that version, whoever manages; it makes the device nothing else', async () => {
    const h = await restored(), before = h.f.noticeAuthors(), chain = h.f.snapshot()!.records.map((record) => record.eventId), last = h.f.snapshot()!.ledger.record.version, [ours, dads, kids, others] = [hex(1), hex(2), hex(3), hex(4)] as const;
    await h.f.receive([beside(h, last, [ours]), beside(h, last, [dads], { by: 'dad' }), beside(h, last, [kids], { by: 'sam' }), beside(h, last, [others], { family: 'ab'.repeat(16) })]);
    expect(h.f.snapshot()!.records.map((record) => record.eventId)).toEqual(chain);
    expect(h.f.noticeAuthors()).toEqual([...before, ours, dads].sort()); expect(h.f.noticeAuthors(0)).toEqual(h.f.noticeAuthors());
    // Its facts aren't asked for, nobody follows it, and it is listed for nobody.
    expect(await h.added()).toEqual([]); expect(h.f.followedKeys()).toEqual([]); expect(catchUpAuthors(h.f.snapshot()!, h.devices.mumPhone.pubkey).has(ours)).toBe(false);
  });

  it('sixteen at a time with the keys of waiting hellos, those first, then the highest version; no more than 256 of both', async () => {
    const h = await restored(), before = new Set(h.f.noticeAuthors()), last = h.f.snapshot()!.ledger.record.version, of = (from: number, n: number) => Array.from({ length: n }, (_, i) => hex(from + i));
    const old = of(1000, 20), high = of(2000, 20), waiting = (turn?: number) => h.f.noticeAuthors(turn).filter((key) => !before.has(key)), followed = h.fresh.pubkey;
    await h.f.receive([beside(h, last, old), beside(h, last + 5, high)]); h.f.followHello(h.hello(h.fresh, h.self));
    expect(waiting()).toHaveLength(41); expect(waiting(0)).toEqual([followed, ...high.slice(0, WAITING_A_TURN - 1)].sort());
    expect(waiting(1)).toEqual([followed, ...high.slice(WAITING_A_TURN - 1), ...old.slice(0, 11)].sort()); expect(waiting(2)).toEqual([followed, ...old.slice(11)].sort()); expect(waiting(3)).toEqual(waiting(0));
    // The oldest version's have no room any more; the hello's key keeps its place.
    await h.f.receive([0, 1, 2, 3].map((n) => beside(h, last + 6 + n, of(3000 + n * 100, 60)))); expect(waiting()).toHaveLength(WAITING_KEYS_MAX); expect(waiting()).toContain(followed);
    expect(waiting().filter((key) => high.includes(key))).toHaveLength(15); expect(waiting().filter((key) => old.includes(key))).toEqual([]);
  });
});

describe('who is asked for and whose rows are kept are the same people (05 §6 step 3)', () => {
  it('`catchUpAuthors` names exactly the finite receive policy\'s authors, with a followed key and without', async () => {
    const h = await restored(), hello = h.hello(h.fresh, h.self), person = h.people.mum.pubkey, self = h.devices.mumPhone.pubkey;
    const same = async (byMember: [string, HelloKey][]) => expect([...catchUpAuthors(h.f.snapshot()!, self, { person, byMember: new Map(byMember), waiting: new Map() })].sort()).toEqual([...await h.asksFor() as readonly string[]].sort());
    await same([]);
    h.f.followHello(hello);
    expect(await h.asksFor()).toContain(h.fresh.pubkey);
    await same([[hello.member, hello]]);
    await h.f.receive([h.listing('sam', h.fresh)]);
    await same([[hello.member, hello]]);
  });

  it('rows of a followed key have the row caps alone, as a listed device\'s; once it isn\'t followed they fall under what every stranger shares', async () => {
    const h = await restored(), large = Array.from({ length: 40 }, (_, n) => signDeterministic({ kind: 4460, created_at: NOW + n, tags: [['v', h.s.fx.vaults.dad.tiers.family!], ['c', String(1000 + n)]], content: String(n).padEnd(262_144, 'x') }, h.fresh.secretKey));
    const kept = async () => (await h.store.parked()).filter((x) => x.author === h.fresh.pubkey).length;
    h.f.followHello(h.hello(h.fresh, h.self));
    expect(await h.fetch(large)).toBe(40);
    expect(await kept()).toBe(40);
    h.f.endHello(h.fresh.pubkey);
    await h.f.receive([h.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: 'ce'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } })]);
    expect(await kept()).toBeLessThan(33);
  });

  it('where the record already fills the limit on authors, a followed key is left out rather than stopping every read', async () => {
    const h = await restored(), hello = h.hello(h.fresh, h.self), keys = { person: h.people.mum.pubkey, byMember: new Map([[hello.member, hello]]), waiting: new Map() };
    expect([FINITE_RECEIVE_MAX_AUTHORS - 1, FINITE_RECEIVE_MAX_AUTHORS, FINITE_RECEIVE_MAX_AUTHORS + 1].map((size) => helloKeysNow(h.f.snapshot()!, keys, { size }).length)).toEqual([1, 0, 0]);
  });
});

describe('a hello that isn\'t followed: no fetch, and reads go on', () => {
  it('from outside the family, or signed by another member', async () => {
    const h = await restored(), stranger = keyNamed('stranger'), fact = h.claim(stranger), good = h.hello(stranger, fact);
    const template = buildBatchTemplate({ device: stranger.pubkey, n: 1, prev: null, range: [1, 1], factIds: [fact.id], saltHex: '6b'.repeat(16), createdAt: NOW });
    for (const hello of [{ ...good, batch: signDeterministic(template, keyNamed('outsider').secretKey) }, h.hello(stranger, fact, { signer: 'mum' }), h.hello(stranger, fact, { signer: 'sam' }), { ...h.hello(stranger, fact), member: keyNamed('nobody').pubkey }]) {
      expect(h.f.followHello(hello)).toBe(false);
      expect(await h.added()).toEqual([]);
    }
  });

  it('whose batch covers something else, or is for another device, or whose fact another key signed', async () => {
    const h = await restored(), good = h.hello(h.fresh, h.self), other = h.claim(h.later);
    for (const hello of [{ ...good, batch: h.hello(h.fresh, other).batch }, { ...good, batch: h.hello(h.later, h.self).batch }, { ...good, deviceFact: other }, h.hello(h.fresh, other)]) expect(h.f.followHello(hello)).toBe(false);
    expect(await h.added()).toEqual([]);
  });

  it('from a device that member\'s identity has removed, also when the removal comes after the hello', async () => {
    const h = await restored(), hello = h.hello(h.fresh, h.self);
    expect(h.f.followHello(hello)).toBe(true);
    // The lost phone's own removal of it doesn't count; the identity's does.
    await h.f.receive([h.s.removeByIdentity('dadPhone', h.fresh, 'dad', '0')]);
    expect(h.f.followedKeys()).toEqual([]);
    expect(await h.added()).toEqual([]);
    expect(h.f.followHello(hello)).toBe(false);
  });

  it('from a removed device once its removal opens, also when that comes after the hello; until then it is followed, and what doesn\'t open is known', async () => {
    const h = await restored(), hello = h.hello(h.fresh, h.self), removal = h.underNext(h.s.removeByIdentity(h.later, h.fresh, 'dad', '0'), h.later);
    await h.f.receive([removal]);
    expect(h.f.snapshot()!.ledger.identityCuts(h.fresh.pubkey, h.people.dad.pubkey), 'the removal can\'t be read').toEqual([]);
    expect([...h.f.snapshot()!.ledger.unopened(h.f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === h.people.dad.pubkey)!.tiers.family!)]).toEqual([h.later.pubkey]);
    expect(h.f.followHello(hello)).toBe(true);
    expect(await h.added()).toEqual([h.fresh.pubkey]);
    await h.giveKey();
    expect(h.f.snapshot()!.ledger.identityCuts(h.fresh.pubkey, h.people.dad.pubkey)).toEqual(['0']);
    expect([h.f.followedKeys(), h.f.followHello(hello), await h.added()]).toEqual([[], false, []]);
  });

  it('from a device another one has removed, though this phone can\'t tell yet whether that one may', async () => {
    const h = await restored();
    await h.f.receive([h.s.removeByDevice(h.later, h.fresh, '0')]);
    expect(h.f.snapshot()!.ledger.devices.has(h.later.pubkey)).toBe(false);
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(false);
    expect(await h.added()).toEqual([]);
  });

  it('naming a key the record lists for someone else, or a member\'s own identity', async () => {
    const h = await restored(), sams = h.devices.samPhone, ada = h.people.ada.key;
    for (const key of [sams, h.devices.mumPhone, h.devices.dadPhone, ada]) {
      expect(h.f.followHello(h.hello(key, h.claim(key)))).toBe(false);
      expect(await h.added()).toEqual([]);
    }
  });

  it('naming a key a later record lists for someone else: it is dropped by itself, and this device goes on reading', async () => {
    const h = await restored();
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(true);
    await h.f.receive([h.listing('sam', h.fresh)]);
    expect(h.f.followedKeys()).toEqual([]);
    // Now it is Sam's, by the record.
    expect(await h.added()).toEqual([h.fresh.pubkey]);
  });

  it('for a child, for this person, or for a guardian the record lists no device for', async () => {
    const h = await restored();
    for (const member of ['sam', 'mum'] as const) expect(h.f.followHello(h.hello(h.fresh, h.claim(h.fresh, member), { member }))).toBe(false);
    const none = await restored({ seed: (s) => {
      const last = JSON.parse(s.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> };
      s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...last, version: last.version + 1, devices: { ...last.devices, [s.fx.people.dad.pubkey]: [] } }) }));
    } });
    expect(none.f.snapshot()!.ledger.record.devices[none.people.dad.pubkey]).toEqual([]);
    expect(none.f.followHello(none.hello(none.fresh, none.self))).toBe(false);
    for (const x of [h, none]) expect(await x.added()).toEqual([]);
  });

  it('on a phone whose person doesn\'t manage the family', async () => {
    const h = await restored({ who: 'dad' }), key = keyNamed('mums'), fact = h.claim(key, 'mum');
    expect(h.f.followHello(h.hello(key, fact, { member: 'mum' }))).toBe(false);
    expect(await h.added()).toEqual([]);
  });

});

describe('a hello that waits for the person\'s answer, with every removal it could wait for here (02 §2)', () => {
  /** The identity's removal of `key` as a notice brings it: there is no fact of it, and nothing here binds the device that sent it. */
  const told = (h: Awaited<ReturnType<typeof restored>>, key: DeviceKey) => h.f.keepRemovals([{ event: h.s.fx.signAs('dad', { kind: 4469, created_at: NOW, tags: [['p', key.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }), from: h.fresh.pubkey }]);
  const asked = async () => {
    const h = await restored(), dad = h.people.dad.pubkey;
    expect(await told(h, h.devices.dadPhone)).toBe(true);
    expect(h.f.snapshot()!.ledger.record.devices[dad]!.every((device) => h.f.snapshot()!.ledger.identityCuts(device, dad).length > 0)).toBe(true);
    expect(h.f.snapshot()!.ledger.devices.has(h.fresh.pubkey)).toBe(false);
    return { ...h, dad };
  };

  it('its key is followed, so what the new device wrote is fetched before the answer, until the record lists it', async () => {
    const h = await asked();
    expect(await h.fetch(h.its)).toBe(0);
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(true);
    expect(await h.added()).toEqual([h.fresh.pubkey]);
    expect(await h.fetch(h.its)).toBe(h.its.length);
    expect(h.f.snapshot()!.ledger.devices.get(h.fresh.pubkey)).toMatchObject({ person: h.dad, by: null });
    await h.f.receive([h.listing('dad', h.fresh)]);
    expect(h.f.followedKeys()).toEqual([]);
  });

  it('being followed makes nothing count: what the new device wrote is stored, but binds nothing and isn\'t shown until its own proof is here', async () => {
    const h = await asked(), id = '5a'.repeat(16);
    const entry = h.s.fx.sealWith(h.fresh, 'dad', 'family', { l: '901', type: 'entry', item: id, op: 'create', set: { date: '2026-12-25', mode: 'write', text: 'from the new device' } } as never, 90);
    const shown = (): number => [...h.f.snapshot()!.model.items.values()].filter((item) => item.item === id && item.result.state).length;
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(true);
    expect(await h.fetch([entry])).toBe(1);
    expect([h.f.snapshot()!.ledger.devices.has(h.fresh.pubkey), shown()]).toEqual([false, 0]);
    expect(await h.fetch(h.its)).toBe(h.its.length);
    expect([h.f.snapshot()!.ledger.devices.has(h.fresh.pubkey), shown()]).toEqual([true, 1]);
  });

  it('a no ends it, and nothing but the hello itself brings it back', async () => {
    const h = await asked(), hello = h.hello(h.fresh, h.self);
    expect(h.f.followHello(hello)).toBe(true);
    h.f.endHello(h.fresh.pubkey);
    expect([h.f.followedKeys(), await h.added(), h.f.noticeAuthors().includes(h.fresh.pubkey)]).toEqual([[], [], false]);
  });

  it('never a removed device\'s, though only a notice says that it was removed, before the hello or after', async () => {
    const before = await asked(), after = await asked(), hello = (h: typeof before) => h.hello(h.fresh, h.self);
    expect(await told(before, before.fresh)).toBe(true);
    expect(before.f.followHello(hello(before))).toBe(false);
    expect(after.f.followHello(hello(after))).toBe(true);
    expect(await told(after, after.fresh)).toBe(true);
    for (const h of [before, after]) expect([h.f.followedKeys(), await h.added()]).toEqual([[], []]);
  });

  it('nor where a later record lists no device for that person any more', async () => {
    const h = await asked();
    expect(h.f.followHello(h.hello(h.fresh, h.self))).toBe(true);
    await h.f.receive([h.record((last) => ({ devices: { ...(last['devices'] as Record<string, string[]>), [h.dad]: [] } }))]);
    expect(h.f.snapshot()!.ledger.record.devices[h.dad]).toEqual([]);
    expect([h.f.followedKeys(), await h.added()]).toEqual([[], []]);
  });

  it('one key at a time for a member, and no more than 256 kept in mind, however many hellos ask', async () => {
    const h = await asked(), before = new Set(h.f.noticeAuthors());
    for (let n = 0; n < WAITING_KEYS_MAX + 8; n++) { const key = keyNamed('asks ' + n); h.f.followHello(h.hello(key, h.claim(key), { at: 1_700_000_000 + n })); }
    const last = keyNamed(`asks ${WAITING_KEYS_MAX + 7}`).pubkey;
    expect([h.f.followedKeys().map(({ device }) => device), await h.added()]).toEqual([[last], [last]]);
    expect(h.f.noticeAuthors().filter((key) => !before.has(key))).toHaveLength(WAITING_KEYS_MAX);
  }, 60_000);
});

describe('many hellos', () => {
  it('one key at a time for a member: the one the identity signed last, whatever order they come in, and they never take turns', async () => {
    const h = await restored(), many = Array.from({ length: 40 }, (_, n) => { const key = keyNamed(`many ${n}`); return h.hello(key, h.claim(key), { at: 1_700_000_000 + (n * 7) % 40 }); });
    const last = many.reduce((a, b) => (a.batch.created_at > b.batch.created_at ? a : b));
    for (const hello of many) { h.f.followHello(hello); expect((await h.added()).length).toBe(1); }
    expect(await h.added()).toEqual([last.device]);
    for (const hello of many) expect(h.f.followHello(hello)).toBe(false);
    expect(h.f.followedKeys().map((x) => x.device)).toEqual([last.device]);
  });

  it('two signed in the same second: the same one wins either way round', async () => {
    const h = await restored(), pair = [h.fresh, h.later].map((key) => h.hello(key, h.claim(key))), first = pair.reduce((a, b) => (a.batch.id > b.batch.id ? a : b));
    for (const hello of pair) h.f.followHello(hello);
    expect(h.f.followedKeys().map((x) => x.device)).toEqual([first.device]);
    const again = await restored();
    for (const hello of [...pair].reverse()) again.f.followHello(hello);
    expect(again.f.followedKeys().map((x) => x.device)).toEqual([first.device]);
  });

  it('one that ends leaves its place to an earlier one, and a hello that has ended is asked for no longer', async () => {
    const h = await restored(), earlier = h.hello(h.fresh, h.self), newer = h.hello(h.later, h.claim(h.later), { at: 1_700_000_500 });
    expect(h.f.followHello(newer)).toBe(true);
    expect(h.f.followHello(earlier)).toBe(false);
    h.f.endHello(h.fresh.pubkey);
    expect(await h.added()).toEqual([h.later.pubkey]);
    h.f.endHello(h.later.pubkey);
    expect(await h.added()).toEqual([]);
    expect(h.f.followHello(earlier)).toBe(true);
    expect(await h.added()).toEqual([h.fresh.pubkey]);
  });
});
