import { sha256 } from '@noble/hashes/sha2.js';
import { sealedMeta } from '../../../test/sealed-meta';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import {
  type Clock,
  epochId,
  type EventRow,
  type FamilyRecord,
  type Fathom,
  fromHex,
  inProcessLocks,
  type KeyStore,
  memoryKeyStore,
  memoryStore,
  META,
  openFathom,
  readFactTags,
  rootFingerprint,
  rootKeyName,
  sealFact,
  type Store,
  storeEpochKey,
  tierKey,
  toHex,
  type VerifiedEvent,
  wireJson,
} from '../core';
import { insecureSeededRng } from '../core/ports';
import { openIdbStore } from '../platform/idb/idb-store';
import { openDeviceDb } from '../platform/browser/device-db';
import { replayKey, type DeviceDb } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import { CHUNK_BYTES, exchangeStats, prune, publishOwn, pruneBarrier, replayState, replayTo, startExchange, takeFor, watchErasure } from './exchange';
import { createProfile, type ProfileRow, removeProfile } from './profiles';
import { readership } from './readership';

// Spec 16 row "Profiles on one device" (05 §4): a guardian (Mum) and two children (Sam, Ada) on one tablet, each with
// its own database and key store, passing facts and blobs through the device exchange. Run on both backends.

const NOW = 1_800_000_000;
const DAY = 86_400;
const item = (n: number): string => n.toString(16).padStart(32, '0');
const hashOf = (b: Uint8Array): string => toHex(sha256(b));
/** The `v` tag of a kind-4460 wire event, null for anything else. */
const tierOfWire = (wire: string): string | null => {
  const o = JSON.parse(wire) as { kind: number; tags: string[][] };
  return o.kind === 4460 ? (o.tags.find((t) => t[0] === 'v')?.[1] ?? null) : null;
};

type Name = 'mum' | 'dad' | 'sam' | 'ada';
const DEVICE = { mum: 'mumPhone', dad: 'dadPhone', sam: 'tabletSam', ada: 'tabletAda' } as const;

interface Prof {
  name: Name;
  row: ProfileRow;
  store: Store;
  keyStore: KeyStore;
  fathom: Fathom;
}

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const tags = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored, storedAt: 0 };
};

function makeWorld(backend: 'memory' | 'idb', opts: { offline?: boolean; seed?: (s: ReturnType<typeof scenario>) => { base: VerifiedEvent[]; mumExtra?: VerifiedEvent[]; mumAuthored?: Set<string> } } = {}) {
  const s = scenario({}, { offline: opts.offline });
  s.standardFamily();
  const seeded = opts.seed ? opts.seed(s) : { base: [...s.events] };
  const factory = new IDBFactory();
  const clock = { now: NOW, nowSeconds(): number { return this.now; } } satisfies Clock & { now: number };
  const locks = inProcessLocks();
  const rng = insecureSeededRng('exchange-test');
  const people = s.fx.people;
  let db: DeviceDb;
  const profs = {} as Record<Name, Prof>;

  async function newStore(name: Name): Promise<Store> {
    return backend === 'memory' ? memoryStore() : openIdbStore({ factory, devicePubkey: s.fx.devices[DEVICE[name]].pubkey });
  }
  async function keysFor(name: Name): Promise<KeyStore> {
    const ks = memoryKeyStore();
    if (name === 'mum') {
      for (const v of Object.values(s.fx.vaults)) await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
      return ks;
    }
    if (name === 'dad') {
      for (const owner of ['dad', 'sam', 'ada'] as const) {
        const v = s.fx.vaults[owner];
        await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
      }
      const { root, tiers } = s.fx.vaults.mum;
      const epoch = epochId(1, root);
      await storeEpochKey(ks, tiers.family!, epoch, tierKey(root, epoch, tiers.family!));
      return ks;
    }
    // spec 15 §3: a child's profile holds the epoch keys of its own tier and each guardian's family tier, never a root.
    for (const [owner, tier] of [[name, 'own'], ['mum', 'family'], ['dad', 'family']] as const) {
      const v = s.fx.vaults[owner];
      const epoch = epochId(1, v.root);
      await storeEpochKey(ks, v.tiers[tier]!, epoch, tierKey(v.root, epoch, v.tiers[tier]!));
    }
    return ks;
  }
  const open = (p: { store: Store; keyStore: KeyStore }, name: Name): Promise<Fathom> =>
    openFathom({ store: p.store, keyStore: p.keyStore, locks, clock, rng, device: s.fx.devices[DEVICE[name]], person: people[name].pubkey, signer: null, localProfiles: () => db.profiles() });

  async function addProfile(name: Name, role: 'guardian' | 'child'): Promise<Prof> {
    const store = await newStore(name);
    // spec 05 §4 / L4: a profile starts with what its person reads and nothing else, so "holds nothing of a sibling" can be asserted over its whole store.
    const events = name === 'mum' ? [...seeded.base, ...(seeded.mumExtra ?? [])] : seeded.base.filter((e) => readership(s.fx.record, people[name].pubkey, readFactTags(e)!.tierId) === 'reads');
    const keyStore = await keysFor(name);
    await store.commit({
      events: { put: events.map((e) => rowOf(e, name === 'mum' && (seeded.mumAuthored?.has(e.id) ?? false))) },
      meta: await sealedMeta(keyStore, { [META.anchor]: people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
    });
    const row = await createProfile(db, { rng, clock }, { person: people[name].pubkey, device: s.fx.devices[DEVICE[name]].pubkey, role, name: name, colour: 'blue', familyId: s.fx.familyId });
    const p: Prof = { name, row, store, keyStore, fathom: await open({ store, keyStore }, name) };
    profs[name] = p;
    return p;
  }

  async function init(): Promise<void> {
    db = backend === 'memory' ? memoryDeviceDb() : await openDeviceDb({ factory, keyRange: IDBKeyRange });
  }

  const save = async (p: Prof, tier: 'own' | 'family' | 'private', n: number, extra: Record<string, unknown> = {}): Promise<VerifiedEvent> => {
    const owner = tier === 'own' ? p.name : 'mum';
    const r = await p.fathom.save({ vaultOwner: people[owner].pubkey, tierName: tier, content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `${p.name} ${n}`, ...extra } } });
    if (!r.ok) throw new Error(`save refused: ${r.reason} ${r.detail ?? ''}`);
    return r.event;
  };
  const held = async (p: Prof): Promise<Set<string>> => new Set((await p.store.events()).map((e) => e.id));
  /** Every tier id of every event the profile's whole store holds, accepted or parked. */
  const tiersHeld = async (p: Prof): Promise<string[]> => {
    const { events, parked } = await p.store.readAll();
    return [...events, ...parked].map((r) => tierOfWire(r.wire)).filter((t): t is string => t !== null);
  };
  /** A Fathom that records the tier of every event, and every blob hash, it is handed (what the exchange delivered). */
  const recording = (p: Prof): { fathom: Fathom; got: { tiers: string[]; blobs: string[] } } => {
    const got = { tiers: [] as string[], blobs: [] as string[] };
    const fathom = {
      ...p.fathom,
      writable: p.fathom.writable,
      receiveBlobs: (b: Parameters<Fathom['receiveBlobs']>[0]) => (got.blobs.push(...b.map((x) => x.sha256)), p.fathom.receiveBlobs(b)),
      receive: (raws: unknown[]) => {
        for (const r of raws) got.tiers.push(tierOfWire(JSON.stringify(r)) ?? 'not-a-fact');
        return p.fathom.receive(raws);
      },
    } as Fathom;
    return { fathom, got };
  };
  const photo = (bytes: Uint8Array) => ({ media: [{ media_id: 'ab'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hashOf(bytes), key: '11'.repeat(32) }] });
  const withBlob = (p: Prof, bytes: Uint8Array) => p.store.commit({ blobs: { put: [{ sha256: hashOf(bytes), bytes, servers: {} }] } });

  return { s, clock, locks, rng, open, addProfile, init, save, held, tiersHeld, recording, photo, withBlob, profs, get db() { return db; }, factory };
}

describe.each(['memory', 'idb'] as const)('profiles on one device (%s)', (backend) => {
  async function family() {
    const w = makeWorld(backend);
    await w.init();
    const mum = await w.addProfile('mum', 'guardian');
    const sam = await w.addProfile('sam', 'child');
    const ada = await w.addProfile('ada', 'child');
    const all = [mum, sam, ada];
    const publishAll = async () => void (await Promise.all(all.map((p) => publishOwn(w.db, p.row, p.fathom, p.store))));
    const takeAll = async () => void (await Promise.all(all.map((p) => takeFor(w.db, p.row, p.fathom))));
    return { w, mum, sam, ada, all, publishAll, takeAll };
  }

  it('files a child concern on the shared device in each addressed guardian profile, once across retries', async () => {
    const w = makeWorld(backend, { offline: true, seed(s) {
      s.fact('mumPhone', 'sam', 'own', { type: 'child.policy', op: 'create', item: item(70), set: {
        ai_enabled: true, model_log_turn: { primary: { connection: item(71), kind: 'device', provider: 'llama-cpp',
          endpoint: 'https://localhost:8080/v1', model: 'fixture', via: 'direct' } },
      } });
      return { base: [...s.events] };
    } });
    await w.init();
    const mum = await w.addProfile('mum', 'guardian');
    const dad = await w.addProfile('dad', 'guardian');
    const sam = await w.addProfile('sam', 'child');
    const ada = await w.addProfile('ada', 'child');
    try {
      const entry = item(78), note = 'Ask about the broken kite.';
      const concern = await sam.fathom.prepareJournalConcern({ entry, note });
      if (!concern) throw Error('Missing encrypted draft');
      expect(concern.packet).not.toContain(note);
      const saved = await sam.fathom.saveMany([{ vaultOwner: sam.row.person, tierName: 'own',
        content: { type: 'entry', op: 'create', item: entry, set: { mode: 'guided_ai', date: '2026-11-30', text: 'My kite' } },
      }], { concern });
      expect(saved.ok).toBe(true);
      // Both the encrypted entry and its local delivery must survive a close before the exchange runs.
      await sam.fathom.close();
      sam.fathom = await w.open(sam, 'sam');
      await publishOwn(w.db, sam.row, sam.fathom, sam.store);
      const rows = await w.db.after(0, 100, CHUNK_BYTES);
      const local = rows.filter(r => r.kind === 'event' && r.to !== undefined);
      expect(local.map(r => r.to).sort()).toEqual([mum.row.id, dad.row.id].sort());
      expect(JSON.stringify(rows)).not.toContain(note);
      for (const [recipient, other] of [[mum, dad], [dad, mum]] as const) {
        const delivery = local.find(r => r.to === recipient.row.id);
        if (!delivery || delivery.kind !== 'event') throw Error('Missing local delivery');
        expect(await ada.fathom.acceptLocalConcern(delivery.id, delivery.wire)).toBe('discard');
        expect(await other.fathom.acceptLocalConcern(delivery.id, delivery.wire)).toBe('discard');
        expect(await recipient.fathom.acceptLocalConcern(delivery.id, delivery.wire)).toBe('pending');
        expect(await recipient.fathom.acceptLocalConcern('0'.repeat(64), delivery.wire)).toBe('discard');
        expect((await takeFor(w.db, recipient.row, recipient.fathom)).complete).toBe(true);
        const markers = [...recipient.fathom.snapshot()!.model.items.values()].filter(it => it.type === 'entry.concern');
        expect(markers).toHaveLength(1);
        expect(markers[0]).toMatchObject({
          vaultOwner: sam.row.person, item: entry, result: { state: { fields: { note, entry } } },
        });
        const count = (await recipient.store.events()).length;
        expect(await recipient.fathom.acceptLocalConcern(delivery.id, delivery.wire)).toBe('settled');
        expect((await recipient.store.events()).length).toBe(count);
      }
      const envelopeIds = new Set(local.map(row => row.id));
      for (const profile of [mum, dad, sam, ada]) {
        const rows = await profile.store.readAll();
        expect(rows.events.some(row => envelopeIds.has(row.id))).toBe(false);
        expect(rows.outbox.some(row => envelopeIds.has(row.ref))).toBe(false);
        expect(JSON.stringify(rows.events)).not.toContain(note);
      }
    } finally {
      for (const p of [mum, dad, sam, ada]) await p.fathom.close();
    }
  });

  it('routes an event to every profile whose person reads its tier, and to no other (spec 05 §4, 04 §1)', async () => {
    const { w, mum, sam, ada, publishAll } = await family();
    const samOwn = await w.save(sam, 'own', 1);
    const adaOwn = await w.save(ada, 'own', 2);
    const mumFamily = await w.save(mum, 'family', 3);
    const mumPrivate = await w.save(mum, 'private', 4);
    await publishAll();
    // What the exchange hands each child is recorded, so "nothing of a sibling is delivered" is checked at the pipeline's door too.
    const samIn = w.recording(sam);
    const adaIn = w.recording(ada);
    await Promise.all([takeFor(w.db, mum.row, mum.fathom), takeFor(w.db, sam.row, samIn.fathom), takeFor(w.db, ada.row, adaIn.fathom)]);

    const [m, s, a] = await Promise.all([w.held(mum), w.held(sam), w.held(ada)]);
    // Mum reads both children's own tiers and her own tiers; Sam reads his own and Mum's family; Ada the same for hers.
    expect([samOwn, adaOwn, mumFamily, mumPrivate].map((e) => m.has(e.id))).toEqual([true, true, true, true]);
    expect([samOwn, adaOwn, mumFamily, mumPrivate].map((e) => s.has(e.id))).toEqual([true, false, true, false]);
    expect([samOwn, adaOwn, mumFamily, mumPrivate].map((e) => a.has(e.id))).toEqual([false, true, true, false]);
    // L4: each child's WHOLE store (events and parked), which started with only what that child reads, holds only tiers its person reads...
    const rec = w.s.fx.record;
    for (const p of [sam, ada]) for (const tier of await w.tiersHeld(p)) expect(readership(rec, p.row.person, tier)).toBe('reads');
    // ...and, since Sam's store began with his own tier, Ada's holds none of Sam's tiers and Sam's none of Ada's.
    const tiersOf = (n: 'sam' | 'ada') => Object.values(w.s.fx.vaults[n].tiers);
    expect((await w.tiersHeld(ada)).filter((t) => tiersOf('sam').includes(t))).toEqual([]);
    expect((await w.tiersHeld(sam)).filter((t) => tiersOf('ada').includes(t))).toEqual([]);
    // The pipeline was never handed a sibling's or a private tier either.
    for (const [p, got] of [[sam, samIn.got], [ada, adaIn.got]] as const) for (const tier of got.tiers) expect(readership(rec, p.row.person, tier)).toBe('reads');
    // The received fact is the signed event byte for byte (spec 05 §4 wire form).
    expect((await mum.store.events()).find((e) => e.id === samOwn.id)!.wire).toBe(wireJson(samOwn));
    // Mum's profile now folds Sam's entry.
    expect([...mum.fathom.snapshot()!.model.items.values()].some((i) => i.vaultOwner === w.s.fx.people.sam.pubkey && i.type === 'entry')).toBe(true);
    // Own facts are not appended back to the author, and each profile advanced to the head.
    const head = await w.db.head();
    expect((await w.db.profiles()).map((p) => p.cursor)).toEqual([head, head, head]);
    expect(await w.db.held(sam.row.id)).toEqual([]);
  });

  it('holds audience ciphertext outside child profiles until their exact epoch arrives, and retries without a record change', async () => {
    const { w, mum, sam, ada } = await family();
    const tier = 'a9'.repeat(16);
    const raw = JSON.parse(w.s.fx.recordEvent.content);
    const next = w.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...raw, version: raw.version + 1,
      vaults: raw.vaults.map((v: { pubkey: string; tiers: Record<string, string> }) => v.pubkey === mum.row.person ? { ...v, tiers: { ...v.tiers, [`a:${tier}`]: tier } } : v),
    }) });
    const records = [...w.s.fx.recordEvents, next];
    for (const p of [mum, sam, ada]) await p.fathom.setFamily({ anchor: mum.row.person, familyId: w.s.fx.familyId, records });
    const recordId = sam.fathom.snapshot()!.records.at(-1)!.eventId;
    const root = w.s.fx.vaults.mum.root;
    const firstEpoch = epochId(1, root);
    const secondEpoch = epochId(2, root);
    const saved = await mum.fathom.save({ vaultOwner: mum.row.person, tierName: 'audience', tierId: tier, content: { type: 'cal.event', item: item(710), op: 'create', set: {
      summary: 'Only selected children', start: { date: '2026-10-15' }, status: 'confirmed', audience: tier, participants: [ada.row.person],
    } } });
    if (!saved.ok) throw new Error(saved.detail);
    await publishOwn(w.db, mum.row, mum.fathom, mum.store);
    const before = w.recording(sam); const sibling = w.recording(ada);
    await takeFor(w.db, sam.row, before.fathom); await takeFor(w.db, ada.row, sibling.fathom);
    expect(before.got.tiers).not.toContain(tier);
    expect(sibling.got.tiers).not.toContain(tier);
    expect((await sam.store.readAll()).parked.some((r) => r.id === saved.event.id)).toBe(false);
    expect((await w.held(sam)).has(saved.event.id)).toBe(false);
    expect(await w.db.held(sam.row.id)).not.toEqual([]);

    await storeEpochKey(sam.keyStore, tier, firstEpoch, tierKey(root, firstEpoch, tier));
    expect(sam.fathom.canReadEpoch(tier, firstEpoch)).toBe(false);
    await takeFor(w.db, sam.row, sam.fathom);
    expect((await w.held(sam)).has(saved.event.id)).toBe(false);
    await sam.fathom.refreshKeys();
    const after = w.recording(sam);
    await takeFor(w.db, sam.row, after.fathom);
    expect(after.got.tiers).toContain(tier);
    expect((await w.held(sam)).has(saved.event.id)).toBe(true);
    expect(sam.fathom.snapshot()!.records.at(-1)!.eventId).toBe(recordId);
    expect(await w.db.held(sam.row.id)).toEqual([]);

    const nextCounter = Math.max(...(await mum.store.events()).map((row) => row.author === mum.row.device ? row.c ?? 0 : 0)) + 1;
    const future = sealFact({ key: w.s.fx.devices.mumPhone, tierId: tier, epochId: secondEpoch, tierKey: tierKey(root, secondEpoch, tier), counter: nextCounter, createdAt: NOW, rng: w.rng,
      content: { v: 1, l: '1000', type: 'cal.event', item: item(711), op: 'create', set: { summary: 'Future epoch', start: { date: '2026-10-16' }, status: 'confirmed', audience: tier } },
    });
    // The unsigned mailbox labels deliberately have no membership/epoch claim.
    await w.db.append([{ kind: 'event', id: future.id, wire: wireJson(future), tier, by: mum.row.id }]);
    const oldOnly = w.recording(sam);
    await takeFor(w.db, sam.row, oldOnly.fathom);
    expect(oldOnly.got.tiers).not.toContain(tier);
    expect((await w.held(sam)).has(future.id)).toBe(false);
    await storeEpochKey(sam.keyStore, tier, secondEpoch, tierKey(root, secondEpoch, tier));
    await sam.fathom.refreshKeys();
    await takeFor(w.db, sam.row, sam.fathom);
    expect((await w.held(sam)).has(future.id)).toBe(true);
    await takeFor(w.db, ada.row, ada.fathom);
    expect((await w.held(ada)).has(saved.event.id)).toBe(false);
    expect((await w.held(ada)).has(future.id)).toBe(false);

    // Even a source guardian possessing every root cannot authorize a replay as a child.
    await replayTo(w.db, { target: ada.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store, targetAccess: mum.fathom, force: true });
    const wrongAccess = w.recording(ada);
    await takeFor(w.db, ada.row, wrongAccess.fathom);
    expect(wrongAccess.got.tiers).not.toContain(tier);
    // A new grant must start before an interrupted old replay's cursor, too.
    await w.db.putSetting(replayKey(sam.row.id), JSON.stringify({ state: 'running', source: mum.row.id, after: { at: Number.MAX_SAFE_INTEGER, id: 'ff'.repeat(32) }, events: 0, blobs: 0 }));
    const fresh = await replayTo(w.db, { target: sam.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store, targetAccess: sam.fathom, force: true });
    expect(fresh.events).toBeGreaterThan(0);
    expect(fresh.resumed).not.toBe(true);
    const ctl = new AbortController();
    const beforeAbort = await w.db.head();
    await expect(replayTo(w.db, { target: sam.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: { ...mum.store, readAll: async () => { const rows = await mum.store.readAll(); ctl.abort(); return rows; } }, targetAccess: sam.fathom, force: true, signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await w.db.head()).toBe(beforeAbort);
    for (const p of [mum, sam, ada]) await p.fathom.close();
  });

  it('never exchanges a gift wrap, or anything but a kind-4460 fact (spec 05 §4)', async () => {
    const { w, mum, sam, publishAll, takeAll } = await family();
    const tier = w.s.fx.vaults.mum.tiers.family!;
    // An authored gift wrap with a counter and a tier, so only its kind keeps it out.
    await mum.store.commit({ events: { put: [{ id: 'f'.repeat(64), wire: '{}', kind: 1059, author: w.s.fx.devices.mumPhone.pubkey, v: tier, c: 900, authored: true, storedAt: 0 }] } });
    const fact = await w.save(mum, 'family', 1);
    await publishAll();
    const rows = await w.db.after(0);
    expect(rows.map((r) => r.id)).toEqual([fact.id]);
    await takeAll();
    expect((await w.held(sam)).has('f'.repeat(64))).toBe(false);
  });

  it('puts blobs before the events that cite them, in the event\'s tier, and hands them over first (spec 05 §5)', async () => {
    const { w, mum, sam, ada, publishAll } = await family();
    const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6);
    await w.withBlob(sam, bytes);
    const entry = await w.save(sam, 'own', 1, w.photo(bytes));
    await publishAll();
    const rows = await w.db.after(0);
    expect(rows.map((r) => [r.kind, r.id])).toEqual([['blob', hashOf(bytes)], ['event', entry.id]]);
    expect(rows[0]!.tier).toBe(w.s.fx.vaults.sam.tiers.own);

    const calls: string[] = [];
    const spy = {
      ...mum.fathom,
      writable: mum.fathom.writable,
      receiveBlobs: (b: Parameters<Fathom['receiveBlobs']>[0]) => (calls.push('blobs'), mum.fathom.receiveBlobs(b)),
      receive: (r: unknown[]) => (calls.push('events'), mum.fathom.receive(r)),
    } as Fathom;
    expect(await takeFor(w.db, mum.row, spy)).toMatchObject({ events: 1, blobs: 1, complete: true });
    expect(calls).toEqual(['blobs', 'events']);
    expect(await mum.fathom.blob(hashOf(bytes))).toEqual(bytes);

    // Ada reads neither: no ciphertext of Sam's, event or blob, reaches her store (spec 16).
    await takeFor(w.db, ada.row, ada.fathom);
    expect(await ada.store.blobHashes()).toEqual([]);
    expect((await w.held(ada)).has(entry.id)).toBe(false);
    expect(await w.db.profile(ada.row.id)).toMatchObject({ cursor: await w.db.head() });
  });

  it('sends a family-tier blob to both children and not a private one (spec 04 §1)', async () => {
    const { w, mum, sam, ada, publishAll, takeAll } = await family();
    const fam = Uint8Array.of(9, 9, 9);
    const priv = Uint8Array.of(8, 8, 8);
    await w.withBlob(mum, fam);
    await w.withBlob(mum, priv);
    await w.save(mum, 'family', 1, w.photo(fam));
    await w.save(mum, 'private', 2, w.photo(priv));
    await publishAll();
    await takeAll();
    expect(await sam.store.blobHashes()).toEqual([hashOf(fam)]);
    expect(await ada.store.blobHashes()).toEqual([hashOf(fam)]);
    expect((await mum.store.blobHashes()).sort()).toEqual([hashOf(fam), hashOf(priv)].sort());
  });

  it('prunes a row only once every profile has passed it (spec 05 §4)', async () => {
    const { w, mum, sam, ada, publishAll } = await family();
    await w.save(mum, 'family', 1);
    await publishAll();
    const head = await w.db.head();
    expect(await prune(w.db)).toBe(0);
    await takeFor(w.db, mum.row, mum.fathom);
    await takeFor(w.db, sam.row, sam.fathom);
    expect(await prune(w.db)).toBe(0); // Ada has not looked yet
    expect((await w.db.after(0)).length).toBe(head);
    await takeFor(w.db, ada.row, ada.fathom);
    expect(await prune(w.db)).toBe(head);
    expect(await w.db.after(0)).toEqual([]);
    expect(await prune(w.db)).toBe(0);
  });

  it('a profile that never opens again holds the rows back until it is removed from the registry (spec 05 §4)', async () => {
    const { w, mum, sam, ada, publishAll } = await family();
    await w.save(mum, 'family', 1);
    await publishAll();
    await takeFor(w.db, mum.row, mum.fathom);
    await takeFor(w.db, sam.row, sam.fathom);
    for (let i = 2; i < 5; i++) {
      await w.save(mum, 'family', i);
      await publishOwn(w.db, mum.row, mum.fathom, mum.store);
      await takeFor(w.db, sam.row, sam.fathom);
      await takeFor(w.db, mum.row, mum.fathom);
      await prune(w.db);
    }
    expect((await w.db.after(0)).length).toBe(4); // the exchange grows while Ada is registered and silent
    await removeProfile(w.db, ada.row.id);
    expect(await prune(w.db)).toBe(4);
  });

  it('removing a profile also deletes its held-judged mark and its replay marker, and no one else\'s (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const a = await db.addProfile({ id: 'a-p', person: 'a'.repeat(64), device: 'd'.repeat(64), role: 'child', name: 'Ada', colour: 'blue', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
    const b = await db.addProfile({ id: 'b-p', person: 'b'.repeat(64), device: 'd'.repeat(64), role: 'child', name: 'Bo', colour: 'blue', lock: 'none', lockRequired: false, setup: null, createdAt: 2 });
    for (const id of [a.id, b.id]) {
      await db.putSetting(`held-judged:${id}`, 'ee'.repeat(32));
      await db.putSetting(`replay:${id}`, JSON.stringify({ state: 'running', source: 'mum-p', events: 1, blobs: 0 }));
    }
    await removeProfile(db, a.id);
    expect(await replayState(db, a.id)).toBeNull();
    expect(await db.setting(`held-judged:${a.id}`)).toBeNull();
    expect(await replayState(db, b.id)).not.toBeNull();
    expect(await db.setting(`held-judged:${b.id}`)).not.toBeNull();
  });

  it('deletes the rows of an id its profile erases, while running, and keeps the other key space (spec 05 §7)', async () => {
    const made = {} as { tomb: VerifiedEvent; create: VerifiedEvent; bytes: Uint8Array };
    const w = makeWorld(backend, {
      seed: (s) => {
        const base = [...s.events];
        made.bytes = Uint8Array.of(5, 4, 3, 2);
        made.create = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: item(7), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'with a photo', media: [{ media_id: 'ab'.repeat(16), type: 'photo', mime: 'image/jpeg', size: made.bytes.length, sha256: hashOf(made.bytes), key: '11'.repeat(32) }] } });
        made.tomb = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: item(7), op: 'tombstone' });
        const batch = s.batch('mumPhone');
        return { base, mumExtra: [made.create, batch], mumAuthored: new Set([made.create.id]) };
      },
    });
    await w.init();
    const mum = await w.addProfile('mum', 'guardian');
    const sam = await w.addProfile('sam', 'child');
    await w.withBlob(mum, made.bytes);
    await publishOwn(w.db, mum.row, mum.fathom, mum.store);
    const hash = hashOf(made.bytes);
    expect((await w.db.after(0)).map((r) => [r.kind, r.id])).toEqual([['blob', hash], ['event', made.create.id]]);
    // An unrelated row that happens to share the blob's hash as its id, in the other key space.
    await w.db.append([{ kind: 'event', id: hash, wire: '{}', tier: 'x', by: 'nobody' }]);

    const off = watchErasure(w.db, mum.fathom);
    await mum.fathom.receive([JSON.parse(wireJson(made.tomb))]);
    w.clock.now = NOW + 7 * DAY;
    await w.save(mum, 'family', 8); // a save runs the settle that erases
    off();
    expect((await w.db.after(0)).map((r) => [r.kind, r.id])).toEqual([['event', hash]]);
    expect(await sam.store.blobHashes()).toEqual([]);
  });

  it('on open, drops the rows its barrier names, event rows by event id and blob rows by hash, never across (spec 05 §4, §7)', async () => {
    const { w, mum } = await family();
    const hash = 'cd'.repeat(32);
    const evId = 'ef'.repeat(32);
    await mum.store.commit({
      deleted: {
        put: [
          { id: evId, type: 'event', author: null, c: null, at: 1 },
          { id: hash, type: 'blob', author: null, c: null, at: 1 },
        ],
      },
    });
    await w.db.append([
      { kind: 'event', id: evId, wire: '{}', tier: 't', by: 'x' },
      { kind: 'blob', id: evId, bytes: Uint8Array.of(1), tier: 't', by: 'x' }, // a blob whose hash equals a barred event id
      { kind: 'blob', id: hash, bytes: Uint8Array.of(1), tier: 't', by: 'x' },
      { kind: 'event', id: hash, wire: '{}', tier: 't', by: 'x' }, // an event whose id equals a barred blob hash
      { kind: 'event', id: 'keep', wire: '{}', tier: 't', by: 'x' },
    ]);
    expect(await pruneBarrier(w.db, mum.store)).toBe(2);
    expect((await w.db.after(0)).map((r) => [r.kind, r.id])).toEqual([['blob', evId], ['event', hash], ['event', 'keep']]);
  });

  it('recovers a crash between the commit and the append on the next open, through `published` (spec 05 §4)', async () => {
    const { w, mum, sam } = await family();
    const a = await w.save(sam, 'own', 1);
    const b = await w.save(sam, 'own', 2);
    // The profile's own commit is durable; the process dies before anything reaches the exchange.
    expect(await w.db.head()).toBe(0);
    expect((await w.db.profile(sam.row.id))!.published).toBe(0);
    await sam.fathom.close();

    const reopened = await w.open(sam, 'sam');
    const run = startExchange(w.db, sam.row, reopened, sam.store);
    await run.settled();
    expect((await w.db.after(0)).map((r) => r.id)).toEqual([a.id, b.id]);
    expect((await w.db.profile(sam.row.id))!.published).toBe(readFactTags(b)!.counter);
    await run.stop();
    await reopened.close();

    // Another reopen finds nothing missed: no duplicates.
    const again = await w.open(sam, 'sam');
    const run2 = startExchange(w.db, sam.row, again, sam.store);
    await run2.settled();
    expect((await w.db.after(0)).length).toBe(2);
    await run2.stop();
    await again.close();
    // And Mum, opening later, takes both.
    expect((await takeFor(w.db, mum.row, mum.fathom)).events).toBe(2);
  });

  it('appends a range once when two publishes race (spec 05 §4)', async () => {
    const { w, sam } = await family();
    await w.save(sam, 'own', 1);
    await w.save(sam, 'own', 2);
    await Promise.all([publishOwn(w.db, sam.row, sam.fathom, sam.store), publishOwn(w.db, sam.row, sam.fathom, sam.store)]);
    expect((await w.db.after(0)).length).toBe(2);
  });

  it('does nothing from a read-only session (another tab holds the writer lock) (spec 05 §4)', async () => {
    const { w, sam } = await family();
    await w.save(sam, 'own', 1);
    const second = await w.open(sam, 'sam'); // the first session still holds the lock
    expect(second.writable).toBe(false);
    expect(await publishOwn(w.db, sam.row, second, sam.store)).toMatchObject({ appended: 0, skipped: 'read-only' });
    expect(await takeFor(w.db, sam.row, second)).toMatchObject({ complete: false });
    expect(await w.db.head()).toBe(0);
    await second.close();
  });

  it('runs end to end: a save in one profile reaches the others through onAppend, with no manual step', async () => {
    const { w, mum, sam, ada } = await family();
    const runs = [mum, sam, ada].map((p) => startExchange(w.db, p.row, p.fathom, p.store, (e) => { throw e; }));
    const entry = await w.save(sam, 'own', 1);
    await vi.waitFor(async () => expect((await w.held(mum)).has(entry.id)).toBe(true));
    await Promise.all(runs.map((r) => r.settled()));
    expect((await w.held(ada)).has(entry.id)).toBe(false);
    // Everyone has passed everything, so the exchange empties itself.
    await vi.waitFor(async () => expect(await w.db.after(0)).toEqual([]));
    for (const r of runs) await r.stop();
  });

  it('seeds a new profile by replay from a guardian: what it reads, parked facts included, blobs first, nothing else (spec 05 §4)', async () => {
    const w = makeWorld(backend);
    await w.init();
    const mum = await w.addProfile('mum', 'guardian');
    const sam = await w.addProfile('sam', 'child');
    const fam = Uint8Array.of(7, 7, 7);
    await w.withBlob(mum, fam);
    const mumFam = await w.save(mum, 'family', 1, w.photo(fam));
    const mumPriv = await w.save(mum, 'private', 2);
    const samOwn = await w.save(sam, 'own', 3);
    // A fact Mum's store holds parked (say it waits for a binding): the source may accept it later, so the new profile must be sent it.
    const parkedFam = w.s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: item(9), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'parked' } });
    const parkedPriv = w.s.fact('dadPhone', 'dad', 'private', { type: 'entry', item: item(10), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'parked private' } });
    await mum.store.commit({ parked: { put: [parkedFam, parkedPriv].map((e) => ({ id: e.id, wire: wireJson(e), author: e.pubkey, reason: 'unknown-device', since: 5, nextRetry: null })) } });
    await publishOwn(w.db, mum.row, mum.fathom, mum.store);
    await publishOwn(w.db, sam.row, sam.fathom, sam.store);
    // Mum, the source here, has not yet taken Sam's rows; the replay catches her up to the head first.
    const ada = await w.addProfile('ada', 'child');
    const head = await w.db.head();
    expect(ada.row.cursor).toBe(head);

    // The record is the source's own: none is passed in.
    const result = await replayTo(w.db, { target: ada.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store });
    expect(result).toMatchObject({ ok: true });
    const replay = (await w.db.after(head)).filter((r) => r.to === ada.row.id);
    // Blob before the event citing it; the entry Ada can read, the parked one she can read, none of Sam's own, none of Mum's or Dad's private.
    expect(replay.map((r) => [r.kind, r.by])).toEqual(expect.arrayContaining([['blob', mum.row.id], ['event', mum.row.id]]));
    expect(replay.findIndex((r) => r.kind === 'blob')).toBeLessThan(replay.findIndex((r) => r.id === mumFam.id));
    const ids = replay.map((r) => r.id);
    expect(ids).toContain(mumFam.id);
    expect(ids).toContain(parkedFam.id);
    for (const e of [samOwn, mumPriv, parkedPriv]) expect(ids).not.toContain(e.id);
    // Whatever was sent is a tier Ada reads, judged by the wire.
    for (const r of replay) expect(r.kind === 'blob' ? true : readership(w.s.fx.record, ada.row.person, tierOfWire(r.wire)!) === 'reads').toBe(true);

    // The replay is for Ada alone: Mum and Sam skip it.
    const mumHeld = await w.held(mum);
    await takeFor(w.db, ada.row, ada.fathom);
    const adaHeld = await w.held(ada);
    expect(adaHeld.has(mumFam.id)).toBe(true);
    expect(adaHeld.has(samOwn.id)).toBe(false);
    expect(adaHeld.has(mumPriv.id)).toBe(false);
    // Ada holds Sam's nothing across her whole store, parked included.
    expect((await w.tiersHeld(ada)).filter((t) => Object.values(w.s.fx.vaults.sam.tiers).includes(t))).toEqual([]);
    expect([...(await ada.store.parked())].map((r) => r.id).concat([...adaHeld])).toContain(parkedFam.id);
    expect(await ada.store.blobHashes()).toEqual([hashOf(fam)]);
    await takeFor(w.db, mum.row, mum.fathom);
    expect(await w.held(mum)).toEqual(new Set([...mumHeld, samOwn.id]));
  });

  it('judges a replay by the source\'s record and only from a guardian or the same person (spec 05 §4)', async () => {
    const { w, mum, sam, ada } = await family();
    // A sibling is not a source; the same person's other profile is.
    expect(await replayTo(w.db, { target: ada.row, source: sam.row, sourceFathom: sam.fathom, sourceStore: sam.store })).toMatchObject({ ok: false, reason: 'not-a-source' });
    expect(await replayTo(w.db, { target: ada.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store })).toMatchObject({ ok: true });
    const second = { ...ada.row, id: 'ada-second-profile' };
    expect(await replayTo(w.db, { target: second, source: { id: ada.row.id, person: ada.row.person }, sourceFathom: ada.fathom, sourceStore: ada.store })).toMatchObject({ ok: true });
  });

  it('refuses to replay from a read-only source or one that cannot reach the head', async () => {
    const { w, mum, sam, ada } = await family();
    const second = await w.open(sam, 'sam');
    expect(await replayTo(w.db, { target: ada.row, source: sam.row, sourceFathom: second, sourceStore: sam.store })).toMatchObject({ ok: false, reason: 'read-only' });
    await second.close();
    await w.save(sam, 'own', 1);
    await publishOwn(w.db, sam.row, sam.fathom, sam.store);
    const mumSecond = await w.open(mum, 'mum'); // read-only: another session holds the lock
    expect(await replayTo(w.db, { target: ada.row, source: mum.row, sourceFathom: mumSecond, sourceStore: mum.store })).toMatchObject({ ok: false, reason: 'read-only' });
    await mumSecond.close();
  });

  it('resumes a replay after a crash, records when it has finished, and then sends nothing again (spec 05 §4)', async () => {
    const w = makeWorld(backend);
    await w.init();
    const mum = await w.addProfile('mum', 'guardian');
    // Three facts with 5 MB photos: the byte cap puts them in separate transactions, so a crash can fall between them.
    const photos = [1, 2, 3].map((n) => new Uint8Array(5 * 1024 * 1024).fill(n));
    const facts: VerifiedEvent[] = [];
    for (const [i, bytes] of photos.entries()) {
      await w.withBlob(mum, bytes);
      facts.push(await w.save(mum, 'family', i + 1, w.photo(bytes)));
    }
    await publishOwn(w.db, mum.row, mum.fathom, mum.store);
    const ada = await w.addProfile('ada', 'child');

    // The device DB dies on the second replay transaction.
    let appends = 0;
    const flaky: DeviceDb = { ...w.db, append: (rows, pub) => (++appends === 2 ? Promise.reject(new Error('crash')) : w.db.append(rows, pub)) };
    await expect(replayTo(flaky, { target: ada.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store })).rejects.toThrow('crash');
    expect(await replayState(w.db, ada.row.id)).toMatchObject({ state: 'running', source: mum.row.id });

    const result = await replayTo(w.db, { target: ada.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store });
    expect(result).toMatchObject({ ok: true, resumed: true });
    expect(await replayState(w.db, ada.row.id)).toMatchObject({ state: 'done', blobs: 3 });
    const mine = (await w.db.after(ada.row.cursor)).filter((r) => r.to === ada.row.id);
    // Every fact and photo was sent, none twice.
    const sent = mine.filter((r) => r.kind === 'event').map((r) => r.id);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent).toEqual(expect.arrayContaining(facts.map((f) => f.id)));
    expect(mine.filter((r) => r.kind === 'blob').map((r) => r.id).sort()).toEqual(photos.map(hashOf).sort());

    const before = await w.db.head();
    expect(await replayTo(w.db, { target: ada.row, source: mum.row, sourceFathom: mum.fathom, sourceStore: mum.store })).toMatchObject({ ok: true, already: true, events: 0 });
    expect(await w.db.head()).toBe(before);
    await takeFor(w.db, ada.row, ada.fathom);
    expect((await ada.store.blobHashes()).sort()).toEqual(photos.map(hashOf).sort());
  });

  it('does not append a blob again when a later fact cites it in the same tier (spec 05 §7)', async () => {
    const { w, mum, publishAll } = await family();
    const bytes = Uint8Array.of(4, 4, 4);
    await w.withBlob(mum, bytes);
    await w.save(mum, 'family', 1, w.photo(bytes));
    await publishAll();
    await w.save(mum, 'family', 2, w.photo(bytes)); // a later commit cites the same photo
    await publishAll();
    expect((await w.db.after(0)).filter((r) => r.kind === 'blob')).toHaveLength(1);
    // The same hash under another tier is another row: a blob goes to the readers of the fact that cites it.
    await w.save(mum, 'private', 3, w.photo(bytes));
    await publishAll();
    expect((await w.db.after(0)).filter((r) => r.kind === 'blob').map((r) => r.tier).sort()).toEqual([w.s.fx.vaults.mum.tiers.family!, w.s.fx.vaults.mum.tiers.private!].sort());
  });

  it('bounds each publish transaction by bytes, a single large blob alone, and the child gets every row (spec 05 §4)', async () => {
    const { w, mum, sam, publishAll } = await family();
    const photos = [1, 2, 3].map((n) => new Uint8Array(6 * 1024 * 1024).fill(n)); // two do not fit in 8 MB
    for (const [i, b] of photos.entries()) {
      await w.withBlob(mum, b);
      await w.save(mum, 'family', i + 1, w.photo(b));
    }
    const sizes: number[] = [];
    const counting: DeviceDb = { ...w.db, append: (rows, pub) => (sizes.push(rows.reduce((n, r) => n + (r.kind === 'blob' ? r.bytes.length : 0), 0)), w.db.append(rows, pub)) };
    await publishOwn(counting, mum.row, mum.fathom, mum.store);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(CHUNK_BYTES);
    expect(sizes.filter((n) => n > 0).length).toBe(3); // each 6 MB blob in its own transaction
    await publishAll();
    // Taking reads at most the cap per chunk, one blob when a blob is that large; the cursor moves chunk by chunk.
    const seen: number[] = [];
    const taking = { ...sam.fathom, writable: true, snapshot: () => sam.fathom.snapshot(), receiveBlobs: (b: Parameters<Fathom['receiveBlobs']>[0]) => (seen.push(b.reduce((n, x) => n + x.bytes.length, 0)), sam.fathom.receiveBlobs(b)), receive: (r: unknown[]) => sam.fathom.receive(r) } as Fathom;
    await takeFor(w.db, sam.row, taking);
    expect(seen).toEqual([6 * 1024 * 1024, 6 * 1024 * 1024, 6 * 1024 * 1024]);
    expect((await sam.store.blobHashes()).sort()).toEqual(photos.map(hashOf).sort());
  });

  it('reports the exchange size and which profile holds it back (spec 05 §4)', async () => {
    const { w, mum, sam, ada, publishAll } = await family();
    expect(await exchangeStats(w.db)).toMatchObject({ rows: 0, bytes: 0, oldest: null, holder: null });
    await w.save(mum, 'family', 1);
    await publishAll();
    await takeFor(w.db, mum.row, mum.fathom);
    await takeFor(w.db, sam.row, sam.fathom);
    const stats = await exchangeStats(w.db);
    expect(stats).toMatchObject({ rows: 1, oldest: 1, holder: { profile: ada.row.id, why: 'cursor', seq: 1 } });
    expect(stats.bytes).toBeGreaterThan(100);
    expect(Object.fromEntries(stats.profiles.map((p) => [p.profile, p.cursor]))).toEqual({ [mum.row.id]: 1, [sam.row.id]: 1, [ada.row.id]: 0 });
    await takeFor(w.db, ada.row, ada.fathom);
    expect((await exchangeStats(w.db)).holder).toBeNull(); // everyone has passed it: pruning is due
  });

  it('drains a child profile for a guardian: takeFor works for a store and Fathom the caller holds (spec 05 §4 quiet profiles)', async () => {
    const { w, mum, sam, ada } = await family();
    const entry = await w.save(mum, 'family', 1);
    await publishOwn(w.db, mum.row, mum.fathom, mum.store);
    // Sam's session stays closed; the guardian opens it for the moment and takes his rows.
    await takeFor(w.db, mum.row, mum.fathom);
    expect(await takeFor(w.db, sam.row, sam.fathom)).toMatchObject({ events: 1, complete: true });
    expect((await w.held(sam)).has(entry.id)).toBe(true);
    await takeFor(w.db, ada.row, ada.fathom);
    expect(await prune(w.db)).toBe(await w.db.head());
  });

  it('publishes from two IndexedDB connections at once without appending a range twice (spec 05 §4)', async () => {
    if (backend !== 'idb') return;
    const { w, sam } = await family();
    const second = await openDeviceDb({ factory: w.factory, keyRange: IDBKeyRange });
    await w.save(sam, 'own', 1);
    await w.save(sam, 'own', 2);
    await Promise.all([publishOwn(w.db, sam.row, sam.fathom, sam.store), publishOwn(second, sam.row, sam.fathom, sam.store)]);
    expect((await w.db.after(0)).map((r) => r.seq)).toEqual([1, 2]);
    // The other connection sees every row.
    expect((await second.after(0)).length).toBe(2);
    await second.close();
  });
});

describe('takeFor with a record that changes (spec 05 §4, 01 §3)', () => {
  const fx = scenario().fx;
  const mumFamily = fx.vaults.mum.tiers.family!;
  const newTier = 'aa'.repeat(16);
  const lateTier = 'bb'.repeat(16);
  const oldRecord = fx.record;
  const withTier = (r: FamilyRecord, id: string, tiers: Record<string, string>): FamilyRecord => ({ ...r, eventId: id, version: r.version + 1, vaults: r.vaults.map((v) => (v.pubkey === fx.people.mum.pubkey ? { ...v, tiers: { ...v.tiers, ...tiers } } : v)) });
  const newRecord = withTier(oldRecord, 'ee'.repeat(32), { 'aud-new': newTier });
  /** Sam taken off the record as a child (a removal): Mum's family tier is no longer his. */
  const samGone: FamilyRecord = { ...oldRecord, eventId: 'dd'.repeat(32), version: oldRecord.version + 1, children: oldRecord.children.filter((c) => c.pubkey !== fx.people.sam.pubkey) };
  const idOf = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
  /** A kind-4460 wire event as the exchange stores it: only the fields the exchange reads need to be real. */
  const wire = (id: string, tier: string, o: { kind?: number; labelId?: string } = {}): string =>
    JSON.stringify({ id: o.labelId ?? id, pubkey: 'a'.repeat(64), created_at: 1, kind: o.kind ?? 4460, tags: [['v', tier], ['c', '1']], content: '', sig: 'b'.repeat(128) });
  const dad = { id: 'dad-p', person: fx.people.dad.pubkey, device: 'd'.repeat(64), role: 'guardian', name: 'Dad', colour: 'green', lock: 'none', lockRequired: false, setup: null, createdAt: 1 } as const;
  const ev = (n: number, tier: string, extra: Record<string, unknown> = {}) => ({ kind: 'event', id: idOf(n), wire: wire(idOf(n), tier), tier, by: 'mum-p', ...extra }) as const;

  /** A Fathom stand-in: the record it holds, switched when a named event is delivered, and a log of every delivery. */
  function stub(first: FamilyRecord, switchOn: Record<string, FamilyRecord> = {}) {
    const state = { record: first, delivered: [] as string[][], blobs: [] as string[][] };
    const fathom = {
      writable: true,
      snapshot: () => ({ records: [state.record] }),
      receiveBlobs: async (b: { sha256: string }[]) => (state.blobs.push(b.map((x) => x.sha256)), { stored: b.map((x) => x.sha256), dropped: [] }),
      receive: async (raws: { id: string }[]) => {
        state.delivered.push(raws.map((r) => r.id));
        for (const r of raws) if (switchOn[r.id]) state.record = switchOn[r.id]!;
        return { stored: raws.map((r) => r.id), dropped: [] };
      },
    } as unknown as Fathom;
    return { state, fathom };
  }

  it('delivers in seq order and judges each row by the record the rows before it made (a reader added, spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    await db.append([ev(1, mumFamily), ev(2, newTier), ev(3, lateTier)]);
    const { state, fathom } = stub(oldRecord, { [idOf(1)]: newRecord });
    const r = await takeFor(db, p, fathom);
    // The carrier goes first on its own; the tier it adds is judged by the new record in the same call.
    expect(state.delivered).toEqual([[idOf(1)], [idOf(2)]]);
    expect(r).toMatchObject({ events: 2, held: 1, dropped: 0, complete: true });
    expect((await db.profile(p.id))!.cursor).toBe(3);
    expect(await db.held(p.id)).toEqual([3]);
  });

  it('does not deliver a row that follows a carrier removing its reader, in the same chunk (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const sam = await db.addProfile({ ...dad, id: 'sam-p', person: fx.people.sam.pubkey, role: 'child', name: 'Sam' });
    await db.append([ev(1, mumFamily), ev(2, mumFamily), ev(3, mumFamily)]);
    const { state, fathom } = stub(oldRecord, { [idOf(1)]: samGone });
    const r = await takeFor(db, sam, fathom);
    expect(state.delivered).toEqual([[idOf(1)]]); // rows 2 and 3 came after the removal
    expect(r).toMatchObject({ events: 1, complete: true });
    expect((await db.profile(sam.id))!.cursor).toBe(3);
  });

  it('holds back a row in a tier the record never lists, judges it again on each record change, and pins pruning meanwhile (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    const mum = await db.addProfile({ ...dad, id: 'mum-p', person: fx.people.mum.pubkey });
    await db.append([ev(1, mumFamily), ev(2, lateTier), ev(3, mumFamily), ev(4, mumFamily)]);
    const { state, fathom } = stub(oldRecord);
    await takeFor(db, p, fathom);
    await db.advance(mum.id, { cursor: 4 });
    expect(state.delivered).toEqual([[idOf(1)], [idOf(3)], [idOf(4)]]); // splitting after each possible carrier
    expect(await db.held(p.id)).toEqual([2]);
    // Everything was passed: the held row pins only itself (no age limit), the rows around it go.
    expect(await prune(db)).toBe(3);
    expect((await db.after(0)).map((r) => r.seq)).toEqual([2]);

    // Nothing changed: a second run neither delivers nor loses it.
    const again = await takeFor(db, p, fathom);
    expect(again).toMatchObject({ events: 0, complete: true });
    expect(await db.held(p.id)).toEqual([2]);

    // The record changes to one that lists the tier: the held row is delivered and released, and pruning moves on.
    const listed = withTier(oldRecord, 'ff'.repeat(32), { 'aud-late': lateTier });
    state.record = listed;
    state.delivered.length = 0;
    expect(await takeFor(db, p, fathom)).toMatchObject({ events: 1, complete: true });
    expect(state.delivered).toEqual([[idOf(2)]]);
    expect(await db.held(p.id)).toEqual([]);
    expect(await prune(db)).toBe(1);
    expect(await db.after(0)).toEqual([]);
  });

  it('keeps a held row and its blob bytes through pruning, deletes the rows after it that all profiles passed, and still delivers it once released (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    const mum = await db.addProfile({ ...dad, id: 'mum-p', person: fx.people.mum.pubkey });
    const photo = { kind: 'blob', id: 'c'.repeat(64), bytes: Uint8Array.of(7, 7, 7), tier: lateTier, by: 'sam-p' } as const;
    await db.append([ev(1, mumFamily), photo, ev(3, mumFamily), ev(4, mumFamily)]);
    const { state, fathom } = stub(oldRecord);
    await takeFor(db, p, fathom);
    await db.advance(mum.id, { cursor: 4 });
    expect(await db.held(p.id)).toEqual([2]);
    expect(await prune(db)).toBe(3);
    const left = await db.after(0);
    expect(left.map((r) => r.seq)).toEqual([2]);
    expect(left[0]!.kind === 'blob' && Array.from(left[0]!.bytes)).toEqual([7, 7, 7]);
    await db.append([ev(5, mumFamily)]); // later traffic is pruned as usual around the held row
    await takeFor(db, p, fathom);
    await db.advance(mum.id, { cursor: 5 });
    expect(await prune(db)).toBe(1);
    expect((await db.after(0)).map((r) => r.seq)).toEqual([2]);
    state.record = withTier(oldRecord, 'ff'.repeat(32), { 'aud-late': lateTier });
    await takeFor(db, p, fathom);
    expect(state.blobs).toEqual([['c'.repeat(64)]]);
    expect(await db.held(p.id)).toEqual([]);
    expect(await prune(db)).toBe(1);
  });

  it('judges held rows again as soon as a delivered carrier changes the record, so a held blob goes before the event that cites it (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    // [blob of E][carrier C][E]: the blob is held (the tier is not listed yet); C lists it, E follows in the same chunk.
    const photo = { kind: 'blob', id: 'd'.repeat(64), bytes: Uint8Array.of(1), tier: newTier, by: 'mum-p' } as const;
    await db.append([photo, ev(2, mumFamily), ev(3, newTier)]);
    const { state, fathom } = stub(oldRecord, { [idOf(2)]: newRecord });
    const log: string[] = [];
    const receiveBlobs = fathom.receiveBlobs.bind(fathom);
    const receive = fathom.receive.bind(fathom);
    (fathom as unknown as { receiveBlobs: typeof receiveBlobs }).receiveBlobs = async (b) => (log.push('blob'), receiveBlobs(b));
    (fathom as unknown as { receive: typeof receive }).receive = async (raws) => (log.push(...(raws as { id: string }[]).map((r) => `event ${r.id === idOf(2) ? 'C' : 'E'}`)), receive(raws));
    const r = await takeFor(db, p, fathom);
    expect(log).toEqual(['event C', 'blob', 'event E']);
    expect(state.blobs).toEqual([['d'.repeat(64)]]);
    expect(r).toMatchObject({ events: 2, blobs: 1, complete: true });
    expect(await db.held(p.id)).toEqual([]);
    expect((await db.profile(p.id))!.cursor).toBe(3);
  });

  it('holds on while the carrier cannot be opened, then serves the held rows when the record arrives later (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    // Row 1 is a carrier the session cannot open yet (a late key): the record doesn't change, so row 2 is unlisted and held.
    await db.append([ev(1, mumFamily), ev(2, newTier)]);
    const { state, fathom } = stub(oldRecord);
    await takeFor(db, p, fathom);
    expect(await db.held(p.id)).toEqual([2]);
    state.record = newRecord; // the key arrives, the carrier opens elsewhere in the pipeline, the accepted record moves
    await takeFor(db, p, fathom);
    expect(state.delivered).toEqual([[idOf(1)], [idOf(2)]]);
    expect(await db.held(p.id)).toEqual([]);
  });

  it('forgets a held row whose exchange row was erased (spec 05 §7)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    await db.append([ev(1, lateTier)]);
    const { state, fathom } = stub(oldRecord);
    await takeFor(db, p, fathom);
    expect(await db.held(p.id)).toEqual([1]);
    await db.deleteIds({ events: [idOf(1)], blobs: [] });
    state.record = withTier(oldRecord, 'ff'.repeat(32), { 'aud-late': lateTier });
    await takeFor(db, p, fathom);
    expect(state.delivered).toEqual([]);
    expect(await db.held(p.id)).toEqual([]);
  });

  it('reads tier and kind from the event, never from the row labels (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    const priv = fx.vaults.mum.tiers.private!;
    await db.append([
      { ...ev(1, mumFamily), wire: wire(idOf(1), priv) }, // labelled family, the event says Mum's private tier
      { ...ev(2, mumFamily), wire: wire(idOf(2), mumFamily, { kind: 1059 }) }, // labelled a fact, the event is a gift wrap
      { ...ev(3, mumFamily), wire: wire(idOf(3), mumFamily, { labelId: idOf(9) }) }, // the row's id isn't the event's
      { ...ev(4, mumFamily), wire: 'not json' },
      ev(5, mumFamily),
    ]);
    const { state, fathom } = stub(oldRecord);
    const r = await takeFor(db, p, fathom);
    expect(state.delivered).toEqual([[idOf(5)]]);
    expect(r).toMatchObject({ events: 1, dropped: 4, held: 0, complete: true });
    expect((await db.profile(p.id))!.cursor).toBe(5);
  });

  it('reads the exchange in byte-bounded chunks, one large blob alone, moving the cursor after each, so a crash is not repeated (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    const mb = (n: number, v: number) => new Uint8Array(n * 1024 * 1024).fill(v);
    await db.append([
      { kind: 'blob', id: 'h1', bytes: mb(3, 1), tier: mumFamily, by: 'mum-p' },
      { kind: 'blob', id: 'h2', bytes: mb(3, 2), tier: mumFamily, by: 'mum-p' },
      { kind: 'blob', id: 'h3', bytes: mb(3, 3), tier: mumFamily, by: 'mum-p' }, // 9 MB in all: over the 8 MB cap
      { kind: 'blob', id: 'h4', bytes: mb(20, 4), tier: mumFamily, by: 'mum-p' }, // one over the cap by itself
      { kind: 'blob', id: 'h5', bytes: mb(1, 5), tier: mumFamily, by: 'mum-p' },
    ]);
    const { state, fathom } = stub(oldRecord);
    let calls = 0;
    const crashing = { ...fathom, writable: true, snapshot: fathom.snapshot, receive: fathom.receive, receiveBlobs: (b: { sha256: string }[]) => (++calls === 3 ? Promise.reject(new Error('out of memory')) : fathom.receiveBlobs(b as never)) } as unknown as Fathom;
    await expect(takeFor(db, p, crashing)).rejects.toThrow('out of memory');
    expect(state.blobs).toEqual([['h1', 'h2'], ['h3']]);
    // The cursor stands at the last delivered chunk: a reopen starts at the chunk that failed, not before it.
    expect((await db.profile(p.id))!.cursor).toBe(3);
    await takeFor(db, p, fathom);
    expect(state.blobs).toEqual([['h1', 'h2'], ['h3'], ['h4'], ['h5']]);
    expect(CHUNK_BYTES).toBe(8 * 1024 * 1024);
  });

  it('shows the held rows as what holds the exchange back (spec 05 §4)', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile(dad);
    await db.append([ev(1, lateTier), ev(2, mumFamily)]);
    await takeFor(db, p, stub(oldRecord).fathom);
    expect(await exchangeStats(db)).toMatchObject({ rows: 2, oldest: 1, holder: { profile: p.id, why: 'held', seq: 1 } });
  });

  it('keeps the cursor still while the session has no family, or is not the writer', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile({ ...dad, id: 'p' });
    await db.append([ev(1, mumFamily)]);
    const noFamily = { writable: true, snapshot: () => null } as unknown as Fathom;
    expect(await takeFor(db, p, noFamily)).toMatchObject({ complete: false });
    const refusing = {
      writable: true,
      snapshot: () => ({ records: [oldRecord] }),
      receiveBlobs: async () => ({ stored: [], dropped: [] }),
      receive: async (raws: { id: string }[]) => ({ stored: [], dropped: raws.map((r) => ({ id: r.id, reason: 'not-writer' })) }),
    } as unknown as Fathom;
    expect(await takeFor(db, p, refusing)).toMatchObject({ complete: false });
    expect((await db.profile('p'))!.cursor).toBe(0);
  });

  it('skips rows it appended itself and rows addressed to another profile', async () => {
    const db = memoryDeviceDb();
    const p = await db.addProfile({ ...dad, id: 'me' });
    await db.append([ev(1, mumFamily, { by: 'me' }), ev(2, mumFamily, { by: 'x', to: 'other' }), ev(3, mumFamily, { by: 'x', to: 'me' }), ev(4, mumFamily, { by: 'x' })]);
    const { state, fathom } = stub(oldRecord);
    await takeFor(db, p, fathom);
    expect(state.delivered.flat()).toEqual([idOf(3), idOf(4)]);
  });
});
