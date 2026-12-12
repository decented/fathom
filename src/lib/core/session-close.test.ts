import { describe, expect, it, vi } from 'vitest';
import { sealedMeta } from '../../../test/sealed-meta';
import { scenario } from '../../../test/fixtures/scenario';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toHex } from './bytes';
import { type VerifiedEvent } from './events/event';
import { readFactTags } from './events/fact-event';
import { wireJson } from './events/wire';
import { epochKeyName, loadKeyRing, rootKeyName } from './keys/keyring';
import { makeFixtureFamily } from '../../../test/fixtures/family';
import { epochId, rootFingerprint, tierKey } from './keys/vault';
import { inProcessLocks, insecureSeededRng, type KeyStore, type Locks, memoryKeyStore } from './ports';
import { CLOSE_WAIT_MS, type Fathom, openFathom } from './session';
import { memoryStore } from './store/memory';
import { type EventRow, META, type Store, type Write } from './store/store';

// Every key `deriveContentKey` hands out, so a test can hold the very arrays a key ring caches (spec 15 §4).
const derived = vi.hoisted(() => ({ keys: [] as Uint8Array[] }));
vi.mock('dominion-protocol', async (orig) => {
  const m = await orig<typeof import('dominion-protocol')>();
  return {
    ...m,
    deriveContentKey: (...a: Parameters<typeof m.deriveContentKey>) => {
      const k = m.deriveContentKey(...a);
      derived.keys.push(k);
      return k;
    },
  };
});

const NOW = 1_800_000_000;
const ITEM = '0a'.repeat(16);
const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

/** A device secret whose `slice` (how the session takes its own copy) reports the copy, so the test can look at it after `close`. */
const copies: Uint8Array[] = [];
class SpyBytes extends Uint8Array {
  override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
    const c = super.slice(start, end);
    copies.push(c);
    return c;
  }
}

interface Rig {
  f: Fathom;
  store: Store;
  loaded: Uint8Array[]; // arrays the key store handed out
  derivedKeys: Uint8Array[];
  deviceCopies: Uint8Array[];
  callerSecret: Uint8Array;
  authoredCount: () => Promise<number>;
  subscriberCalls: number[];
  s: ReturnType<typeof scenario>;
  slowCommit: { on: boolean; started: Promise<void>; release: () => void };
  /** A write that hangs before it seals: the next `readAll` waits for `release`. */
  hungRead: { on: boolean; started: Promise<void>; release: () => void };
  /** The next call of the store method named `method` waits for `release`. */
  hang: { method: string | null; started: Promise<void>; release: () => void };
  /** The clock throws while set, to fail a settle after its rebuild. */
  clockThrows: { on: boolean };
  /** Every `pause` the session asked for; `fire` ends the wait for that many ms. */
  pauses: { ms: number; fire: () => void }[];
  /** While set, `withLock` rejects (a lock manager abort, or a throwing port). */
  lockRejects: { on: boolean };
  /** How many times the writer hold was released. */
  holdReleases: { count: number };
}

async function rig(opts: { closeWaitMs?: number } = {}): Promise<Rig> {
  const s = scenario();
  s.standardFamily();
  const mum = s.fx.devices.mumPhone;
  const inner = memoryStore();
  const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
    const t = readFactTags(ev)!;
    return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t.tierId, c: t.counter, authored, storedAt: 0 };
  };
  const mem = memoryKeyStore();
  await inner.commit({
    events: { put: s.events.map((e) => rowOf(e, e.pubkey === mum.pubkey)) },
    meta: await sealedMeta(mem, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
  });

  // A commit that can be held back, to have a write in flight when `close` is called.
  let release!: () => void;
  let startedResolve!: () => void;
  const slowCommit = { on: false, started: new Promise<void>((r) => (startedResolve = r)), release: () => release() };
  const gate = new Promise<void>((r) => (release = r));
  let releaseRead!: () => void;
  let startedReadResolve!: () => void;
  const hungRead = { on: false, started: new Promise<void>((r) => (startedReadResolve = r)), release: () => releaseRead() };
  const readGate = new Promise<void>((r) => (releaseRead = r));
  let releaseHang!: () => void;
  let startedHangResolve!: () => void;
  const hangGate = new Promise<void>((r) => (releaseHang = r));
  const hang = { method: null as string | null, started: new Promise<void>((r) => (startedHangResolve = r)), release: () => releaseHang() };
  const store = new Proxy(inner, {
    get(target, key) {
      if (typeof key === 'string' && key === hang.method) {
        return async (...a: unknown[]) => {
          hang.method = null;
          startedHangResolve();
          await hangGate;
          return (Reflect.get(target, key) as (...x: unknown[]) => unknown).apply(target, a);
        };
      }
      if (key === 'readAll') {
        return async () => {
          if (hungRead.on) {
            hungRead.on = false;
            startedReadResolve();
            await readGate;
          }
          return target.readAll();
        };
      }
      if (key === 'commit') {
        return async (w: Write) => {
          if (slowCommit.on) {
            slowCommit.on = false;
            startedResolve();
            await gate;
          }
          return target.commit(w);
        };
      }
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });

  for (const v of Object.values(s.fx.vaults)) await mem.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const loaded: Uint8Array[] = [];
  const keyStore: KeyStore = {
    get: async (name) => {
      const v = await mem.get(name);
      if (v) loaded.push(v);
      return v;
    },
    put: (n, v) => mem.put(n, v),
    delete: (n) => mem.delete(n),
  };

  derived.keys.length = 0;
  copies.length = 0;
  const clockThrows = { on: false };
  const pauses: Rig['pauses'] = [];
  const lockRejects = { on: false }, holdReleases = { count: 0 }, baseLocks = inProcessLocks();
  const locks: Locks = {
    withLock: (name, fn) => (lockRejects.on ? Promise.reject(new Error('lock manager aborted')) : baseLocks.withLock(name, fn)),
    tryHold: async (name) => { const h = await baseLocks.tryHold(name); return h && { release() { holdReleases.count++; h.release(); } }; },
  };
  const device = { pubkey: mum.pubkey, secretKey: SpyBytes.from(mum.secretKey) };
  const f = await openFathom({
    store,
    keyStore,
    locks,
    clock: { nowSeconds: () => { if (clockThrows.on) throw new Error('clock failed'); return NOW; } },
    rng: insecureSeededRng('close-test'),
    device,
    person: s.fx.people.mum.pubkey,
    signer: null,
    pause: (ms: number) => new Promise<void>((resolve) => pauses.push({ ms, fire: resolve })),
    ...(opts.closeWaitMs !== undefined ? { closeWaitMs: opts.closeWaitMs } : {}),
  });
  const subscriberCalls: number[] = [];
  return { f, store: inner, callerSecret: device.secretKey, authoredCount: async () => (await inner.readAll()).events.filter((e) => e.authored).length, loaded, derivedKeys: derived.keys, deviceCopies: copies, subscriberCalls, s, slowCommit, hungRead, hang, clockThrows, pauses, lockRejects, holdReleases };
}

const entryReq = (s: ReturnType<typeof scenario>, text = 'hello') => ({
  vaultOwner: s.fx.people.mum.pubkey,
  tierName: 'private' as const,
  content: { type: 'entry' as const, item: ITEM, op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } },
});

describe('Fathom.close (spec 15 §3-§4)', () => {
  it('zeroes every key the session held, including superseded key rings (15 §4)', async () => {
    const r = await rig();
    // Saving rebuilds, so several rings have come and gone by now.
    expect((await r.f.save(entryReq(r.s))).ok).toBe(true);
    expect(r.loaded.length).toBeGreaterThan(0);
    expect(r.derivedKeys.length).toBeGreaterThan(0);
    expect(r.deviceCopies.length).toBeGreaterThan(0);
    expect(r.loaded.some((k) => !isZero(k))).toBe(true);
    await r.f.close();
    for (const k of [...r.loaded, ...r.derivedKeys, ...r.deviceCopies]) expect(isZero(k)).toBe(true);
  });

  it('does not touch the caller\'s device key array (15 §3: the app owns what it passed in)', async () => {
    const r = await rig();
    await r.f.close();
    expect(r.callerSecret.some((x) => x !== 0)).toBe(true);
    expect(r.deviceCopies.every(isZero)).toBe(true);
  });

  it('drops the snapshot and refuses afterwards (15 §3 switching clears memory)', async () => {
    const r = await rig();
    expect(r.f.snapshot()).not.toBeNull();
    const before = await r.authoredCount();
    await r.f.close();
    expect(r.f.snapshot()).toBeNull();
    expect(r.f.writable).toBe(false);
    expect(await r.f.save(entryReq(r.s))).toEqual({ ok: false, reason: 'not-writer' });
    expect(await r.f.saveMany([entryReq(r.s)])).toEqual({ ok: false, reason: 'not-writer' });
    expect((await r.f.receive([])).stored).toEqual([]);
    expect(await r.f.batchDue()).toBe(false);
    expect(await r.f.requestBatch()).toBeNull();
    expect(await r.f.blob('ab'.repeat(32))).toBeNull();
    expect((await r.f.receiveBlobs([{ sha256: 'ab'.repeat(32), bytes: new Uint8Array(1) }])).dropped[0]?.reason).toBe('not-writer');
    await expect(r.f.setFamily({ anchor: r.s.fx.people.mum.pubkey, familyId: r.s.fx.familyId, records: r.s.fx.recordEvents })).rejects.toThrow(/closed/);
    // Nothing was written after close.
    expect(await r.authoredCount()).toBe(before);
  });

  it('lets a write in flight finish before it returns, and refuses one that comes later (05 §4 one writer)', async () => {
    const r = await rig();
    const before = await r.authoredCount();
    r.slowCommit.on = true;
    const saving = r.f.save(entryReq(r.s, 'in flight'));
    await r.slowCommit.started;
    let closed = false;
    const closing = r.f.close().then(() => (closed = true));
    const late = r.f.save(entryReq(r.s, 'too late'));
    await new Promise((res) => setTimeout(res, 20));
    expect(closed).toBe(false); // still waiting for the commit
    r.slowCommit.release();
    const saved = await saving;
    await closing;
    expect(saved.ok).toBe(true);
    expect(await late).toEqual({ ok: false, reason: 'not-writer' });
    expect(await r.authoredCount()).toBe(before + 1);
    // The key material was zeroed after the write finished, not under it.
    for (const k of [...r.loaded, ...r.derivedKeys, ...r.deviceCopies]) expect(isZero(k)).toBe(true);
  });

  it('waits for a hung write only as long as the bound, then zeroes anyway; the write fails with no-key (15 §3-§4)', async () => {
    const r = await rig({ closeWaitMs: 1234 });
    const before = await r.authoredCount();
    expect((await r.f.save(entryReq(r.s, 'warm up'))).ok).toBe(true); // several rings and key copies exist by now
    const mark = r.pauses.length;
    r.hungRead.on = true;
    const saving = r.f.save(entryReq(r.s, 'stuck'));
    await r.hungRead.started;
    let closed = false;
    const closing = r.f.close().then(() => (closed = true));
    await new Promise((res) => setTimeout(res, 20));
    expect(closed).toBe(false); // inside the bound the close still waits for the write
    const wait = r.pauses.slice(mark).find((p) => p.ms === 1234);
    expect(wait).toBeDefined();
    wait!.fire(); // the bound is up
    await closing;
    expect(closed).toBe(true);
    for (const k of [...r.loaded, ...r.derivedKeys, ...r.deviceCopies]) expect(isZero(k)).toBe(true);
    expect(r.f.snapshot()).toBeNull();
    // The write was never cut off; it fails because the key is gone, and stores nothing more.
    r.hungRead.release();
    expect(await saving).toEqual({ ok: false, reason: 'no-key' });
    expect(await r.authoredCount()).toBe(before + 1);
    expect(r.f.snapshot()).toBeNull();
  });

  it('a save stuck in a blob read when the bound runs out returns no-key and commits nothing (05 §4 one writer)', async () => {
    const r = await rig({ closeWaitMs: 50 });
    const before = await r.authoredCount();
    const bytes = new Uint8Array([7, 8, 9]);
    r.hang.method = 'blob';
    const saving = r.f.save({ ...entryReq(r.s, 'with a photo'), blobs: [{ sha256: toHex(sha256(bytes)), bytes }] });
    await r.hang.started;
    const mark = r.pauses.length;
    const closing = r.f.close();
    r.pauses.slice(mark).find((p) => p.ms === 50)!.fire();
    await closing;
    r.hang.release(); // the save resumes after the wipe and the release of the hold
    expect(await saving).toEqual({ ok: false, reason: 'no-key' });
    expect(await r.authoredCount()).toBe(before);
    expect((await r.store.readAll()).blobHashes).toEqual([]);
  });

  it('receiveBlobs stuck when the bound runs out stores nothing', async () => {
    const r = await rig({ closeWaitMs: 50 });
    const bytes = new Uint8Array([4, 5, 6]);
    const sha = toHex(sha256(bytes));
    r.hang.method = 'blobsHeld';
    const receiving = r.f.receiveBlobs([{ sha256: sha, bytes }]);
    await r.hang.started;
    const mark = r.pauses.length;
    const closing = r.f.close();
    r.pauses.slice(mark).find((p) => p.ms === 50)!.fire();
    await closing;
    r.hang.release();
    expect(await receiving).toEqual({ stored: [], dropped: [{ sha256: sha, reason: 'not-writer' }] });
    expect((await r.store.readAll()).blobHashes).toEqual([]);
  });

  it('uses a 5 s bound when none is given, and a write that finishes inside it is not cut short', async () => {
    const r = await rig();
    r.hungRead.on = true;
    const saving = r.f.save(entryReq(r.s));
    await r.hungRead.started;
    const closing = r.f.close();
    expect(r.pauses.some((p) => p.ms === CLOSE_WAIT_MS)).toBe(true);
    r.hungRead.release();
    expect((await saving).ok).toBe(true); // finished inside the bound: nothing was cut short
    await closing;
  });

  it('fires no listener after close, and drops the ones it had', async () => {
    const r = await rig();
    const seen: unknown[] = [];
    r.f.subscribe((x) => seen.push(x));
    r.f.onErased((x) => seen.push(x));
    await r.f.close();
    const late = vi.fn();
    const off = r.f.subscribe(late);
    r.f.onErased(late);
    off();
    expect(seen).toHaveLength(0);
    expect(late).not.toHaveBeenCalled();
  });

  it('zeroes the keys and releases the writer hold even when the write lock rejects (15 §3, 05 §4)', async () => {
    const r = await rig();
    expect((await r.f.save(entryReq(r.s))).ok).toBe(true);
    r.lockRejects.on = true;
    await expect(r.f.close()).rejects.toThrow('lock manager aborted');
    for (const k of [...r.loaded, ...r.derivedKeys, ...r.deviceCopies]) expect(isZero(k)).toBe(true);
    expect(r.f.snapshot()).toBeNull();
    expect(r.holdReleases.count).toBe(1);
  });

  it('releases the writer hold even when the wipe itself throws (05 §4)', async () => {
    const r = await rig();
    for (const c of r.deviceCopies) Object.defineProperty(c, 'fill', { value: () => { throw new Error('wipe failed'); } });
    await expect(r.f.close()).rejects.toThrow('wipe failed');
    expect(r.holdReleases.count).toBe(1);
  });

  it('is harmless twice, and at once (the same completion)', async () => {
    const r = await rig();
    const a = r.f.close();
    const b = r.f.close();
    expect(b).toBe(a);
    await Promise.all([a, b]);
    await r.f.close();
    expect(r.f.snapshot()).toBeNull();
  });
});

describe('a ring built by a settle that fails is zeroed (spec 15 §3)', () => {
  it('zeroes the ring when the settle throws after its rebuild and before the commit', async () => {
    const r = await rig();
    const had = r.derivedKeys.length;
    r.clockThrows.on = true; // `settleOnce` reads the clock right after the rebuild
    await expect(r.f.setFamily({ anchor: r.s.fx.people.mum.pubkey, familyId: r.s.fx.familyId, records: r.s.fx.recordEvents })).rejects.toThrow('clock failed');
    r.clockThrows.on = false;
    const fresh = r.derivedKeys.slice(had);
    expect(fresh.length).toBeGreaterThan(0); // the failed pass did build a ring and derive keys
    for (const k of fresh) expect(isZero(k)).toBe(true);
    // The session carries on with the ring it had.
    expect(r.f.snapshot()).not.toBeNull();
    expect((await r.f.save(entryReq(r.s))).ok).toBe(true);
  });
});

describe('Fathom.close: caches (spec 15 §3)', () => {
  it('empties the opened-fact cache, which held decrypted content', async () => {
    // The cache is the Map that receives opened facts; watch every Map `set` of an open result.
    const seen = new Set<Map<unknown, unknown>>();
    const set = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      if (typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === true && 'fact' in v) seen.add(this);
      return set.call(this, k, v);
    });
    let r: Rig;
    try {
      r = await rig();
      await r.f.save(entryReq(r.s));
    } finally {
      spy.mockRestore();
    }
    expect(seen.size).toBe(1);
    const cache = [...seen][0]!;
    expect(cache.size).toBeGreaterThan(0);
    await r.f.close();
    expect(cache.size).toBe(0);
  });
});

describe('KeyRing.close (spec 15 §4)', () => {
  it('zeroes roots, epoch keys and derived keys, and then gives no key', async () => {
    const f = makeFixtureFamily();
    const mem = memoryKeyStore();
    const vault = f.record.vaults.find((v) => v.pubkey === f.vaults.sam.owner)!;
    await mem.put(rootKeyName(vault.vaultId, rootFingerprint(f.vaults.sam.root)), fromHex(f.vaults.sam.root, 32));
    const mumTier = f.vaults.mum.tiers.private!;
    const mumEp = epochId(1, f.vaults.mum.root);
    await mem.put(epochKeyName(mumTier, mumEp), tierKey(f.vaults.mum.root, mumEp, mumTier));
    const loaded: Uint8Array[] = [];
    const keyStore: KeyStore = {
      get: async (n) => {
        const v = await mem.get(n);
        if (v) loaded.push(v);
        return v;
      },
      put: (n, v) => mem.put(n, v),
      delete: (n) => mem.delete(n),
    };
    const ring = await loadKeyRing({ records: [f.record], keyStore, record: f.record, vaultConfigs: new Map() });
    derived.keys.length = 0;
    const samTier = f.vaults.sam.tiers.own!;
    const samEp = epochId(1, f.vaults.sam.root);
    expect(ring.keyFor(samTier, samEp)).not.toBeNull(); // fills the derived cache
    expect(ring.keyFor(mumTier, mumEp)).not.toBeNull(); // from the delivered epoch key
    expect(derived.keys.length).toBeGreaterThan(0);
    expect(loaded.filter((k) => !isZero(k)).length).toBeGreaterThanOrEqual(2);
    ring.close();
    ring.close();
    for (const k of [...loaded, ...derived.keys]) expect(isZero(k)).toBe(true);
    expect(ring.keyFor(samTier, samEp)).toBeNull();
    expect(ring.keyFor(mumTier, mumEp)).toBeNull();
    expect(ring.writeTier(f.vaults.sam.owner, 'own')).toBeNull();
    expect(ring.hasRoot(vault.vaultId)).toBe(false);
    expect(ring.hasCurrentRoot(vault.vaultId)).toBe(false);
  });
});
