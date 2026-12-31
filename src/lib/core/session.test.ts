import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../test/deterministic-sign';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { fromHex, toHex } from './bytes';
import { encryptFactContent, readFactHeader } from './crypto/fact-cipher';
import { type VerifiedEvent, verifySignedEvent } from './events/event';
import { KIND_FACT, newDeviceKey, readFactTags, signFactEvent } from './events/fact-event';
import { sealFact } from './events/seal';
import { RESTORE_MARKER } from './pipeline/recovery-meta';
import { parseWire, wireJson } from './events/wire';
import { REMOVAL_PREFIX, parseRemoval } from './sync/removal-queue';
import { rootKeyName, storeEpochKey } from './keys/keyring';
import { MetaSealError, openMetaLock, openMetaVault, readSealedMeta, SEALED_META, sealedMetaStore } from './keys/meta-seal';
import { epochId, rootFingerprint, tierKey } from './keys/vault';
import { createSignQueue, type SignQueue } from './batches/sign-queue';
import { storeKV } from './pipeline/batching';
import { fixedClock, type IdentitySigner, inProcessLocks, insecureSeededRng, type KeyStore, type Locks, memoryKeyStore, type EventTemplate } from './ports';
import { memoryStore } from './store/memory';
import { dbName, type EventRow, META, SCHEMA_VERSION, type Store, type StoreTestHooks, type Write } from './store/store';
import { type Fathom, type FathomDeps, openFathom, type SaveManyOptions } from './session';
import { fakeSigner, type FakeSigner, SignerUnavailable } from '../../../test/fake-signer';
import { batchHash, parseBatch } from './batches/batch';
import type { Snapshot } from './pipeline/rebuild';
import type { SaveRequest } from './pipeline/save';
import { referencedBlobs } from '../app/media-fetch-missing';

type Scenario = ReturnType<typeof scenario>;

const NOW = 1_800_000_000;
const ITEM = '0a'.repeat(16);

interface Env {
  s: Scenario;
  store: Store;
  keyStore: KeyStore;
  locks: Locks;
}

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const tags = readFactTags(ev)!;
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: tags.tierId, c: tags.counter, authored, storedAt: 0 };
};

/** A device's key store holding the roots of every fixture vault (what a guardian's device holds), under the key ring's names. */
async function keyStoreWithRoots(s: Scenario): Promise<KeyStore> {
  const ks = memoryKeyStore();
  for (const v of Object.values(s.fx.vaults)) await ks.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  return ks;
}

async function env(s: Scenario, opts: { seed?: readonly VerifiedEvent[]; withFamily?: boolean } = {}): Promise<Env> {
  const store = memoryStore();
  const keyStore = await keyStoreWithRoots(s);
  const mum = s.fx.devices.mumPhone.pubkey;
  const seed = opts.seed ?? [];
  const own = seed.filter((e) => e.pubkey === mum).map((e) => readFactTags(e)!.counter);
  await store.commit({
    events: { put: seed.map((e) => rowOf(e, e.pubkey === mum)) },
    meta:
      opts.withFamily === false
        ? {}
        : await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)), ...(own.length > 0 ? { [META.counter]: String(Math.max(...own)) } : {}) }),
  });
  return { s, store, keyStore, locks: inProcessLocks() };
}

const open = (e: Env, device: 'mumPhone' | 'dadPhone' = 'mumPhone', nowSec = NOW, extra: Partial<FathomDeps> = {}): Promise<Fathom> =>
  openFathom({
    store: e.store,
    keyStore: e.keyStore,
    locks: e.locks,
    clock: fixedClock(nowSec),
    rng: insecureSeededRng('session-test'),
    device: e.s.fx.devices[device],
    person: e.s.fx.people[device === 'mumPhone' ? 'mum' : 'dad'].pubkey,
    signer: null,
    ...extra,
  });

const std = (): Scenario => {
  const s = scenario();
  s.standardFamily();
  return s;
};

const entryReq = (s: Scenario, text = 'hello', item = ITEM) => ({
  vaultOwner: s.fx.people.mum.pubkey,
  tierName: 'private' as const,
  content: { type: 'entry' as const, item, op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } },
});

const raw = (ev: VerifiedEvent): unknown => JSON.parse(wireJson(ev));
const itemOf = (snap: Snapshot | null, owner: string, item: string, type = 'entry') => snap?.model.items.get(`${owner}:${item}:${type}`) ?? [...(snap?.model.items.values() ?? [])].find((i) => i.vaultOwner === owner && i.item === item && i.type === type);

describe('openFathom: opening', () => {
  it('has no snapshot until a family is set, then builds one and tells subscribers', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const f = await open(e);
    expect(f.writable).toBe(true);
    expect(f.snapshot()).toBeNull();
    const seen: (Snapshot | null)[] = [];
    f.subscribe((x) => seen.push(x));
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
    expect(f.snapshot()).not.toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(f.snapshot());
    expect(f.snapshot()!.ledger.status.size).toBe(s.events.length);
    // META.anchor, META.familyId, META.records (wire text of the record events).
    expect(await readSealedMeta(e.store, e.keyStore, META.anchor)).toBe(s.fx.people.mum.pubkey);
    expect(await readSealedMeta(e.store, e.keyStore, META.familyId)).toBe(s.fx.familyId);
    expect(JSON.parse((await readSealedMeta(e.store, e.keyStore, META.records))!)).toEqual(s.fx.recordEvents.map(wireJson));
    await f.close();
    // A reopen reads them back.
    const again = await open(e);
    expect(again.snapshot()!.records.map((r) => r.eventId)).toEqual(s.fx.recordEvents.map((r) => r.id));
    await again.close();
  });

  it('stops notifying after unsubscribe, and one throwing subscriber does not break the others', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    let n = 0;
    f.subscribe(() => {
      throw new Error('boom');
    });
    const off = f.subscribe(() => n++);
    expect((await f.save(entryReq(s))).ok).toBe(true);
    expect(n).toBe(1);
    off();
    expect((await f.save(entryReq(s, 'two', '0b'.repeat(16)))).ok).toBe(true);
    expect(n).toBe(1);
    await f.close();
  });

  it('writes the schema version when absent and refuses a higher stored one (releasing the hold)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    expect(await e.store.meta(META.schema)).toBeNull();
    const f = await open(e);
    expect(await e.store.meta(META.schema)).toBe(String(SCHEMA_VERSION));
    await f.close();

    await e.store.commit({ meta: { [META.schema]: String(SCHEMA_VERSION + 1) } });
    await expect(open(e)).rejects.toThrow(/schema version 4.*update Fathom/);
    // The failed open gave the lock back: fixing the version lets the next open be the writer.
    await e.store.commit({ meta: { [META.schema]: '1' } });
    const g = await open(e);
    expect(g.writable).toBe(true);
    await g.close();

    await e.store.commit({ meta: { [META.schema]: 'x' } });
    await expect(open(e)).rejects.toThrow(/corrupt schema/);
  });

  it('a read-only session does not write the schema version', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const w = await open(e);
    await e.store.commit({ meta: { [META.schema]: null } });
    const r = await open(e);
    expect(r.writable).toBe(false);
    expect(await e.store.meta(META.schema)).toBeNull();
    await r.close();
    await w.close();
  });
});

describe('openFathom: one writer (spec 05 §4)', () => {
  it('only one of two sessions on a store is writable; the other refuses save and receive', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const a = await open(e);
    const b = await open(e);
    expect([a.writable, b.writable]).toEqual([true, false]);

    const saved = await b.save(entryReq(s));
    expect(saved).toEqual({ ok: false, reason: 'not-writer' });
    const ev = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const junk = { id: 'zz' };
    const r = await b.receive([raw(ev), junk, 5]);
    expect(r.stored).toEqual([]);
    expect(r.dropped).toEqual([
      { id: ev.id, reason: 'not-writer' },
      { id: null, reason: 'not-writer' },
      { id: null, reason: 'not-writer' },
    ]);
    await expect(b.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents })).rejects.toThrow(/read-only/);
    // Nothing was written by the read-only one.
    expect((await e.store.events()).some((x) => x.id === ev.id)).toBe(false);
    await b.close();
    await a.close();
  });

  it('the read-only one sees the writer\'s data after a reopen, and the hold comes back on close', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const a = await open(e);
    const saved = await a.save(entryReq(s, 'from the writer'));
    expect(saved.ok).toBe(true);
    const b = await open(e);
    expect(b.writable).toBe(false);
    expect(itemOf(b.snapshot(), s.fx.people.mum.pubkey, ITEM)?.result.state?.fields.text).toBe('from the writer');
    await b.close();
    await a.close();
    expect(await a.save(entryReq(s))).toEqual({ ok: false, reason: 'not-writer' });
    const c = await open(e);
    expect(c.writable).toBe(true);
    expect(itemOf(c.snapshot(), s.fx.people.mum.pubkey, ITEM)?.result.state?.fields.text).toBe('from the writer');
    await c.close();
  });
});

describe('private calendar read keys (spec 09 B.8)', () => {
  it('are sealed in profile meta under pcal-follow:<id>; only the writer writes; null deletes', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const a = await open(e);
    const b = await open(e);
    const id = 'ab'.repeat(16);
    expect(await a.privateCalendarKeys(id)).toBeNull();
    expect(await a.setPrivateCalendarKeys(id, '{"v":1,"keys":{"1":"' + 'cd'.repeat(32) + '"}}')).toBe(true);
    expect(await e.store.meta('pcal-follow:' + id)).toMatch(/^m1:/);
    expect(await e.store.meta('pcal-follow:' + id)).not.toContain('cd'.repeat(32));
    expect(await a.privateCalendarKeys(id)).toContain('cd'.repeat(32));
    expect(await b.privateCalendarKeys(id)).toContain('cd'.repeat(32));
    expect(await b.setPrivateCalendarKeys(id, null)).toBe(false);
    await expect(a.privateCalendarKeys('not-an-id')).rejects.toThrow(MetaSealError);
    expect(await a.setPrivateCalendarKeys(id, null)).toBe(true);
    expect(await e.store.meta('pcal-follow:' + id)).toBeNull();
    await b.close();
    await a.close();
    expect(await a.privateCalendarKeys(id)).toBeNull();
  });
});

describe('save through the session', () => {
  it('a saved fact is stored, counted and shown in the snapshot, which is replaced not patched', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const before = f.snapshot()!;
    const counterBefore = Number(await e.store.meta(META.counter));
    const r = await f.save(entryReq(s));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const after = f.snapshot()!;
    expect(after).not.toBe(before);
    expect(r.snapshot).toBe(after);
    expect(itemOf(after, s.fx.people.mum.pubkey, ITEM)?.result.state?.fields.text).toBe('hello');
    // The old snapshot is untouched.
    expect(itemOf(before, s.fx.people.mum.pubkey, ITEM)).toBeUndefined();
    expect(await e.store.meta(META.counter)).toBe(String(counterBefore + 1));
    const row = (await e.store.events()).find((x) => x.id === r.event.id)!;
    expect(row).toMatchObject({ authored: true, wire: wireJson(r.event) });
    // The outbox is used in mode 2 (the fixture record's mode).
    expect((await e.store.outbox()).map((o) => o.id)).toContain(`event:${r.event.id}`);
    await f.close();
  });

  it('refuses without a family, and without the key', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const f = await open(e);
    expect(await f.save(entryReq(s))).toMatchObject({ ok: false, reason: 'no-family' });
    await f.close();
    // A device holding no roots has no key to write with.
    const bare = { ...e, keyStore: memoryKeyStore() };
    await e.store.commit({ meta: await sealedMeta(bare.keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
    const g = await open(bare);
    expect(await g.save(entryReq(s))).toMatchObject({ ok: false, reason: 'no-key' });
    await g.close();
  });

  it('saveMany stores several facts in one write with consecutive counters, then reconciles', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const counterBefore = Number(await e.store.meta(META.counter));
    const seen: (Snapshot | null)[] = [];
    f.subscribe((x) => seen.push(x));
    const r = await f.saveMany([entryReq(s, 'a', '01'.repeat(16)), entryReq(s, 'b', '02'.repeat(16))]);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.events.map((ev) => readFactTags(ev)!.counter)).toEqual([counterBefore + 1, counterBefore + 2]);
    expect(await e.store.meta(META.counter)).toBe(String(counterBefore + 2));
    expect(r.snapshot).toBe(f.snapshot());
    expect(seen.length).toBe(1);
    expect(itemOf(f.snapshot(), s.fx.people.mum.pubkey, '01'.repeat(16))?.result.state?.fields.text).toBe('a');
    expect(itemOf(f.snapshot(), s.fx.people.mum.pubkey, '02'.repeat(16))?.result.state?.fields.text).toBe('b');
    // Both are in `events` (reconciled), and both have outbox rows (mode 2).
    const stored = new Set((await e.store.events()).map((x) => x.id));
    for (const ev of r.events) expect(stored.has(ev.id)).toBe(true);
    expect((await e.store.outbox()).map((o) => o.id)).toEqual(expect.arrayContaining(r.events.map((x) => `event:${x.id}`)));
    // A later request may depend on an earlier one in the same call (an edit after its create).
    const edit = { ...entryReq(s, 'a2', '01'.repeat(16)), content: { type: 'entry' as const, item: '01'.repeat(16), op: 'edit' as const, set: { text: 'a2' } } };
    const again = await f.saveMany([edit]);
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(await f.saveMany([])).toMatchObject({ ok: false, reason: 'refused' });
    await f.close();
  });

  it('asks what a save rests on with the write lock held: what was queued before it is there, and a no saves nothing', async () => {
    const s = std(), e = await env(s, { seed: s.events }), f = await open(e), counter = await e.store.meta(META.counter), there = (id: string): boolean => itemOf(f.snapshot(), s.fx.people.mum.pubkey, id.repeat(16)) !== undefined;
    let seen: boolean | null = null;
    const first = f.saveMany([entryReq(s, 'a', '01'.repeat(16))]), second = f.saveMany([entryReq(s, 'b', '02'.repeat(16))], { still: () => { seen = there('01'); return false; } });
    expect(await first).toMatchObject({ ok: true }); expect(await second).toEqual({ ok: false, reason: 'refused', detail: 'stale-item' });
    expect(seen).toBe(true); expect(there('02')).toBe(false); expect(await e.store.meta(META.counter)).toBe(String(Number(counter) + 1));
    expect(await f.saveMany([entryReq(s, 'b', '02'.repeat(16))], { still: () => true })).toMatchObject({ ok: true }); await f.close();
  });

  it('checks a saveMany expected family record inside the write lock after an already queued record update', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const previous = s.fx.recordEvents.at(-1)!;
    const base = f.snapshot()!.records.at(-1)!.eventId;
    const content = JSON.parse(previous.content);
    const next = signDeterministic({ kind: 4464, tags: [], created_at: previous.created_at + 1, content: JSON.stringify({ ...content, version: content.version + 1 }) }, s.fx.people.mum.key.secretKey);
    const counterBefore = await e.store.meta(META.counter);
    const factsBefore = (await e.store.events()).map((r) => r.id).sort();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const holder = e.locks.withLock('fathom-write-' + dbName(s.fx.devices.mumPhone.pubkey), () => gate);
    // The expected base is still current when both calls queue. The earlier record update wins the lock first.
    const received = f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: [...s.fx.recordEvents, next] });
    const pending = f.saveMany([entryReq(s)], { expectedRecord: base });
    expect(f.snapshot()!.records.at(-1)!.eventId).toBe(base);
    release();
    await holder;
    await received;
    expect(await pending).toEqual({ ok: false, reason: 'refused', detail: 'stale-family-record' });
    expect(f.snapshot()!.records.at(-1)!.eventId).toBe(next.id);
    expect(await e.store.meta(META.counter)).toBe(counterBefore);
    expect((await e.store.events()).map((r) => r.id).sort()).toEqual(factsBefore);
    // The exact newly accepted base is allowed, so this is a compare-and-save precondition rather than a general save refusal.
    expect((await f.saveMany([entryReq(s)], { expectedRecord: next.id })).ok).toBe(true);
    await f.close();
  });

  it('checks expected item fact IDs inside the write lock after a queued edit without changing the family record', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    expect((await f.save(entryReq(s))).ok).toBe(true);
    const owner = s.fx.people.mum.pubkey;
    const base = [...itemOf(f.snapshot(), owner, ITEM)!.result.state!.factIds];
    const record = f.snapshot()!.records.at(-1)!.eventId;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const holder = e.locks.withLock('fathom-write-' + dbName(s.fx.devices.mumPhone.pubkey), () => gate);
    const edited = f.save({ ...entryReq(s), content: { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Changed first' } } });
    const expectedItems = [{ vaultOwner: owner, item: ITEM, type: 'entry' as const, factIds: base }];
    const pending = f.saveMany([entryReq(s, 'Must not save', '6c'.repeat(16))], { expectedRecord: record, expectedItems });
    // A caller cannot move its precondition while waiting for the lock.
    expectedItems[0]!.factIds.push('ff'.repeat(32));
    release();
    await holder;
    expect((await edited).ok).toBe(true);
    const afterEdit = await e.store.meta(META.counter);
    expect(await pending).toEqual({ ok: false, reason: 'refused', detail: 'stale-item' });
    expect(await e.store.meta(META.counter)).toBe(afterEdit);
    expect(f.snapshot()!.records.at(-1)!.eventId).toBe(record);
    expect(itemOf(f.snapshot(), owner, '6c'.repeat(16))).toBeUndefined();
    const current = itemOf(f.snapshot(), owner, ITEM)!.result.state!.factIds;
    expect((await f.saveMany([entryReq(s, 'Current is allowed', '6d'.repeat(16))], { expectedItems: [{ vaultOwner: owner, item: ITEM, type: 'entry', factIds: [...current].reverse() }] })).ok).toBe(true);
    expect((await f.saveMany([entryReq(s, 'Absent is allowed', '6e'.repeat(16))], { expectedItems: [{ vaultOwner: owner, item: '6e'.repeat(16), type: 'entry', factIds: null }] })).ok).toBe(true);
    expect((await f.save({ ...entryReq(s), content: { type: 'entry', item: ITEM, op: 'tombstone' } })).ok).toBe(true);
    expect(await f.saveMany([entryReq(s, 'No tombstone bypass', '6f'.repeat(16))], { expectedItems: [{ vaultOwner: owner, item: ITEM, type: 'entry', factIds: null }] })).toEqual({ ok: false, reason: 'refused', detail: 'stale-item' });
    await f.close();
  });

  it('saveMany is refused by a read-only session', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const a = await open(e);
    const b = await open(e);
    expect(await b.saveMany([entryReq(s)])).toEqual({ ok: false, reason: 'not-writer' });
    await a.close();
    await b.close();
  });

  it('the next counter counts the device\'s own deleted facts (ownDeletedCounters)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const top = Number(await e.store.meta(META.counter));
    await e.store.commit({ deleted: { put: [{ id: 'f'.repeat(64), type: 'event', author: s.fx.devices.mumPhone.pubkey, c: top + 5, at: 1 }] } });
    const r = await f.save(entryReq(s));
    expect(r.ok).toBe(true);
    if (r.ok) expect(readFactTags(r.event)!.counter).toBe(top + 6);
    await f.close();
  });

  it('serialises concurrent saves: counters stay sequential', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const results = await Promise.all([0, 1, 2, 3].map((i) => f.save(entryReq(s, `n${i}`, `${i}1`.repeat(16).slice(0, 32)))));
    expect(results.every((r) => r.ok)).toBe(true);
    const counters = results.map((r) => (r.ok ? readFactTags(r.event)!.counter : 0)).sort((a, b) => a - b);
    expect(counters.every((c, i) => i === 0 || c === counters[i - 1]! + 1)).toBe(true);
    await f.close();
  });
});

describe('receive through the session (spec 05 §6)', () => {
  it('a fixture event from another bound device is folded, and stored in events, not parked', async () => {
    const s = std();
    const dadEntry = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'from dad' } });
    const e = await env(s, { seed: s.events.filter((x) => x.id !== dadEntry.id) });
    const f = await open(e);
    const seen: (Snapshot | null)[] = [];
    f.subscribe((x) => seen.push(x));
    // Admission, the move from parked to events and the deletions are one commit.
    let commits = 0;
    const commit = e.store.commit.bind(e.store);
    e.store.commit = async (w) => {
      commits++;
      await commit(w);
    };
    const r = await f.receive([raw(dadEntry)]);
    expect(commits).toBe(1);
    expect(r).toEqual({ stored: [dadEntry.id], dropped: [] });
    expect(itemOf(f.snapshot(), s.fx.people.dad.pubkey, ITEM)?.result.state?.fields.text).toBe('from dad');
    expect((await e.store.events()).some((x) => x.id === dadEntry.id)).toBe(true);
    expect((await e.store.parked()).some((x) => x.id === dadEntry.id)).toBe(false);
    expect(seen).toHaveLength(1);
    // The same event again is a duplicate; nothing changes and nobody is told.
    expect(await f.receive([raw(dadEntry)])).toEqual({ stored: [], dropped: [{ id: dadEntry.id, reason: 'duplicate' }] });
    expect(seen).toHaveLength(1);
    await f.close();
  });

  it('drops what does not verify, without writing', async () => {
    const s = std();
    const dadEntry = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const e = await env(s, { seed: s.events.filter((x) => x.id !== dadEntry.id) });
    const f = await open(e);
    const tampered = { ...(raw(dadEntry) as object), content: 'AAAA' };
    const r = await f.receive([tampered, 'nonsense']);
    expect(r.stored).toEqual([]);
    expect(r.dropped.map((d) => d.reason)).toEqual(['invalid', 'invalid']);
    expect((await e.store.parked()).length).toBe(0);
    await f.close();
  });

  it('a parked event is folded once its binding arrives in a later receive, exactly once (16 §2)', async () => {
    const s = scenario();
    s.selfBind('mumPhone');
    s.selfBind('dadPhone');
    const bind = s.bindChild('mumPhone', 'samPhone');
    const samEntry = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'from sam' } });
    const e = await env(s, { seed: s.events.filter((x) => x.id !== bind.id && x.id !== samEntry.id) });
    const f = await open(e);

    await f.receive([raw(samEntry)]);
    let parked = await e.store.parked();
    expect(parked.map((p) => [p.id, p.reason])).toEqual([[samEntry.id, 'parked:unknown-device']]);
    expect(itemOf(f.snapshot(), s.fx.people.sam.pubkey, ITEM)).toBeUndefined();

    await f.receive([raw(bind)]);
    parked = await e.store.parked();
    expect(parked).toEqual([]);
    const rows = (await e.store.events()).filter((x) => x.id === samEntry.id);
    expect(rows).toHaveLength(1);
    const state = itemOf(f.snapshot(), s.fx.people.sam.pubkey, ITEM)!.result.state!;
    expect(state.fields.text).toBe('from sam');
    expect(state.factIds.filter((id) => id === samEntry.id)).toHaveLength(1);
    await f.close();
  });

  it('an unknown newer content version stays parked and is never dropped (16 §2)', async () => {
    const s = std();
    const dad = s.fx.vaults.dad;
    const tierId = dad.tiers.family!;
    const epoch = epochId(1, dad.root);
    const text = JSON.stringify({ v: 2, l: '500', type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'from the future' } });
    const content = encryptFactContent(text, tierKey(dad.root, epoch, tierId), { kind: KIND_FACT, tierId, epochId: epoch, devicePubkey: s.fx.devices.dadPhone.pubkey }, insecureSeededRng('v2'));
    const dadCount = s.events.filter((x) => x.pubkey === s.fx.devices.dadPhone.pubkey).length;
    const future = verifySignedEvent(signFactEvent({ key: s.fx.devices.dadPhone, tierId, counter: dadCount + 1, content, createdAt: 1 }))!;
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    expect(await f.receive([raw(future)])).toEqual({ stored: [future.id], dropped: [] });
    const reason = 'parked:newer-version';
    expect((await e.store.parked()).map((p) => [p.id, p.reason])).toEqual([[future.id, reason]]);
    // Later receives, saves and a reopen leave it where it is.
    const other = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'later' } });
    await f.receive([raw(other)]);
    await f.save(entryReq(s));
    await f.close();
    const g = await open(e);
    expect((await e.store.parked()).map((p) => [p.id, p.reason])).toEqual([[future.id, reason]]);
    expect((await e.store.events()).some((x) => x.id === future.id)).toBe(false);
    await g.close();
  });

  it('a tombstone hides at once and removes the events physically only once settled (spec 05 §7), and the barrier drops a re-received id', async () => {
    const s = std();
    const create = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'to remove' } });
    const tomb = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone'); // confirms the tombstone; the batch is held, so the chain stays unconfirmed until the tombstone arrives
    const e = await env(s, { seed: s.events.filter((x) => x.id !== tomb.id) });
    const f = await open(e);
    expect(itemOf(f.snapshot(), s.fx.people.dad.pubkey, ITEM)?.result.state?.fields.text).toBe('to remove');

    expect(await f.receive([raw(tomb)])).toEqual({ stored: [tomb.id], dropped: [] });
    // The item is hidden at once, but the tombstone has been held for 0 seconds: the create stays stored.
    expect(itemOf(f.snapshot(), s.fx.people.dad.pubkey, ITEM)?.result.state?.tombstoned).toBe(true);
    expect((await e.store.events()).map((x) => x.id)).toContain(create.id);
    expect((await e.store.deletedIds([create.id])).size).toBe(0);
    await f.close();

    // Seven days later the tombstone is settled and a fresh session removes the create.
    const g = await open(e, 'mumPhone', NOW + 7 * 86_400);
    const ids = (await e.store.events()).map((x) => x.id);
    expect(ids).not.toContain(create.id);
    expect(ids).toContain(tomb.id);
    expect([...(await e.store.deletedIds([create.id, tomb.id]))]).toEqual([create.id]);
    expect(itemOf(g.snapshot(), s.fx.people.dad.pubkey, ITEM)?.result.state?.tombstoned).toBe(true);

    // The deleted event arrives again: dropped at step 1, never stored.
    expect(await g.receive([raw(create)])).toEqual({ stored: [], dropped: [{ id: create.id, reason: 'deleted' }] });
    expect((await e.store.events()).some((x) => x.id === create.id)).toBe(false);
    expect((await e.store.parked()).some((x) => x.id === create.id)).toBe(false);
    await g.close();
  });

  it("the barrier follows its cause: a thief's settled tombstone erases an entry, an identity removal cuts it, the row lifts and the re-received entry folds back (spec 05 §7)", async () => {
    const s = std();
    const dadPhone = s.fx.devices.dadPhone.pubkey;
    const dad = s.fx.people.dad.pubkey;
    const create = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept by dad' } });
    s.batch('dadPhone');
    const snap0 = (await open(await env(s, { seed: s.events }))).snapshot()!;
    const chain = snap0.ledger.chainFor(dadPhone, dad);
    const cut = `${chain.length}:${chain[chain.length - 1]!.eventId}`;
    // The phone is stolen: the thief tombstones the entry and a live signer batches it.
    const tomb = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone');
    const e = await env(s, { seed: s.events });
    // Seven days later the tombstone has settled and the entry is erased in the opening commit.
    const f = await open(e, 'mumPhone', NOW + 7 * 86_400);
    expect((await e.store.events()).map((x) => x.id)).not.toContain(create.id);
    const row = (await e.store.deletedRows()).find((r) => r.id === create.id);
    expect(row).toEqual(expect.objectContaining({ author: dadPhone, cause: tomb.id }));
    expect(row?.l).toBeTruthy();
    expect(itemOf(f.snapshot(), dad, ITEM)?.result.state?.tombstoned).toBe(true);
    // While the tombstone counts, the barrier holds.
    expect(await f.receive([raw(create)])).toEqual({ stored: [], dropped: [{ id: create.id, reason: 'deleted' }] });

    // Dad's identity removes the phone with a cut before the tombstone's batch: the cause stops counting, the row lifts in that commit.
    const removal = s.removeByIdentity('mumPhone', 'dadPhone', 'dad', cut);
    expect((await f.receive([raw(removal)])).stored).toEqual([removal.id]);
    expect(f.snapshot()!.ledger.status.get(tomb.id)).toEqual({ kind: 'beyond-cut' });
    expect((await e.store.deletedIds([create.id])).size).toBe(0);
    expect((await e.store.deletedRows()).some((r) => r.id === create.id)).toBe(false);

    // The entry arrives again and folds back.
    expect(await f.receive([raw(create)])).toEqual({ stored: [create.id], dropped: [] });
    expect(itemOf(f.snapshot(), dad, ITEM)?.result.state?.tombstoned).not.toBe(true);
    expect(itemOf(f.snapshot(), dad, ITEM)?.result.state?.factIds).toContain(create.id);
    await f.close();
    // A reopen agrees.
    const g = await open(e, 'mumPhone', NOW + 7 * 86_400);
    expect(itemOf(g.snapshot(), dad, ITEM)?.result.state?.factIds).toContain(create.id);
    await g.close();
  });

  it('while a restore is under way nothing is erased, however long the hold has run; the hold still counts, and the erasure comes once the marker is gone (spec 05 §7, §9)', async () => {
    const s = std();
    const create = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'to remove' } });
    const tomb = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone');
    const e = await env(s, { seed: s.events }); // seeded rows have storedAt 0: long settled
    await e.store.commit({ meta: { [RESTORE_MARKER]: JSON.stringify({ fileHash: 'a'.repeat(64), triedWraps: [], unboundWraps: [] }) } });

    // A session opened on the half-imported store: the deletion still hides the item, and no row goes.
    const f = await open(e, 'mumPhone', NOW + 30 * 86_400);
    expect(itemOf(f.snapshot(), s.fx.people.dad.pubkey, ITEM)?.result.state?.tombstoned).toBe(true);
    expect((await e.store.events()).map((x) => x.id)).toContain(create.id);
    expect(await e.store.deletedRows()).toEqual([]);
    // Nor does any later settle of that session, here one from a receive.
    await f.receive([raw(tomb)]);
    expect((await e.store.events()).map((x) => x.id)).toContain(create.id);
    expect(await e.store.deletedRows()).toEqual([]);
    await f.close();

    // The marker goes with the last lock. The hold has run all this while, so the next session erases at once.
    await e.store.commit({ meta: { [RESTORE_MARKER]: null } });
    const g = await open(e, 'mumPhone', NOW + 30 * 86_400);
    expect((await e.store.events()).map((x) => x.id)).not.toContain(create.id);
    expect((await e.store.deletedRows()).map((r) => r.id)).toEqual([create.id]);
    await g.close();
  });

  it('opening a store that already holds settled deletable rows removes them in the opening commit', async () => {
    const s = std();
    const create = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'to remove' } });
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone');
    const e = await env(s, { seed: s.events }); // seeded rows have storedAt 0: long settled
    const f = await open(e);
    expect((await e.store.events()).some((x) => x.id === create.id)).toBe(false);
    expect((await e.store.deletedIds([create.id])).has(create.id)).toBe(true);
    await f.close();
  });

  it('a gift wrap addressed to the person is stored unopened; one addressed to a stranger is dropped', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    // Any signed kind-1059 event with one `p` tag will do: it is stored, not opened.
    const wrap = (to: string) => signDeterministic({ kind: 1059, created_at: 1_700_000_000, tags: [['p', to]], content: 'wrapped' }, s.fx.devices.samPhone.secretKey);
    const mine = wrap(s.fx.people.mum.pubkey);
    const theirs = wrap(s.fx.people.dad.pubkey);
    const r = await f.receive([raw(mine), raw(theirs)]);
    expect(r).toEqual({ stored: [mine.id], dropped: [{ id: theirs.id, reason: 'not-addressed' }] });
    const row = (await e.store.events()).find((x) => x.id === mine.id)!;
    expect(row).toMatchObject({ kind: 1059, authored: false, v: null, c: null });
    // Still there after a reopen (reconcile leaves rows that are not facts alone).
    await f.close();
    const g = await open(e);
    expect((await e.store.events()).some((x) => x.id === mine.id)).toBe(true);
    await g.close();
  });
});

describe('erased facts as predecessors (spec 05 §7, 05 §9 Restore)', () => {
  it('a barrier row stands as a predecessor only when its cause is accepted: absent, missing or parked causes change no verdict', async () => {
    const s = std();
    const dad = s.fx.devices.dadPhone;
    const c = Math.max(...s.events.filter((e) => e.pubkey === dad.pubkey).map((e) => readFactTags(e)!.counter));
    // The scenario's Lamport clock is global, so no fact so far has an `l` above the number of events; c+1 stays within
    // the allowed jump.
    const L = BigInt(s.events.length);
    const JUMP = 2n ** 31n;
    const entry = (item: string, l: bigint, counter: number) => s.fx.sealWith(dad, 'dad', 'family', { l: l.toString(), type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } }, counter);
    // c+1 far ahead (erased here), then c+2 below it: with c+1 as a predecessor, c+2 is out of sequence.
    const c5 = entry('40'.repeat(16), L + JUMP, c + 1);
    const c6 = entry('41'.repeat(16), L + 10n, c + 2);
    const accepted = s.events.find((e) => e.pubkey === s.fx.devices.mumPhone.pubkey)!;
    const stranger = s.fx.sealWith(newDeviceKey(insecureSeededRng('stranger')), 'mum', 'private', { l: '1', type: 'entry', item: '42'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } }, 1);
    const verdict = async (cause: string | null) => {
      const e = await env(s, { seed: [...s.events, c6, stranger] });
      await e.store.commit({ deleted: { put: [{ id: c5.id, type: 'event', author: dad.pubkey, c: c + 1, l: (L + JUMP).toString(), cause, at: 1 }] } });
      const f = await open(e);
      const snap = f.snapshot()!;
      await f.close();
      return { c6: snap.ledger.status.get(c6.id), cause: cause === null ? undefined : snap.ledger.status.get(cause) };
    };
    expect(await verdict(accepted.id)).toEqual({ c6: { kind: 'refused', reason: 'sequence:not-increasing' }, cause: { kind: 'accepted' } });
    expect(await verdict(stranger.id)).toEqual({ c6: { kind: 'accepted' }, cause: { kind: 'parked', reason: 'unknown-device' } });
    expect(await verdict('ab'.repeat(32))).toEqual({ c6: { kind: 'accepted' }, cause: undefined });
    expect(await verdict(null)).toEqual({ c6: { kind: 'accepted' }, cause: undefined });
  });
});

describe('explicit audience tier writes through the session', () => {
  it('seals each selected audience, refuses owner/class/id confusion without mutation, and reopens its facts', async () => {
    const s = std();
    const first = 'b1'.repeat(16);
    const second = 'b2'.repeat(16);
    const prior = s.fx.recordEvents.at(-1)!;
    const content = JSON.parse(prior.content);
    s.fx.recordEvents.push(s.fx.signAs('mum', {
      kind: 4464, created_at: prior.created_at + 1, tags: [], content: JSON.stringify({ ...content, version: 3,
        vaults: content.vaults.map((vault: { pubkey: string; tiers: Record<string, string> }) => vault.pubkey === s.fx.people.mum.pubkey
          ? { ...vault, tiers: { ...vault.tiers, [`a:${first}`]: first, [`a:${second}`]: second } } : vault),
      }),
    }));
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    expect(f.snapshot()?.records.at(-1)?.version).toBe(3);
    const request = (tierId: string): SaveRequest => ({ vaultOwner: s.fx.people.mum.pubkey, tierName: 'audience', tierId,
      content: { type: 'cal.event', item: tierId, op: 'create', set: { summary: 'Planning', start: { date: '2026-10-19' }, status: 'confirmed', audience: tierId } },
    });
    const before = { rows: await e.store.events(), counter: await e.store.meta(META.counter) };
    for (const tierId of ['', 'not-a-tier', first.toUpperCase(), 'ff'.repeat(16), s.fx.vaults.mum.tiers.private!, s.fx.vaults.dad.tiers.family!]) {
      expect(await f.save({ ...request(first), tierId }), tierId).toEqual({ ok: false, reason: 'no-key' });
    }
    const { tierId: _selected, ...nameOnly } = request(first);
    expect(await f.save(nameOnly)).toEqual({ ok: false, reason: 'no-key' });
    expect({ rows: await e.store.events(), counter: await e.store.meta(META.counter) }).toEqual(before);
    const a = await f.save(request(first));
    const b = await f.saveMany([request(second)]);
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(b.ok, JSON.stringify(b)).toBe(true);
    if (a.ok && b.ok) {
      expect(readFactTags(a.event)?.tierId).toBe(first);
      expect(readFactTags(b.events[0]!)?.tierId).toBe(second);
      expect(readFactHeader(a.event.content).epochId).toBe(epochId(1, s.fx.vaults.mum.root));
      expect(a.snapshot.model.status.get(a.event.id)).toEqual({ kind: 'accepted' });
      expect(b.snapshot.model.status.get(b.events[0]!.id)).toEqual({ kind: 'accepted' });
    }
    await f.close();
    const reopened = await open(e);
    for (const tierId of [first, second]) expect(itemOf(reopened.snapshot(), s.fx.people.mum.pubkey, tierId, 'cal.event')?.result.state?.fields.summary).toBe('Planning');
    await reopened.close();
  });
});

describe('vault.config unlocks more facts (spec 06 §6)', () => {
  it('rebuilds again when the folded vault.config changes the key ring', async () => {
    const s = std();
    const mum = s.fx.vaults.mum;
    const entry = s.fx.record.vaults.find((v) => v.pubkey === mum.owner)!;
    const privateTier = mum.tiers.private!;
    const newRoot = 'ab'.repeat(32);
    const newFp = rootFingerprint(newRoot);
    const newEpoch = epochId(1, newRoot);
    // The config is sealed under the old root; it names a successor root and its first epoch.
    s.fact('mumPhone', 'mum', 'private', {
      type: 'vault.config',
      item: '0c'.repeat(16),
      op: 'create',
      set: {
        vault: entry.vaultId,
        roots: { [newFp]: { created: '1', current: true, n: 2 } },
        tiers: { [privateTier]: { name: 'private', members: [], epochs: [{ id: newEpoch, root_fp: newFp }] } },
      },
    });
    // A later fact sealed under the new root's epoch: unreadable until the config has been folded.
    const mumCount = s.events.filter((x) => x.pubkey === s.fx.devices.mumPhone.pubkey).length;
    const hidden = sealFact({
      key: s.fx.devices.mumPhone,
      tierId: privateTier,
      epochId: newEpoch,
      tierKey: tierKey(newRoot, newEpoch, privateTier),
      content: { v: 1, l: '900', type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'under the new root' } },
      counter: mumCount + 1,
      createdAt: 1_700_000_000,
      rng: insecureSeededRng('hidden'),
    });
    s.events.push(hidden);
    const e = await env(s, { seed: s.events });
    // The new root is in the key store, but the ring only looks for it once a config names it.
    await e.keyStore.put(rootKeyName(entry.vaultId, newFp), fromHex(newRoot, 32));
    const f = await open(e);
    const snap = f.snapshot()!;
    expect(snap.ledger.status.get(hidden.id)).toEqual({ kind: 'accepted' });
    expect(itemOf(snap, mum.owner, ITEM)?.result.state?.fields.text).toBe('under the new root');
    // And the ring writes under the successor root's epoch from now on.
    const saved = await f.save(entryReq(s, 'next', '0d'.repeat(16)));
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    if (saved.ok) expect(readFactHeader(saved.event.content).epochId).toBe(newEpoch);
    await f.close();
  });
});

describe('caches', () => {
  it('a reopen after a tombstone still opens cleanly, and the deleted ids are not rebuilt', async () => {
    const s = std();
    const create = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } });
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const tomb = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    await f.receive([raw(tomb)]);
    expect(f.snapshot()!.model.deleted.has(create.id) || (await e.store.deletedIds([create.id])).has(create.id)).toBe(true);
    await f.close();
    const g = await open(e);
    expect(itemOf(g.snapshot(), s.fx.people.dad.pubkey, ITEM)?.result.state?.tombstoned).toBe(true);
    await g.close();
  });
});

describe('batching through the session (spec 03 §3)', () => {
  const mumKey = (s: Scenario) => s.fx.people.mum.key;
  const dev = (s: Scenario) => s.fx.devices.mumPhone.pubkey;
  const chainOf = (f: Fathom, s: Scenario) => f.snapshot()!.ledger.chainFor(dev(s), s.fx.people.mum.pubkey);
  const mutableClock = (start: number) => {
    let t = start;
    return { nowSeconds: () => t, advance: (sec: number) => void (t += sec) };
  };
  const batchFactsOf = (f: Fathom, s: Scenario) => [...f.snapshot()!.ledger.facts.values()].filter((x) => x.author === dev(s) && x.content.type === 'batch');

  async function setup(opts: { signer?: FakeSigner; clock?: ReturnType<typeof mutableClock>; rng?: FathomDeps['rng']; seed?: (s: Scenario) => void } = {}) {
    const s = std();
    opts.seed?.(s);
    const e = await env(s, { seed: s.events });
    const signer = opts.signer ?? fakeSigner({ key: mumKey(s) });
    const clock = opts.clock ?? mutableClock(NOW);
    const f = await open(e, 'mumPhone', NOW, { signer, clock, ...(opts.rng ? { rng: opts.rng } : {}) });
    return { s, e, signer, clock, f };
  }

  it('lastBatchAt is written in the same commit as the batch fact (M1c final review L2)', async () => {
    const { e, f } = await setup();
    const writes: Write[] = [];
    const hooks = (e.store as Store & { hooks: StoreTestHooks }).hooks;
    hooks.beforeComplete = (w) => void writes.push(w);
    expect((await f.requestBatch())?.state).toBe('signed');
    hooks.beforeComplete = undefined;
    const withFact = writes.filter((w) => (w.events?.put ?? []).some((r) => r.authored && r.kind === 4460));
    expect(withFact).toHaveLength(1);
    expect(withFact[0]!.meta?.[META.lastBatchAt]).toBe(String(NOW));
    expect(writes.filter((w) => w.meta && META.lastBatchAt in w.meta)).toHaveLength(1);
    await f.close();
  });

  it('batchDue after 200 saves; requestBatch signs, saves a batch fact, and those facts become confirmed', async () => {
    const { s, e, f } = await setup();
    expect(await f.batchDue()).toBe(true); // the standard family leaves binding facts waiting and no lastBatchAt is recorded
    const reqs = Array.from({ length: 200 }, (_, i) => entryReq(s, `n${i}`, i.toString(16).padStart(32, '0')));
    const saved = await f.saveMany(reqs);
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    if (!saved.ok) return;
    expect(chainOf(f, s)).toHaveLength(1);
    expect(await f.batchDue()).toBe(true);

    const item = await f.requestBatch();
    expect(item?.state).toBe('signed');
    expect(item?.id).toBe(`batch:${dev(s)}:2`);
    const chain = chainOf(f, s);
    expect(chain.map((b) => b.n)).toEqual([1, 2]);
    for (const ev of saved.events) expect(f.snapshot()!.ledger.facts.get(ev.id)!.batchN).toBe(2);
    // The batch fact is in the person's widest tier (family, for an adult) and covers up to 300.
    expect(chain[1]!.range[1] - chain[1]!.range[0] + 1).toBeLessThanOrEqual(300);
    expect(batchFactsOf(f, s)).toHaveLength(2);
    expect(await e.store.meta(META.lastBatchAt)).toBe(String(NOW));
    // The queue item has done its job.
    expect(await e.store.meta(META.signQueue)).toBeNull();
    // Nothing waits any more but the batch fact: not due, and no second request builds anything.
    expect(await f.batchDue()).toBe(false);
    await f.close();
  }, 120_000);

  it('a signer that is asleep leaves the item waiting and saves nothing; it is saved once the signer wakes and drains', async () => {
    let awake = false;
    const s0 = std();
    const signer = fakeSigner({ key: mumKey(s0), available: () => awake });
    const { s, f, clock, e } = await setup({ signer });
    const before = (await e.store.events()).length;
    const first = await f.requestBatch();
    expect(first?.state).toBe('requested');
    expect(chainOf(f, s)).toHaveLength(1);
    expect((await e.store.events()).length).toBe(before);
    expect(signer.requests).toHaveLength(1);
    // Inside the request window nothing is asked again.
    awake = true;
    const again = await f.requestBatch();
    expect(again?.state).toBe('requested');
    expect(signer.requests).toHaveLength(1);
    expect(chainOf(f, s)).toHaveLength(1);
    // Past the window the same template goes again and is answered.
    clock.advance(301);
    const done = await f.requestBatch();
    expect(done?.state).toBe('signed');
    expect(signer.requests).toHaveLength(2);
    expect(chainOf(f, s).map((b) => b.n)).toEqual([1, 2]);
    expect(done!.template).toEqual(first!.template);
    expect(parseBatch(chainOf(f, s)[1]!.event)!.salt).toBe(JSON.parse(first!.template.content).salt);
    await f.close();
  });

  it('retries are byte-identical; a pending batch is never rebuilt or extended, so new facts wait for the next one', async () => {
    let awake = false;
    const s0 = std();
    const signer = fakeSigner({ key: mumKey(s0), available: () => awake });
    const base = insecureSeededRng('count');
    let drawn = 0;
    const rng = { bytes: (n: number) => (drawn++, base.bytes(n)) };
    const { s, f, clock } = await setup({ signer, rng });
    const first = (await f.requestBatch())!;
    const drawnAfterFirst = drawn;
    // A new fact arrives while the batch is pending.
    const late = await f.save(entryReq(s, 'late', 'ab'.repeat(16)));
    expect(late.ok).toBe(true);
    const drawnBeforeSecond = drawn;
    const second = (await f.requestBatch())!;
    expect(second.template).toEqual(first.template);
    expect(drawn).toBe(drawnBeforeSecond); // no template was built, so no salt was drawn
    expect(drawnAfterFirst).toBeGreaterThan(0);
    awake = true;
    clock.advance(301);
    const done = (await f.requestBatch())!;
    expect(done.template).toEqual(first.template);
    expect(done.state).toBe('signed');
    // The late fact was left for the next batch.
    if (late.ok) expect(f.snapshot()!.ledger.facts.get(late.event.id)!.batchN).toBeNull();
    const next = await f.requestBatch();
    expect(next?.id).toBe(`batch:${dev(s)}:3`);
    if (late.ok) expect(f.snapshot()!.ledger.facts.get(late.event.id)!.batchN).toBe(3);
    await f.close();
  });

  it('retryBatch (the person asks, spec 03 §3): a refused item is rebuilt under the same id, signed and saved', async () => {
    const s0 = std();
    let approve = false;
    const signer = fakeSigner({ key: mumKey(s0), approve: () => approve });
    const { s, f, clock } = await setup({ signer });
    const first = (await f.requestBatch())!;
    expect(first.state).toBe('rejected');
    // A position the chain has not reached is left alone.
    expect(await f.retryBatch(5)).toBeNull();
    approve = true;
    clock.advance(10_000);
    const retried = (await f.retryBatch())!;
    expect(retried.id).toBe(first.id);
    expect(retried.state).toBe('signed');
    expect(retried.template).not.toEqual(first.template);
    expect(signer.requests).toHaveLength(2);
    expect(chainOf(f, s)).toHaveLength(2);
    expect(batchFactsOf(f, s).some((b) => b.content.item === retried.signed!.id.slice(0, 32))).toBe(true);
    // The saved batch's item has done its job, and the position the chain moved past is returned unchanged (gone).
    expect(await f.retryBatch(2)).toBeNull();
    await f.close();
  });

  it('a press (retryRefusedSigning) lets the next request build a refused batch anew; it asks for nothing itself, and without it the refusal stands', async () => {
    const s0 = std();
    let approve = false;
    const signer = fakeSigner({ key: mumKey(s0), approve: () => approve });
    const { s, f, clock } = await setup({ signer });
    const first = (await f.requestBatch())!;
    approve = true;
    clock.advance(10_000);
    expect(await f.requestBatch()).toMatchObject({ state: 'rejected', template: first.template });
    await f.retryRefusedSigning();
    expect(signer.requests).toHaveLength(1);
    const again = (await f.requestBatch())!;
    expect(again).toMatchObject({ id: first.id, state: 'signed' });
    expect(again.template).not.toEqual(first.template);
    expect(signer.requests).toHaveLength(2);
    expect(chainOf(f, s)).toHaveLength(2);
    await f.close();
  });

  it('a refused request is left alone: not asked again, not rebuilt', async () => {
    const s0 = std();
    const signer = fakeSigner({ key: mumKey(s0), approve: () => false });
    const base = insecureSeededRng('refuse');
    let drawn = 0;
    const rng = { bytes: (n: number) => (drawn++, base.bytes(n)) };
    const { s, f, clock } = await setup({ signer, rng });
    const first = (await f.requestBatch())!;
    expect(first.state).toBe('rejected');
    const d = drawn;
    clock.advance(10_000);
    const again = (await f.requestBatch())!;
    expect(again.state).toBe('rejected');
    expect(again.template).toEqual(first.template);
    expect(drawn).toBe(d);
    expect(signer.requests).toHaveLength(1);
    expect(chainOf(f, s)).toHaveLength(1);
    await f.close();
  });

  it('covers a fact deleted since: its hash is in the batch and the chain verifies', async () => {
    const s = std();
    const a = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a' } });
    const gone = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'gone' } });
    const z = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'z' } });
    const e = await env(s, { seed: s.events });
    const goneC = readFactTags(gone)!.counter;
    // As erased by the deletion barrier: no event row, a `deleted` row that keeps author and counter.
    await e.store.commit({ events: { del: [gone.id] }, deleted: { put: [{ id: gone.id, type: 'event', author: dev(s), c: goneC, at: 1 }] } });
    const f = await open(e, 'mumPhone', NOW, { signer: fakeSigner({ key: mumKey(s) }) });
    const item = await f.requestBatch();
    expect(item?.state).toBe('signed');
    const chain = chainOf(f, s);
    expect(chain.map((b) => b.n)).toEqual([1, 2]);
    const b = chain[1]!;
    expect(b.hashes[goneC - b.range[0]]).toBe(batchHash(b.salt, gone.id));
    expect(f.snapshot()!.ledger.facts.get(a.id)!.batchN).toBe(2);
    expect(f.snapshot()!.ledger.facts.get(z.id)!.batchN).toBe(2);
    await f.close();
  });

  it('returns null without a signer, with a read-only session, or with a signer who is not an allowed signer; a trailing batch fact is not due', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const noSigner = await open(e);
    expect(await noSigner.requestBatch()).toBeNull();
    await noSigner.close();
    const a = await open(e, 'mumPhone', NOW, { signer: fakeSigner({ key: mumKey(s) }) });
    const b = await open(e, 'mumPhone', NOW, { signer: fakeSigner({ key: mumKey(s) }) });
    expect(await b.requestBatch()).toBeNull(); // read-only
    expect((await a.requestBatch())?.state).toBe('signed'); // clears the waiting facts
    // Only the batch fact itself is left waiting: not due (an explicit request would still cover it, as the template rule says).
    expect(await a.batchDue()).toBe(false);
    await a.close();
    await b.close();
    const wrong = await open(e, 'mumPhone', NOW, { signer: fakeSigner({ key: s.fx.people.dad.key }) });
    expect(await wrong.requestBatch()).toBeNull();
    await wrong.close();
  });

  // Plan-1 (spec 03 §3, "a step that ended with no answer isn't asked again until something outside the signing work happens"): the batch request asks the signer only for work it needs.
  // When its own item is already signed it goes straight to the save and leaves every other item of the shared sign queue to the task that owns it.
  describe('a signed batch is saved or held without asking other signer work (Plan-1)', () => {
    const SECOND: EventTemplate = { kind: 4469, created_at: NOW, tags: [], content: '{"second":"a closing-batch-style item"}' };
    const SECOND_ID = 'recover:second:close';
    /** Mum's device with a signer that answers the batch and never answers the second item, a second item's own queue over the same sealed store, and a count of every ask. */
    async function rig(held: () => boolean) {
      const s = std();
      const e = await env(s, { seed: s.events });
      const inner = fakeSigner({ key: mumKey(s) });
      const asks: EventTemplate[] = [];
      const signer: IdentitySigner = {
        ...inner,
        signEvent: async (t) => {
          asks.push(t);
          if (t.content === SECOND.content) throw new SignerUnavailable();
          return inner.signEvent(t);
        },
      };
      const clock = mutableClock(NOW);
      const f = await open(e, 'mumPhone', NOW, { signer, clock, batchSaveHeld: held });
      const vault = await openMetaVault({ keyStore: e.keyStore, store: e.store, rng: insecureSeededRng('second-queue'), create: false, device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey });
      // A recovery's queue, as `createRecoveryPort` makes it: the same signer's prefix in the same sealed KV, with a drain of its own.
      const queue: SignQueue = createSignQueue({ kv: storeKV(sealedMetaStore(e.store, vault), META.signQueue), signer, clock, locks: e.locks, device: dev(s) });
      const asksOf = (which: 'batch' | 'second'): number => asks.filter((t) => (t.content === SECOND.content) === (which === 'second')).length;
      const batchId = (n: number): string => `batch:${dev(s)}:${n}`;
      return { s, e, f, clock, queue, asksOf, batchId, close: async () => { vault.wipe(); await f.close(); } };
    }
    type Rig = Awaited<ReturnType<typeof rig>>;
    /** The batch is signed and standing aside, and the second item has been asked once with no answer. */
    async function signedAndHeldWithSecondAsked(r: Rig): Promise<void> {
      expect((await r.f.requestBatch())?.state).toBe('held');
      expect(r.asksOf('batch')).toBe(1);
      await r.queue.enqueue(SECOND_ID, 'Close a device', SECOND);
      await r.queue.drain();
      expect(r.asksOf('second')).toBe(1);
      expect((await r.queue.get(SECOND_ID))?.state).toBe('requested');
    }

    it('T6: signed and held, the batch request asks the second item zero times, window after window', async () => {
      const r = await rig(() => true);
      await signedAndHeldWithSecondAsked(r);
      for (let window = 0; window < 3; window++) {
        r.clock.advance(301); // the second item is due again by its own window
        expect((await r.f.requestBatch())?.state).toBe('held');
        expect((await r.f.requestBatch())?.state).toBe('held');
      }
      expect(r.asksOf('second'), 'the held batch run asked another item').toBe(1);
      expect(r.asksOf('batch'), 'the signed batch was not asked again').toBe(1);
      expect(r.f.snapshot()!.ledger.chainFor(dev(r.s), r.s.fx.people.mum.pubkey)).toHaveLength(1);
      await r.close();
    });

    it('T7: signed and not held, the batch is saved and the second item, due again by its window, is not asked', async () => {
      let held = true;
      const r = await rig(() => held);
      await signedAndHeldWithSecondAsked(r);
      held = false;
      r.clock.advance(301);
      const chainBefore = chainOf(r.f, r.s).length;
      const answer = await r.f.requestBatch();
      // What the save did does not depend on the drain (these hold before and after):
      expect(answer?.state).toBe('signed');
      expect(chainOf(r.f, r.s)).toHaveLength(chainBefore + 1);
      expect(await r.e.store.meta(META.lastBatchAt)).toBe(String(NOW + 301));
      expect(await r.queue.get(r.batchId(2))).toBeNull();
      expect((await r.queue.get(SECOND_ID))?.state, 'the other item is left as it was').toBe('requested');
      // What it did not do:
      expect(r.asksOf('second'), 'a signed batch drained the queue before it saved').toBe(1);
      await r.close();
    });

    it('pin (T7 inside the window): signed and not held, the batch is saved with the second item inside its window, asked once in all', async () => {
      let held = true;
      const r = await rig(() => held);
      await signedAndHeldWithSecondAsked(r);
      held = false;
      const chainBefore = chainOf(r.f, r.s).length;
      expect((await r.f.requestBatch())?.state).toBe('signed');
      expect(chainOf(r.f, r.s)).toHaveLength(chainBefore + 1);
      expect(await r.e.store.meta(META.lastBatchAt)).toBe(String(NOW));
      expect(await r.queue.get(r.batchId(2))).toBeNull();
      expect(r.asksOf('second')).toBe(1);
      await r.close();
    });

    it('pin (test 3): a batch that is not signed still drains: it is asked, and so is another due item, as before', async () => {
      const r = await rig(() => false);
      await r.queue.enqueue(SECOND_ID, 'Close a device', SECOND);
      expect((await r.f.requestBatch())?.state).toBe('signed');
      expect(r.asksOf('batch')).toBe(1);
      expect(r.asksOf('second')).toBe(1);
      await r.close();
    });

    it('pin (test 3, held variant): a batch that is not signed and whose save is held is still asked, and so is another due item; it comes back held', async () => {
      const r = await rig(() => true);
      await r.queue.enqueue(SECOND_ID, 'Close a device', SECOND);
      const answer = await r.f.requestBatch();
      expect(answer?.state).toBe('held');
      expect(answer?.signed, 'it was answered in this run').not.toBeNull();
      expect(r.asksOf('batch'), 'a hold is not a reason not to ask for the batch itself').toBe(1);
      expect(r.asksOf('second')).toBe(1);
      expect(chainOf(r.f, r.s)).toHaveLength(1);
      await r.close();
    });

    it('pin: the second item is asked by its own queue as before: due again by its window it goes again, and only then', async () => {
      const r = await rig(() => true);
      await signedAndHeldWithSecondAsked(r);
      await r.queue.drain();
      expect(r.asksOf('second'), 'inside its window nothing is asked again').toBe(1);
      r.clock.advance(301);
      await r.queue.drain();
      expect(r.asksOf('second')).toBe(2);
      await r.close();
    });
  });
});

const DAY = 86_400;
const hashOf = (b: Uint8Array): string => toHex(sha256(b));

/** A family with an entry that cites `bytes` as its photo, tombstoned by dad and batched; the tombstone is held back (not seeded). */
async function mediaEnv(bytes: Uint8Array) {
  const s = std();
  const hash = hashOf(bytes);
  const create = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'with a photo', media: [{ media_id: 'ab'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: '11'.repeat(32) }] } });
  const tomb = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
  s.batch('dadPhone');
  const e = await env(s, { seed: s.events.filter((x) => x.id !== tomb.id) });
  await e.store.commit({ blobs: { put: [{ sha256: hash, bytes, servers: { 'https://s': 'ok' } }] } });
  const t = { now: NOW };
  const clock = { nowSeconds: () => t.now };
  return { s, e, hash, create, tomb, t, clock };
}

describe('LedgerFact.createdAt is a display hint (spec 03 §6)', () => {
  it('is the fact event\'s created_at, and order still comes from l when it runs backwards', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e, 'mumPhone', NOW);
    const first = await f.save(entryReq(s, 'first'));
    await f.close();
    // A device clock that has gone back 1000 s: the second fact is signed with an earlier created_at but a later l.
    const g = await open(e, 'mumPhone', NOW - 1000);
    const second = await g.save({ ...entryReq(s, 'second'), content: { type: 'entry', item: ITEM, op: 'edit', set: { text: 'second' } } });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const facts = g.snapshot()!.ledger.facts;
    const a = facts.get(first.event.id)!;
    const b = facts.get(second.event.id)!;
    expect(a.createdAt).toBe(first.event.created_at);
    expect(b.createdAt).toBe(second.event.created_at);
    expect(b.createdAt).toBeLessThan(a.createdAt);
    expect(b.l > a.l).toBe(true);
    // The later l wins the fold although its created_at is older.
    expect(itemOf(g.snapshot(), s.fx.people.mum.pubkey, ITEM)?.result.state?.fields.text).toBe('second');
    await g.close();
  });
});

describe('Fathom.blob and receiveBlobs (spec 05 §4, §5, §7)', () => {
  it('blob returns stored ciphertext, a copy, and null for an absent or malformed hash', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const bytes = Uint8Array.of(1, 2, 3, 4);
    expect(await f.receiveBlobs([{ sha256: hashOf(bytes), bytes }])).toEqual({ stored: [hashOf(bytes)], dropped: [] });
    const got = (await f.blob(hashOf(bytes)))!;
    expect([...got]).toEqual([1, 2, 3, 4]);
    got[0] = 99;
    expect([...(await f.blob(hashOf(bytes)))!]).toEqual([1, 2, 3, 4]);
    expect(await f.blob(hashOf(Uint8Array.of(9)))).toBeNull();
    expect(await f.blob('nope')).toBeNull();
    await f.close();
  });

  it('a read-only session can read a blob but receiveBlobs drops everything as not-writer and stores nothing', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const w = await open(e);
    const r = await open(e);
    const bytes = Uint8Array.of(5, 6);
    await w.receiveBlobs([{ sha256: hashOf(bytes), bytes }]);
    expect([...(await r.blob(hashOf(bytes)))!]).toEqual([5, 6]);
    const more = Uint8Array.of(7);
    expect(await r.receiveBlobs([{ sha256: hashOf(more), bytes: more }, { sha256: 'bad', bytes: more }])).toEqual({
      stored: [],
      dropped: [
        { sha256: hashOf(more), reason: 'not-writer' },
        { sha256: 'bad', reason: 'not-writer' },
      ],
    });
    expect(await e.store.blobHashes()).toEqual([hashOf(bytes)]);
    await r.close();
    await w.close();
    // A closed session is no longer the writer.
    expect((await w.receiveBlobs([{ sha256: hashOf(more), bytes: more }])).dropped).toEqual([{ sha256: hashOf(more), reason: 'not-writer' }]);
  });

  it('refuses a wrong hash (and a malformed one), keeps the good ones of the same call, and stores a repeated hash once', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const good = Uint8Array.of(1);
    const other = Uint8Array.of(2);
    const r = await f.receiveBlobs([
      { sha256: hashOf(good), bytes: good },
      { sha256: hashOf(other), bytes: good }, // bytes don't match the claim
      { sha256: 'xyz', bytes: good },
      { sha256: hashOf(good), bytes: good }, // repeated
    ]);
    expect(r).toEqual({
      stored: [hashOf(good)],
      dropped: [
        { sha256: hashOf(other), reason: 'hash' },
        { sha256: 'xyz', reason: 'hash' },
      ],
    });
    expect(await e.store.blobHashes()).toEqual([hashOf(good)]);
    await f.close();
  });

  it('a blob already held counts as stored and its upload state is left alone', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const bytes = Uint8Array.of(3, 3);
    await e.store.commit({ blobs: { put: [{ sha256: hashOf(bytes), bytes, servers: { 'https://s': 'ok' } }] } });
    const f = await open(e);
    expect(await f.receiveBlobs([{ sha256: hashOf(bytes), bytes }])).toEqual({ stored: [hashOf(bytes)], dropped: [] });
    expect((await e.store.blob(hashOf(bytes)))!.servers).toEqual({ 'https://s': 'ok' });
    await f.close();
  });

  it('refuses a hash in `deleted` before it looks at the bytes (barrier first, spec 05 §6 step 1)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const bytes = Uint8Array.of(4, 4);
    await e.store.commit({ deleted: { put: [{ id: hashOf(bytes), type: 'blob', author: null, c: null, l: null, cause: null, at: 1 }] } });
    const f = await open(e);
    const r = await f.receiveBlobs([{ sha256: hashOf(bytes), bytes }, { sha256: hashOf(bytes), bytes: Uint8Array.of(0) }]);
    expect(r).toEqual({ stored: [], dropped: [{ sha256: hashOf(bytes), reason: 'deleted' }, { sha256: hashOf(bytes), reason: 'deleted' }] });
    expect(await e.store.blobHashes()).toEqual([]);
    await f.close();
  });

  it('stores under the write lock: it waits for a write in flight and stores nothing until it is released', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const lock = 'fathom-write-' + dbName(s.fx.devices.mumPhone.pubkey);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const holder = e.locks.withLock(lock, () => gate);
    const bytes = Uint8Array.of(8, 8);
    let done = false;
    const pending = f.receiveBlobs([{ sha256: hashOf(bytes), bytes }]).then((r) => {
      done = true;
      return r;
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(done).toBe(false);
    expect(await e.store.blobHashes()).toEqual([]);
    release();
    await holder;
    expect((await pending).stored).toEqual([hashOf(bytes)]);
    await f.close();
  });
});

describe('Fathom.onErased (spec 05 §7)', () => {
  it('is called once per settle that erased, with the event ids and blob hashes sorted, after subscribers have the new snapshot; blob() and receiveBlobs then refuse', async () => {
    const bytes = Uint8Array.of(10, 20, 30);
    const { s, e, hash, create, tomb, t, clock } = await mediaEnv(bytes);
    const f = await open(e, 'mumPhone', NOW, { clock });
    // One shared log, so the order of the two kinds of call is what the test checks.
    const order: string[] = [];
    const calls: { events: string[]; blobs: string[] }[] = [];
    let snapshotAtCall: Snapshot | null = null;
    f.subscribe(() => order.push('notify'));
    f.onErased((erased) => {
      order.push('erased');
      calls.push(erased);
      snapshotAtCall = f.snapshot();
    });
    expect((await f.receive([raw(tomb)])).stored).toEqual([tomb.id]);
    // Hidden at once, but held for 0 seconds: nothing erased, nobody told, the blob still there.
    expect(order).toEqual(['notify']);
    expect(calls).toEqual([]);
    expect(await f.blob(hash)).not.toBeNull();

    t.now = NOW + 7 * DAY;
    order.length = 0;
    const saved = await f.save(entryReq(s, 'trigger a settle', '0c'.repeat(16)));
    expect(saved.ok).toBe(true);
    expect(order).toEqual(['notify', 'erased']);
    expect(calls).toEqual([{ events: [create.id], blobs: [hash] }]);
    expect(snapshotAtCall).toBe(f.snapshot());
    expect(await f.blob(hash)).toBeNull();
    expect((await e.store.deletedIds([create.id])).size).toBe(1);
    expect((await e.store.deletedBlobHashes([hash])).size).toBe(1);
    expect(await f.receiveBlobs([{ sha256: hash, bytes }])).toEqual({ stored: [], dropped: [{ sha256: hash, reason: 'deleted' }] });

    // A settle that erases nothing tells nobody.
    await f.save(entryReq(s, 'again', '0d'.repeat(16)));
    expect(calls).toHaveLength(1);
    await f.close();
  });

  it('queues, with the erasure, a NIP-09 deletion for the events this device authored and a Blossom delete for the blobs it uploaded (spec 05 §7)', async () => {
    const bytes = Uint8Array.of(1, 2, 3, 4, 5);
    const { s, e, hash, create, tomb, t, clock } = await mediaEnv(bytes);
    // This device uploaded the photo to one server (its accepted receipt); another server never took it.
    await e.store.commit({ outbox: { put: [{ id: `blob:${hash}`, type: 'blob', ref: hash, createdAt: NOW,
      relays: { 'https://s': { state: 'ok', attempts: 0, nextAt: null }, 'https://t': { state: 'pending', attempts: 2, nextAt: NOW } } }] } });
    const f = await open(e, 'dadPhone', NOW, { clock });
    await f.receive([raw(tomb)]);
    expect((await e.store.metaNames(REMOVAL_PREFIX, 16)).names).toEqual([]);
    t.now = NOW + 7 * DAY;
    await f.save({ ...entryReq(s, 'trigger a settle', '0c'.repeat(16)), vaultOwner: s.fx.people.dad.pubkey });
    const { names } = await e.store.metaNames(REMOVAL_PREFIX, 16);
    const entries = await Promise.all(names.map(async (name) => parseRemoval(name, await e.store.meta(name), s.fx.devices.dadPhone.pubkey)));
    const deletion = entries.find((x) => x?.kind === 'event');
    expect(deletion).toBeDefined();
    const event = JSON.parse(deletion!.kind === 'event' ? deletion!.wire : '{}') as { kind: number; pubkey: string; tags: string[][] };
    expect(event).toMatchObject({ kind: 5, pubkey: s.fx.devices.dadPhone.pubkey, tags: [['e', create.id], ['k', '4460']] });
    expect(parseWire(deletion!.kind === 'event' ? deletion!.wire : '')).toBeTruthy();
    expect(entries.find((x) => x?.kind === 'blob')).toMatchObject({ kind: 'blob', id: hash, servers: ['https://s'], relays: {} });
    await f.close();
  });

  it('owes nothing for events another device authored or a blob it never uploaded', async () => {
    const bytes = Uint8Array.of(9, 9, 9);
    const { s, e, tomb, t, clock } = await mediaEnv(bytes);
    const f = await open(e, 'mumPhone', NOW, { clock });
    await f.receive([raw(tomb)]);
    t.now = NOW + 7 * DAY;
    await f.save(entryReq(s, 'trigger a settle', '0c'.repeat(16)));
    expect((await e.store.metaNames(REMOVAL_PREFIX, 16)).names).toEqual([]);
    await f.close();
  });

  it('a blob never received is barred when its item is erased, so it is refused when it arrives later (spec 05 §7)', async () => {
    const bytes = Uint8Array.of(7, 7, 7, 7);
    const { s, e, hash, create, tomb, t, clock } = await mediaEnv(bytes);
    await e.store.commit({ blobs: { del: [hash] } }); // the entry's photo was never received here
    const f = await open(e, 'mumPhone', NOW, { clock });
    const calls: { events: string[]; blobs: string[] }[] = [];
    f.onErased((erased) => calls.push(erased));
    await f.receive([raw(tomb)]);
    t.now = NOW + 7 * DAY;
    await f.save(entryReq(s, 'trigger a settle', '0c'.repeat(16)));
    expect(calls).toEqual([{ events: [create.id], blobs: [hash] }]);
    expect(await f.receiveBlobs([{ sha256: hash, bytes }])).toEqual({ stored: [], dropped: [{ sha256: hash, reason: 'deleted' }] });
    expect(await e.store.blobHashes()).toEqual([]);
    await f.close();
  });

  it('an entry citing another fact\'s event id as its media sha256 bars no event: that fact is still received (spec 05 §7: separate key spaces)', async () => {
    const s = std();
    // The victim: an unrelated fact of mum's, held back from the seed so it can arrive after the erasure.
    const victim = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'must survive' } });
    s.batch('mumPhone');
    const forger = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x', media: [{ media_id: 'ab'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 1, sha256: victim.id, key: '11'.repeat(32) }] } });
    const tomb = s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone');
    const e = await env(s, { seed: s.events.filter((x) => x.id !== tomb.id && x.id !== victim.id) });
    const t = { now: NOW };
    const f = await open(e, 'mumPhone', NOW, { clock: { nowSeconds: () => t.now } });
    const erasedCalls: { events: string[]; blobs: string[] }[] = [];
    f.onErased((erased) => erasedCalls.push(erased));
    await f.receive([raw(tomb)]);
    t.now = NOW + 7 * DAY;
    await f.save(entryReq(s, 'trigger a settle', '0c'.repeat(16)));
    // The forger's entry is erased and the victim's id is barred as a blob hash only.
    expect((await e.store.deletedIds([forger.id])).size).toBe(1);
    expect((await e.store.deletedBlobHashes([victim.id])).size).toBe(1);
    expect((await e.store.deletedIds([victim.id])).size).toBe(0);
    // spec 05 §7: the two kinds are reported apart, so the victim's id is a blob hash only (the exchange prunes by kind).
    expect(erasedCalls).toEqual([{ events: [forger.id], blobs: [victim.id] }]);
    const got = await f.receive([raw(victim)]);
    expect(got.dropped).toEqual([]);
    expect(got.stored).toEqual([victim.id]);
    expect(f.snapshot()!.ledger.status.get(victim.id)).toEqual({ kind: 'accepted' });
    await f.close();
  });

  it('a settle that takes more than one pass reports what its first pass erased, once (spec 05 §7: the barrier follows its cause)', async () => {
    const s = std();
    const dadPhone = s.fx.devices.dadPhone.pubkey;
    const dad = s.fx.people.dad.pubkey;
    const ITEM2 = '0e'.repeat(16);
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'kept by dad' } });
    s.batch('dadPhone');
    const chain = (await open(await env(s, { seed: s.events }))).snapshot()!.ledger.chainFor(dadPhone, dad);
    const cut = `${chain.length}:${chain[chain.length - 1]!.eventId}`;
    // A thief's tombstone on dad's phone (erased at open, 7 days on), and mum's own tombstone of an entry, which arrives later.
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: ITEM, op: 'tombstone' });
    s.batch('dadPhone');
    const mine = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM2, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mine' } });
    const mineTomb = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM2, op: 'tombstone' });
    s.batch('mumPhone');
    const removal = s.removeByIdentity('mumPhone', 'dadPhone', 'dad', cut);
    const e = await env(s, { seed: s.events.filter((x) => x.id !== mineTomb.id && x.id !== removal.id) });
    const t = { now: NOW + 7 * DAY };
    const f = await open(e, 'mumPhone', t.now, { clock: { nowSeconds: () => t.now } });
    expect((await e.store.deletedRows()).some((r) => r.cause !== null && r.type === 'event')).toBe(true); // the thief's erasure, at open
    const calls: { events: string[]; blobs: string[] }[] = [];
    f.onErased((erased) => calls.push(erased));
    await f.receive([raw(mineTomb)]); // held from now
    expect(calls).toEqual([]);

    t.now = NOW + 14 * DAY;
    const reads = vi.spyOn(e.store, 'readAll');
    expect((await f.receive([raw(removal)])).stored).toEqual([removal.id]);
    // The removal lifts the thief's barrier row (pass 1) and so asks for another pass; its own pass erased `mine`.
    expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect((await e.store.deletedRows()).some((r) => r.id === mine.id)).toBe(true);
    expect(calls).toEqual([{ events: [mine.id], blobs: [] }]);
    await f.close();
  });

  it('an async listener that rejects causes no unhandled rejection and the others still run', async () => {
    const { s, e, tomb, t, clock } = await mediaEnv(Uint8Array.of(4, 4, 4));
    const f = await open(e, 'mumPhone', NOW, { clock });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const heard: { events: string[]; blobs: string[] }[] = [];
      f.onErased(async () => {
        throw new Error('async listener bug');
      });
      f.onErased((erased) => heard.push(erased));
      await f.receive([raw(tomb)]);
      t.now = NOW + 7 * DAY;
      expect((await f.save(entryReq(s, 'x', '0c'.repeat(16)))).ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(heard).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    await f.close();
  });

  it('unsubscribe stops calls, a throwing listener does not stop the others or the settle', async () => {
    const { s, e, tomb, t, clock } = await mediaEnv(Uint8Array.of(1, 1, 1));
    const f = await open(e, 'mumPhone', NOW, { clock });
    const a: { events: string[]; blobs: string[] }[] = [];
    const b: { events: string[]; blobs: string[] }[] = [];
    const off = f.onErased((erased) => a.push(erased));
    f.onErased(() => {
      throw new Error('listener bug');
    });
    f.onErased((erased) => b.push(erased));
    off();
    await f.receive([raw(tomb)]);
    t.now = NOW + 7 * DAY;
    expect((await f.save(entryReq(s, 'x', '0c'.repeat(16)))).ok).toBe(true);
    expect(a).toEqual([]);
    expect(b).toHaveLength(1);
    await f.close();
  });

  it('a read-only session erases nothing and is never called', async () => {
    const { e, tomb, t, clock } = await mediaEnv(Uint8Array.of(2, 2));
    const w = await open(e, 'mumPhone', NOW, { clock });
    const r = await open(e, 'mumPhone', NOW, { clock });
    const calls: { events: string[]; blobs: string[] }[] = [];
    r.onErased((erased) => calls.push(erased));
    await w.receive([raw(tomb)]);
    t.now = NOW + 7 * DAY;
    expect(await r.receive([raw(tomb)])).toEqual({ stored: [], dropped: [{ id: tomb.id, reason: 'not-writer' }] });
    expect(calls).toEqual([]);
    await r.close();
    await w.close();
  });

  // Mum deletes her own entry (a tombstone, or a purge naming it), confirmed by her batch. The session starts without the deleting fact, then holds it 7 days.
  for (const cause of ['tombstone', 'purge'] as const) {
    it(`a device keeps saving after a settle erased one of its own facts in the same session, deleted by a ${cause} (spec 05 §3, §7)`, async () => {
      const s = std();
      const item = '0e'.repeat(16);
      const create = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'to be erased' } });
      const deleting = cause === 'tombstone'
        ? s.fact('mumPhone', 'mum', 'private', { type: 'entry', item, op: 'tombstone' })
        // spec 05 §7: a purge drops old events of a living item, so the item is first re-issued in another tier.
        : (s.fact('mumPhone', 'mum', 'family', { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'moved' } }),
          s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '22'.repeat(16), op: 'create', set: { item, ids: [create.id] } }));
      s.batch('mumPhone');
      const e = await env(s, { seed: s.events.filter((x) => x.id !== deleting.id) });
      const t = { now: NOW };
      const f = await open(e, 'mumPhone', NOW, { clock: { nowSeconds: () => t.now } });
      const erasedL = f.snapshot()!.ledger.facts.get(create.id)!.l;
      const erasedC = readFactTags(create)!.counter;
      expect((await f.receive([raw(deleting)])).stored).toEqual([deleting.id]);
      expect(f.snapshot()!.model.deleted.has(create.id)).toBe(true);
      t.now = NOW + 7 * DAY;
      const trigger = await f.save(entryReq(s, 'trigger a settle', '0c'.repeat(16)));
      expect(trigger.ok).toBe(true);
      expect((await e.store.deletedIds([create.id])).size).toBe(1); // erased
      // The settle that erased it rebuilt from the store: the session's snapshot no longer holds the erased fact.
      expect(f.snapshot()!.ledger.facts.has(create.id)).toBe(false);
      expect(f.snapshot()!.ledger.status.has(create.id)).toBe(false);
      // So the next save is not read as losing an accepted fact, and the erased fact still counts as a predecessor.
      const next = await f.save(entryReq(s, 'after the erase', '0d'.repeat(16)));
      expect(next, JSON.stringify(next)).toMatchObject({ ok: true });
      if (!next.ok) return;
      expect(readFactTags(next.event)!.counter).toBeGreaterThan(erasedC);
      const nextL = f.snapshot()!.ledger.facts.get(next.event.id)!.l;
      expect(BigInt(nextL) > BigInt(erasedL)).toBe(true);
      await f.close();
    });
  }

  it('after an erasing settle no reader of the snapshot sees the erased fact: media fetch no longer wants its blob (spec 05 §7)', async () => {
    const { s, e, hash, create, tomb, t, clock } = await mediaEnv(Uint8Array.of(4, 4, 4));
    const f = await open(e, 'mumPhone', NOW, { clock });
    expect(referencedBlobs(f.snapshot()!).map((b) => b.sha256)).toContain(hash);
    await f.receive([raw(tomb)]);
    t.now = NOW + 7 * DAY;
    expect((await f.save(entryReq(s, 'x', '0c'.repeat(16)))).ok).toBe(true);
    expect([...(await e.store.deletedBlobHashes([hash]))]).toEqual([hash]); // erased and barred
    expect(f.snapshot()!.ledger.facts.has(create.id)).toBe(false);
    expect(referencedBlobs(f.snapshot()!).map((b) => b.sha256)).not.toContain(hash);
    await f.close();
  });

  it('the opening commit erases settled rows without a listener (documented): the barrier rows are the record', async () => {
    const { e, hash, tomb, create } = await mediaEnv(Uint8Array.of(3, 3, 3));
    await e.store.commit({ events: { put: [rowOf(tomb, false)] } }); // storedAt 0: settled long ago
    const f = await open(e);
    expect([...(await e.store.deletedIds([create.id]))]).toEqual([create.id]);
    expect([...(await e.store.deletedBlobHashes([hash]))]).toEqual([hash]);
    // The opening settle rebuilt after erasing: the opened snapshot holds neither the fact nor a want for its blob.
    expect(f.snapshot()!.ledger.facts.has(create.id)).toBe(false);
    expect(referencedBlobs(f.snapshot()!).map((b) => b.sha256)).not.toContain(hash);
    await f.close();
  });
});

describe('drafts stay out of the session (spec 07 §7)', () => {
  it('a draft is neither seen by the rebuild nor lost by it, and the snapshot is the same with or without one', async () => {
    const s = std();
    const plain = await open(await env(s, { seed: s.events }));
    const e = await env(s, { seed: s.events });
    await e.store.putDraft({ id: 'd1', iv: Uint8Array.of(1), data: Uint8Array.of(2, 3), updatedAt: 5 });
    const f = await open(e);
    expect([...f.snapshot()!.model.items.keys()].sort()).toEqual([...plain.snapshot()!.model.items.keys()].sort());
    expect((await f.save(entryReq(s))).ok).toBe(true);
    expect(await e.store.drafts()).toEqual([{ id: 'd1', iv: Uint8Array.of(1), data: Uint8Array.of(2, 3), updatedAt: 5 }]);
    await f.close();
    await plain.close();
  });
});

describe('openFathom: family data sealed at rest (spec 05 §4 "Decrypt into memory", 14 §3 key `meta`)', () => {
  const SEALED = [META.anchor, META.familyId, META.records] as const;

  it('seals the family seed and the accepted record chain: no pubkey, name, family id or tier id is readable in meta', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const f = await open(e);
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
    const metaKey = await e.keyStore.get('meta');
    expect(metaKey?.length).toBe(32);
    const needles = [s.fx.people.mum.pubkey, s.fx.familyId, s.fx.record.guardians[0]!.name, ...s.fx.record.vaults.flatMap((v) => [v.vaultId, ...Object.values(v.tiers)])];
    for (const key of SEALED) {
      const stored = (await e.store.meta(key))!;
      expect(stored.startsWith('m1:'), key).toBe(true);
      for (const n of needles) expect(stored, key).not.toContain(n);
    }
    // The session itself still reads and keeps working from the plaintext.
    expect(f.snapshot()!.records.map((r) => r.eventId)).toEqual(s.fx.recordEvents.map((r) => r.id));
    expect(await e.store.meta(META.schema)).toBe(String(SCHEMA_VERSION));
    await f.close();
    const again = await open(e);
    expect(again.snapshot()!.records.map((r) => r.eventId)).toEqual(s.fx.recordEvents.map((r) => r.id));
    await again.close();
  });

  it('rewrites the chain only when it changes, and each rewrite is a fresh sealing', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const f = await open(e);
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
    const first = await e.store.meta(META.records);
    expect(await f.save(entryReq(s))).toMatchObject({ ok: true });
    expect(await e.store.meta(META.records)).toBe(first);
    await f.close();
    const again = await open(e);
    expect(await again.save(entryReq(s, 'two', '0b'.repeat(16)))).toMatchObject({ ok: true });
    expect(await e.store.meta(META.records)).toBe(first);
    await again.close();
  });

  // spec 01 §3 "The accepted chain only grows"; 05 §9 Contents
  it('a device seeded at v2 keeps [v2] when an older carrier arrives, and persisted records never shrink', async () => {
    const s = std();
    const v1 = s.fx.recordEvents[0]!;
    const v2 = s.fx.recordEvents[1]!;
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: '27'.repeat(16), op: 'create', set: { record: v1 } });
    const e = await env(s, { seed: s.events, withFamily: false });
    const f = await open(e);
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: [v2] });
    expect(f.snapshot()!.records.map((r) => r.version)).toEqual([2]);
    expect(JSON.parse((await readSealedMeta(e.store, e.keyStore, META.records))!)).toEqual([wireJson(v2)]);
    await f.close();
    const again = await open(e);
    expect(again.snapshot()!.records.map((r) => r.version)).toEqual([2]);
    expect(JSON.parse((await readSealedMeta(e.store, e.keyStore, META.records))!)).toEqual([wireJson(v2)]);
    await again.close();
  });

  it('refuses plaintext planted in a sealed slot: a fake record chain or anchor is never read, resealed or kept (GCM is the integrity check)', async () => {
    for (const [key, plant] of [
      [META.anchor, 'ab'.repeat(32)],
      [META.familyId, 'cd'.repeat(16)],
      [META.records, JSON.stringify(std().fx.recordEvents.map(wireJson))],
    ] as const) {
      const s = std();
      const e = await env(s, { seed: s.events });
      await (await open(e)).close();
      await e.store.commit({ meta: { [key]: plant } });
      await expect(open(e), key).rejects.toThrow(MetaSealError);
      expect(await e.store.meta(key), key).toBe(plant);
    }
    // A database with the key gone and plaintext in its place: refused, and no key made.
    const s = std();
    const e = await env(s, { seed: s.events });
    await (await open(e)).close();
    await e.keyStore.delete('meta');
    await e.store.commit({ meta: { [META.anchor]: s.fx.people.mum.pubkey } });
    await expect(open(e)).rejects.toThrow(MetaSealError);
    expect(await e.keyStore.get('meta')).toBeNull();
  });

  it('a read-only session reads the sealed family data and makes no key', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const writer = await open(e);
    const reader = await open(e);
    expect(reader.writable).toBe(false);
    expect(reader.snapshot()!.records).toHaveLength(s.fx.recordEvents.length);
    await reader.close();
    await writer.close();
    // With no key at all, a reader cannot open sealed data, and does not make a key that would not match.
    const keyless = { ...e, keyStore: memoryKeyStore() };
    const w2 = await open(e);
    await expect(open(keyless)).rejects.toThrow(MetaSealError);
    expect(await keyless.keyStore.get('meta')).toBeNull();
    await w2.close();
  });

  it('makes the key before anything is sealed under it, and writes the meta lock to the identity (a reader that sees sealed data finds the key)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const log: string[] = [];
    const ks: KeyStore = {
      get: (n) => e.keyStore.get(n),
      put: async (n, v) => {
        if (n === 'meta') log.push('key');
        await e.keyStore.put(n, v);
      },
      delete: (n) => e.keyStore.delete(n),
    } as KeyStore;
    (e.store as Store & { hooks: StoreTestHooks }).hooks.beforeComplete = (w) => {
      for (const [k, v] of Object.entries(w.meta ?? {})) if (v?.startsWith('m1:')) log.push(`sealed:${k}`);
      if (w.meta?.[META.metaLock]) log.push('lock');
    };
    const f = await open({ ...e, keyStore: ks });
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
    await f.close();
    expect(log[0]).toBe('key');
    expect(log).toContain('sealed:records');
    expect(log.indexOf('key')).toBeLessThan(log.findIndex((x) => x.startsWith('sealed:')));
    expect(log.indexOf('lock')).toBeGreaterThan(log.indexOf('key'));
    // The identity's signer gets the key back from the lock.
    const signer = fakeSigner({ key: s.fx.people.mum.key });
    expect(await openMetaLock({ lock: (await e.store.meta(META.metaLock))!, signer })).toEqual(await e.keyStore.get('meta'));
  });

  it('a read-only tab that opens while the writer is creating the key waits for it instead of failing (MetaSealError would read as key loss)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const dev = e.s.fx.devices.mumPhone.pubkey;
    const hold = (await e.locks.tryHold('fathom-db-' + dbName(dev)))!; // the writer is "starting": it holds the database
    let writer: Fathom | null = null;
    let first = true;
    // The reader's first look at the key store comes just before the writer's key and first sealed values land.
    const lagging: KeyStore = {
      get: async (n) => {
        if (n === 'meta' && first) {
          first = false;
          hold.release();
          writer = await open(e);
          await writer.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
          return null;
        }
        return e.keyStore.get(n);
      },
      put: (n, v) => e.keyStore.put(n, v),
      delete: (n) => e.keyStore.delete(n),
    } as KeyStore;
    const reader = await open({ ...e, keyStore: lagging });
    expect(reader.writable).toBe(false);
    expect(reader.snapshot()!.records).toHaveLength(s.fx.recordEvents.length);
    expect(writer).not.toBeNull();
    await reader.close();
    await writer!.close();
  });

  it('a keyless reader that meets the writer between its two looks finds the key on its first sealed read (the new-profile race)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events, withFamily: false });
    const dev = e.s.fx.devices.mumPhone.pubkey;
    const hold = (await e.locks.tryHold('fathom-db-' + dbName(dev)))!; // the writer is "starting"
    let writer: Fathom | null = null;
    let keyReads = 0;
    let sealedLooks = 0;
    // The reader reads the key store (null: nothing yet), looks for sealed data (none yet), and only then does the writer
    // make the key and seal its first values; the reader's first sealed read comes after that.
    const keys = {
      get: async (n: string) => {
        if (n === 'meta') keyReads++;
        return keyReads === 1 && n === 'meta' ? null : e.keyStore.get(n);
      },
      put: (n: string, v: Uint8Array) => e.keyStore.put(n, v),
      delete: (n: string) => e.keyStore.delete(n),
    } as KeyStore;
    const store = new Proxy(e.store, {
      get(target, prop) {
        if (prop === 'meta') {
          return async (k: string) => {
            // The first look at every sealed slot is the reader's check for sealed data; the next call is its first real read.
            if (sealedLooks++ === SEALED_META.length) {
              hold.release();
              writer = await open(e);
              await writer.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
            }
            return target.meta(k);
          };
        }
        const v: unknown = Reflect.get(target, prop);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as Store;
    const reader = await open({ ...e, keyStore: keys, store });
    expect(reader.writable).toBe(false);
    expect(keyReads).toBeGreaterThanOrEqual(2); // the lazy reload
    expect(reader.snapshot()!.records).toHaveLength(s.fx.recordEvents.length);
    await reader.close();
    await writer!.close();
  });

  it('a lost meta key is an error, never a new key, and the lock is released', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    await (await open(e)).close();
    const key = (await e.keyStore.get('meta'))!;
    await e.keyStore.delete('meta');
    await expect(open(e)).rejects.toThrow(MetaSealError);
    expect(await e.keyStore.get('meta')).toBeNull();
    await e.keyStore.put('meta', key);
    const back = await open(e);
    expect(back.snapshot()).not.toBeNull();
    await back.close();
  });

  it('a sealed value moved to another meta key does not open (the key name is in the AAD)', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    await (await open(e)).close();
    await e.store.commit({ meta: { [META.anchor]: (await e.store.meta(META.records))! } });
    await expect(open(e)).rejects.toThrow(MetaSealError);
  });

  it('close zeroes the meta key it loaded', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    await (await open(e)).close();
    const loaded: Uint8Array[] = [];
    const spy: KeyStore = {
      get: async (name) => {
        const v = await e.keyStore.get(name);
        if (name === 'meta' && v) loaded.push(v);
        return v;
      },
      put: (name, v) => e.keyStore.put(name, v),
      delete: (name) => e.keyStore.delete(name),
    };
    const f = await open({ ...e, keyStore: spy });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.some((b) => b !== 0)).toBe(true);
    await f.close();
    expect(loaded[0]!.every((b) => b === 0)).toBe(true);
  });
});


describe('exact session epoch capabilities', () => {
  it('uses only the actual recipient keys, refreshes without a record change, and closes capabilities', async () => {
    const s = std();
    const keyStore = memoryKeyStore();
    const store = memoryStore();
    const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('child-capability'), device: s.fx.devices.samPhone, person: s.fx.people.sam.pubkey, signer: null });
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
    const tier = s.fx.vaults.mum.tiers.family!;
    const first = epochId(1, s.fx.vaults.mum.root);
    const second = epochId(2, s.fx.vaults.mum.root);
    expect(f.person).toBe(s.fx.people.sam.pubkey);
    expect(f.canReadEpoch(tier, first)).toBe(false);
    const record = f.snapshot()!.records.at(-1)!.eventId;
    const before = f.keyAccessRevision;
    await storeEpochKey(keyStore, tier, first, tierKey(s.fx.vaults.mum.root, first, tier));
    expect(f.canReadEpoch(tier, first)).toBe(false); // not yet adopted into this session
    await f.refreshKeys();
    expect(f.keyAccessRevision).not.toBe(before);
    expect(f.snapshot()!.records.at(-1)!.eventId).toBe(record);
    expect(f.canReadEpoch(tier, first)).toBe(true);
    expect(f.canReadEpoch(tier, second)).toBe(false);
    expect(f.canReadEpoch('ff'.repeat(16), first)).toBe(false);
    await storeEpochKey(keyStore, tier, second, tierKey(s.fx.vaults.mum.root, second, tier));
    await f.refreshKeys();
    expect(f.canReadEpoch(tier, second)).toBe(true);
    const revision = f.keyAccessRevision;
    await f.close();
    expect(f.canReadEpoch(tier, first)).toBe(false);
    await expect(f.refreshKeys()).rejects.toThrow(/closed/);
    const next = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('child-capability-next'), device: s.fx.devices.samPhone, person: s.fx.people.sam.pubkey, signer: null });
    expect(next.keyAccessRevision).not.toBe(revision);
    expect(next.canReadEpoch(tier, first)).toBe(true);
    await next.close();
  });
});

describe('locked related-item save preconditions', () => {
  const TIER = 'e1'.repeat(16), SERIES = 'e2'.repeat(16), OVERRIDE = 'e3'.repeat(16), OTHER = 'e4'.repeat(16);
  async function setup() {
    const s = std();
    const prior = s.fx.recordEvents.at(-1)!;
    const content = JSON.parse(prior.content);
    s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, tags: [], created_at: prior.created_at + 1, content: JSON.stringify({ ...content, version: content.version + 1,
      vaults: content.vaults.map((vault: { pubkey: string; tiers: Record<string, string> }) => vault.pubkey === s.fx.people.mum.pubkey ? { ...vault, tiers: { ...vault.tiers, [`a:${TIER}`]: TIER } } : vault),
    }) }));
    const e = await env(s, { seed: s.events });
    const f = await open(e);
    const owner = s.fx.people.mum.pubkey;
    expect((await f.save({ vaultOwner: owner, tierName: 'audience', tierId: TIER, content: { type: 'cal.event', item: SERIES, op: 'create', set: { summary: 'Series', start: { date: '2026-10-19' }, rrule: 'FREQ=DAILY;COUNT=3', status: 'confirmed', audience: TIER } } })).ok).toBe(true);
    const override = (item = OVERRIDE, series = SERIES): SaveRequest => ({ vaultOwner: owner, tierName: 'audience', tierId: TIER, content: { type: 'cal.override', item, op: 'create', set: { event_id: series, recurrence_id: '2026-10-20', status: 'cancelled' } } });
    const expected = (): NonNullable<SaveManyOptions['expectedRelatedItems']>[number] => ({ vaultOwner: owner, type: 'cal.override', field: 'event_id', value: SERIES,
      items: [...f.snapshot()!.model.items.values()].flatMap((item) => item.vaultOwner === owner && item.type === 'cal.override' && item.result.state?.fields.event_id === SERIES
        ? [{ item: item.item, factIds: [...item.result.state.factIds] }] : []),
    });
    const hold = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const holder = e.locks.withLock('fathom-write-' + dbName(s.fx.devices.mumPhone.pubkey), () => gate);
      return { release, holder };
    };
    return { s, e, f, owner, override, expected, hold };
  }

  it('refuses a newly received override queued before the save, even if the caller mutates its relation guard', async () => {
    const h = await setup();
    const dad = h.s.fx.devices.dadPhone;
    const counter = Math.max(...h.s.events.filter((event) => event.pubkey === dad.pubkey).map((event) => readFactTags(event)!.counter)) + 1;
    const incoming = sealFact({ key: dad, tierId: TIER, epochId: epochId(1, h.s.fx.vaults.mum.root), tierKey: tierKey(h.s.fx.vaults.mum.root, epochId(1, h.s.fx.vaults.mum.root), TIER),
      content: { ...h.override().content, v: 1, l: (BigInt(h.f.snapshot()!.highWater) + 1n).toString() }, counter, createdAt: NOW, rng: insecureSeededRng('related-override') });
    const beforeCounter = await h.e.store.meta(META.counter);
    const guard = { ...h.expected(), items: [] as { item: string; factIds: string[] }[] };
    const expectedRelatedItems = [guard];
    const lock = h.hold();
    const received = h.f.receive([raw(incoming)]);
    const saving = h.f.saveMany([entryReq(h.s, 'Do not save', OTHER)], { expectedRelatedItems });
    // Were either array captured by reference, this could update the guard to the arriving override or remove it entirely.
    guard.items.push({ item: OVERRIDE, factIds: [incoming.id] });
    expectedRelatedItems.length = 0;
    lock.release();
    await lock.holder;
    expect((await received).stored).toContain(incoming.id);
    expect(h.f.snapshot()!.model.status.get(incoming.id)).toEqual({ kind: 'accepted' });
    expect(await saving).toEqual({ ok: false, reason: 'refused', detail: 'stale-item' });
    expect(await h.e.store.meta(META.counter)).toBe(beforeCounter);
    expect(itemOf(h.f.snapshot(), h.owner, OTHER)).toBeUndefined();
    await h.f.close();
  });

  it.each(['join-change', 'related-edit', 'tombstone'] as const)('refuses %s queued after the related set was captured', async (change) => {
    const h = await setup();
    expect((await h.f.save(h.override())).ok).toBe(true);
    const guard = h.expected();
    const lock = h.hold();
    const changed = h.f.save({ ...h.override(), content: change === 'tombstone' ? { type: 'cal.override', item: OVERRIDE, op: 'tombstone' }
      : { type: 'cal.override', item: OVERRIDE, op: 'edit', set: change === 'join-change' ? { event_id: OTHER } : { summary: 'Changed while editing' } } });
    const saving = h.f.saveMany([entryReq(h.s, 'Do not save', OTHER)], { expectedRelatedItems: [guard] });
    lock.release();
    await lock.holder;
    expect((await changed).ok).toBe(true);
    const afterChange = await h.e.store.meta(META.counter);
    expect(await saving).toEqual({ ok: false, reason: 'refused', detail: 'stale-item' });
    expect(await h.e.store.meta(META.counter)).toBe(afterChange);
    expect(itemOf(h.f.snapshot(), h.owner, OTHER)).toBeUndefined();
    if (change === 'join-change') expect(h.expected().items).toEqual([]);
    if (change === 'tombstone') {
      expect(h.expected().items).toHaveLength(1); // consistent with editor capture: accepted tombstones are existing state
      expect((await h.f.saveMany([entryReq(h.s, 'Observed tombstone is stable', OTHER)], { expectedRelatedItems: [h.expected()] })).ok).toBe(true);
    }
    await h.f.close();
  });

  it('accepts unchanged unordered sets, snapshots nested caller arrays and ignores unrelated joins', async () => {
    const h = await setup();
    expect((await h.f.saveMany([h.override(), h.override('e5'.repeat(16)), h.override('e6'.repeat(16), OTHER)])).ok).toBe(true);
    expect((await h.f.save({ ...h.override(), content: { type: 'cal.override', item: OVERRIDE, op: 'edit', set: { summary: 'Already observed' } } })).ok).toBe(true);
    const guard = h.expected();
    const items = guard.items.map((item) => ({ ...item, factIds: [...item.factIds].reverse() })).reverse();
    const mutable = { ...guard, items };
    const lock = h.hold();
    const saving = h.f.saveMany([entryReq(h.s, 'Stable set saves', OTHER)], { expectedRelatedItems: [mutable] });
    mutable.field = 'wrong-field';
    items[0]!.factIds.push('ff'.repeat(32));
    items.push({ item: 'ff'.repeat(16), factIds: [] });
    lock.release();
    await lock.holder;
    expect((await saving).ok).toBe(true);
    expect(itemOf(h.f.snapshot(), h.owner, OTHER)?.result.state?.fields.text).toBe('Stable set saves');
    const absent = { ...guard, value: 'ff'.repeat(16), items: [] };
    expect((await h.f.saveMany([entryReq(h.s, 'Empty related set saves', 'e7'.repeat(16))], { expectedRelatedItems: [absent] })).ok).toBe(true);
    await h.f.close();
  });
});

describe('openFathom schema v2 preflight', () => {
  const hash = 'ab'.repeat(32);
  const legacy = { id: hash, type: 'event' as const, ref: hash, relays: { r: { state: 'ok' as const, attempts: 2, nextAt: null } }, needs: ['cd'.repeat(32)], createdAt: 10 };
  it.each(['higher', 'corrupt', 'conflict'] as const)('rejects %s before any store or meta-key write and releases the writer hold', async (failure) => {
    const e = await env(std(), { withFamily: false });
    await e.store.commit({ meta: { [META.schema]: failure === 'higher' ? String(SCHEMA_VERSION + 1) : failure === 'corrupt' ? 'bad' : '1' }, outbox: { put: failure === 'conflict' ? [legacy, { ...legacy, id: `event:${hash}`, needs: [] }] : [legacy] } });
    const before = await e.store.outbox();
    const put = vi.spyOn(e.keyStore, 'put'); const commit = vi.spyOn(e.store, 'commit');
    await expect(open(e)).rejects.toThrow();
    expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(await e.keyStore.get('meta')).toBeNull();
    expect(await e.store.meta(META.metaLock)).toBeNull();
    expect(await e.store.outbox()).toEqual(before);
    const hold = await e.locks.tryHold('fathom-db-' + dbName(e.s.fx.devices.mumPhone.pubkey));
    expect(hold).not.toBeNull(); hold?.release();
  });

  it('rolls back the logical migration before creating keys, retries and reopens idempotently', async () => {
    const e = await env(std(), { withFamily: false });
    const store = memoryStore();
    await store.commit({ meta: { [META.schema]: '1', [META.counter]: '19' }, outbox: { put: [legacy] } });
    store.hooks.beforeComplete = () => { throw new Error('migration interrupted'); };
    const put = vi.spyOn(e.keyStore, 'put');
    await expect(open({ ...e, store })).rejects.toThrow('migration interrupted');
    expect(put).not.toHaveBeenCalled();
    expect(await store.meta(META.schema)).toBe('1');
    expect(await store.outbox()).toEqual([legacy]);
    store.hooks.beforeComplete = undefined;
    const first = await open({ ...e, store });
    expect(await store.meta(META.schema)).toBe(String(SCHEMA_VERSION));
    expect(await store.meta(META.counter)).toBe('19');
    expect(await store.outbox()).toEqual([{ ...legacy, id: `event:${hash}` }]);
    await first.close();
    const second = await open({ ...e, store });
    expect(second.writable).toBe(true);
    expect(await store.outbox()).toEqual([{ ...legacy, id: `event:${hash}` }]);
    await second.close();
  });
});

describe('provisional core opening cancellation', () => {
  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 2000; i++) {
      if (check()) return;
      await Promise.resolve();
    }
    throw new Error('opening did not reach its deferred operation');
  }
  async function writerIsFree(e: Env): Promise<void> {
    const held = await e.locks.tryHold('fathom-db-' + dbName(e.s.fx.devices.mumPhone.pubkey));
    expect(held).not.toBeNull();
    held?.release();
  }

  it('does not acquire locks, read keys or touch the store for a pre-aborted opening', async () => {
    const e = await env(std());
    const abort = new AbortController();
    abort.abort();
    const hold = vi.spyOn(e.locks, 'tryHold');
    const get = vi.spyOn(e.keyStore, 'get');
    const meta = vi.spyOn(e.store, 'meta');
    await expect(open(e, 'mumPhone', NOW, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(hold).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(meta).not.toHaveBeenCalled();
  });

  it('rejects before a blocked writer-hold acquisition returns and releases its late hold once', async () => {
    const e = await env(std());
    const abort = new AbortController();
    const release = vi.fn();
    let finish!: (held: { release(): void }) => void;
    const locks = { ...e.locks, tryHold: () => new Promise<{ release(): void }>((done) => { finish = done; }) };
    const pending = open(e, 'mumPhone', NOW, { locks, signal: abort.signal });
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    abort.abort();
    await cancelled;
    expect(release).not.toHaveBeenCalled();
    finish({ release });
    await until(() => release.mock.calls.length === 1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('cancels a queued migration callback before it touches storage and releases the writer hold promptly', async () => {
    const e = await env(std(), { withFamily: false });
    const abort = new AbortController();
    let release!: () => void;
    let waiting = false;
    const writeLock = 'fathom-write-' + dbName(e.s.fx.devices.mumPhone.pubkey);
    const blocking = e.locks.withLock(writeLock, () => new Promise<void>((done) => { release = done; }));
    await until(() => !!release);
    const locks: Locks = { ...e.locks, withLock: (name, fn) => { waiting = true; return e.locks.withLock(name, fn); } };
    const meta = vi.spyOn(e.store, 'meta');
    const put = vi.spyOn(e.keyStore, 'put');
    const commit = vi.spyOn(e.store, 'commit');
    const pending = open(e, 'mumPhone', NOW, { locks, signal: abort.signal });
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => waiting);
    abort.abort();
    await cancelled;
    await writerIsFree(e);
    release();
    await blocking;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(meta).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('wipes a loaded meta key and releases the writer hold while its meta-lock read remains blocked', async () => {
    const e = await env(std());
    const abort = new AbortController();
    const get = e.keyStore.get.bind(e.keyStore);
    let key!: Uint8Array;
    e.keyStore.get = async (name) => { const value = await get(name); if (name === 'meta') key = value!; return value; };
    const meta = e.store.meta.bind(e.store);
    let release!: (value: string | null) => void;
    e.store.meta = (name) => name === META.metaLock ? new Promise((done) => { release = done; }) : meta(name);
    const commit = vi.spyOn(e.store, 'commit');
    const pending = open(e, 'mumPhone', NOW, { signal: abort.signal });
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await until(() => !!release);
    const dispatched = commit.mock.calls.length;
    expect(key.some((b) => b !== 0)).toBe(true);
    abort.abort();
    expect(key).toEqual(new Uint8Array(32));
    await cancelled;
    await writerIsFree(e);
    release(null);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(commit).toHaveBeenCalledTimes(dispatched);
  });

  it('wipes a partial ring, its meta key and private device copy before a later key read returns', async () => {
    const e = await env(std());
    const abort = new AbortController();
    const input = e.s.fx.devices.mumPhone.secretKey;
    let deviceCopy!: Uint8Array;
    const slice = Uint8Array.prototype.slice;
    const copied = vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function (this: Uint8Array, ...args: [number?, number?]) {
      const result = slice.apply(this, args);
      if (this === input) deviceCopy = result;
      return result;
    });
    const get = e.keyStore.get.bind(e.keyStore);
    let root: Uint8Array | null = null;
    let meta: Uint8Array | null = null;
    let release!: (value: Uint8Array) => void;
    e.keyStore.get = async (name) => {
      if (root) return new Promise<Uint8Array>((done) => { release = done; });
      const value = await get(name);
      if (name === 'meta') meta = value;
      if (name.startsWith('root:')) root = value;
      return value;
    };
    const commit = vi.spyOn(e.store, 'commit');
    try {
      const pending = open(e, 'mumPhone', NOW, { signal: abort.signal });
      const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await until(() => !!release);
      const dispatched = commit.mock.calls.length;
      expect(deviceCopy).toEqual(input);
      expect(root!.some((b) => b !== 0)).toBe(true);
      abort.abort();
      expect(deviceCopy).toEqual(new Uint8Array(32));
      expect(root).toEqual(new Uint8Array(32));
      expect(meta).toEqual(new Uint8Array(32));
      expect(input.some((b) => b !== 0)).toBe(true);
      await cancelled;
      await writerIsFree(e);
      const late = new Uint8Array(32).fill(8);
      release(late);
      await until(() => late.every((b) => b === 0));
      expect(commit).toHaveBeenCalledTimes(dispatched);
    } finally {
      copied.mockRestore();
    }
  });

  it('also wipes the private device copy when ordinary startup fails', async () => {
    const e = await env(std());
    const input = e.s.fx.devices.mumPhone.secretKey;
    let deviceCopy!: Uint8Array;
    const slice = Uint8Array.prototype.slice;
    const copied = vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function (this: Uint8Array, ...args: [number?, number?]) {
      const result = slice.apply(this, args);
      if (this === input) deviceCopy = result;
      return result;
    });
    const meta = e.store.meta.bind(e.store);
    e.store.meta = async (name) => { if (name === META.anchor) throw new Error('startup interrupted'); return meta(name); };
    try {
      await expect(open(e)).rejects.toThrow('startup interrupted');
      expect(deviceCopy).toEqual(new Uint8Array(32));
      expect(input.some((b) => b !== 0)).toBe(true);
      await writerIsFree(e);
    } finally {
      copied.mockRestore();
    }
  });

  it('detaches the opening signal after handoff so the live facade keeps its normal close lifecycle', async () => {
    const s = std();
    const e = await env(s, { seed: s.events });
    const abort = new AbortController();
    const f = await open(e, 'mumPhone', NOW, { signal: abort.signal });
    abort.abort();
    expect(f.writable).toBe(true);
    expect(f.snapshot()).not.toBeNull();
    expect((await f.save(entryReq(e.s))).ok).toBe(true);
    await f.close();
    await writerIsFree(e);
  });
});

describe('a signed fact dated beyond the dates there are (spec 05 §3: `created_at` never stops anything)', () => {
  const SAM_ENTRY = '0c'.repeat(16);
  /** The standard family, one good entry of Sam's and one `habit.check` from the same device signed with an absurd time. */
  function world() {
    const s = std();
    const good = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: SAM_ENTRY, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Built a den' } });
    const bad = s.fx.sealWith(s.fx.devices.samPhone, 'sam', 'own', { l: '50', type: 'habit.check', item: '0d'.repeat(16), op: 'create', set: { habit_id: '0e'.repeat(16), date: '2026-01-01' } }, 2, 1e15);
    return { s, good, bad };
  }
  const expectJudged = (f: Fathom, w: ReturnType<typeof world>): void => {
    expect(f.snapshot()!.ledger.status.get(w.bad.id)).toEqual({ kind: 'refused', reason: 'bad-fields' });
    expect(f.snapshot()!.ledger.status.get(w.good.id)).toEqual({ kind: 'accepted' });
    expect(itemOf(f.snapshot(), w.s.fx.people.sam.pubkey, SAM_ENTRY)?.result.state?.fields.text).toBe('Built a den');
  };

  it('is received beside a good one, and the session goes on', async () => {
    const w = world();
    const e = await env(w.s, { seed: w.s.events.filter((ev) => ev.id !== w.good.id) });
    const f = await open(e);
    const r = await f.receive([raw(w.bad), raw(w.good)]);
    expect(r.dropped).toEqual([]);
    expectJudged(f, w);
    expect((await f.save(entryReq(w.s))).ok).toBe(true);
    await f.close();
  });

  it('is stored before its key is here; the root then arrives, and the profile still opens', async () => {
    const w = world();
    const e = await env(w.s, { seed: w.s.events });
    const vault = w.s.fx.vaults.sam;
    const name = rootKeyName(vault.vaultId, rootFingerprint(vault.root));
    await e.keyStore.delete(name);
    const f = await open(e);
    await f.receive([raw(w.bad)]);
    expect(f.snapshot()!.ledger.status.get(w.bad.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    const stored = [...(await e.store.events()), ...(await e.store.parked())].map((row) => row.id);
    expect(stored).toContain(w.bad.id);
    await e.keyStore.put(name, fromHex(vault.root, 32));
    await f.refreshKeys();
    expectJudged(f, w);
    await f.close();
    const again = await open(e);
    expectJudged(again, w);
    await again.close();
  });

  it('is already in the database: the session opens', async () => {
    const w = world();
    const e = await env(w.s, { seed: [...w.s.events, w.bad] });
    const f = await open(e);
    expectJudged(f, w);
    await f.close();
  });
});
