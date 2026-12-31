import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { requireGuardianLock, resetChildPin } from '../../app/child-profile';
import type { DeviceDb } from '../../app/device-db';
import { memoryDeviceDb } from '../../app/device-db-memory';
import * as profiles from '../../app/profiles';
import { createProfile, type ProfileRow } from '../../app/profiles';
import type { SessionKeyStore } from '../../app/runtime-ports';
import { fixedClock, inProcessLocks, insecureSeededRng, type KeyStore } from '../../core/ports';
import { profileKeyStore } from '../../platform/browser/keystore';
import { memoryGraceSlots } from '../../platform/browser/keystore-storage';
import { changeLock, setLock, turnLockOff } from './applock';

// Spec 15 §4: whatever order two tabs change one profile's lock in, and wherever one of them stops, the row never says `pin` over a store that has no PIN or holds a
// passphrase (the lock screen of such a row takes digits only, and would refuse the right secret for good), and never claims a lock the store lacks. Test PINs are 123456.

const fx = makeFixtureFamily();
const deps = { rng: insecureSeededRng('applock-two-tabs'), clock: fixedClock(1_800_000_000) };
const PIN = '123456';
const PHRASE = 'a long enough phrase';
/** Timers that never fire: nobody in these tests waits for the other tab longer than it takes. */
const patient = { schedule: () => () => undefined };
const escrow = { get: async () => new Uint8Array(32) } as unknown as KeyStore;
const digits = (s: string): boolean => /^[0-9]+$/.test(s);

type Row = 'none' | 'pin' | 'passphrase';

describe('two tabs, one step at a time, in every order', () => {
  interface World { db: DeviceDb; id: string; held: string | null; locks: ReturnType<typeof inProcessLocks>; childKeys?: boolean }
  interface Tab { db: DeviceDb; ks: SessionKeyStore & Parameters<typeof setLock>[0] & Parameters<typeof changeLock>[0] & Parameters<typeof turnLockOff>[0]; across: { locks: World['locks']; timers: typeof patient }; id: string; world: World }
  type Work = (t: Tab) => Promise<unknown>;

  /** `stopAt`: the tab is killed as it makes that call, so that call and every later one fail. `late`: its store writes land and then throw. */
  interface Fault { stopAt?: number; late?: boolean }

  async function world(row: Row, held: string | null): Promise<World> {
    const db = memoryDeviceDb();
    const p = await createProfile(db, deps, { person: fx.people.mum.pubkey, device: fx.devices.mumPhone.pubkey, role: 'child', name: 'Sam', colour: 'blue', lock: row });
    return { db, id: p.id, held, locks: inProcessLocks() };
  }

  /** One tab's view of the shared store and registry: every call waits at `gate` until the test lets it go on. */
  function tab(w: World, gate: () => Promise<void>, fault: Fault): Tab {
    let calls = 0;
    const step = async <T>(run: () => T | Promise<T>): Promise<T> => {
      calls++;
      await gate();
      if (fault.stopAt !== undefined && calls >= fault.stopAt) throw new Error('stopped');
      return run();
    };
    const land = (next: string | null): void => {
      w.held = next;
      if (fault.late) throw new Error('late');
    };
    const strong = (s: string, kind: 'pin' | 'passphrase'): void => {
      if (kind === 'pin' ? !/^[0-9]{6,}$/.test(s) : [...s].length < 10) throw Object.assign(new Error('weak'), { name: 'WeakPin' });
    };
    const ks = {
      isProtected: () => w.held !== null,
      keyState: () => step(() => (w.held === null ? 'grace' : 'protected')),
      setPin: (s: string, kind: 'pin' | 'passphrase') => step(() => { strong(s, kind); land(s); }),
      clearPin: () => step(() => land(null)),
      changePin: (current: string, next: string, kind: 'pin' | 'passphrase') => step(() => { strong(next, kind); if (w.held !== current) return false; land(next); return true; }),
      unlockPin: (s: string) => step(() => w.held === s),
      lock: () => undefined,
    } as unknown as Tab['ks'];
    const db = new Proxy(w.db, { get: (t, name, r) => (name === 'profile' || name === 'updateProfile' ? (...a: unknown[]) => step(() => (t[name] as (...x: unknown[]) => Promise<unknown>)(...a)) : Reflect.get(t, name, r)) });
    return { db, ks, across: { locks: w.locks, timers: patient }, id: w.id, world: w };
  }

  const WORK: Record<string, Work> = {
    'turn off': (t) => turnLockOff(t.ks, t.db, { id: t.id }, PIN, t.across),
    'turn off a passphrase': (t) => turnLockOff(t.ks, t.db, { id: t.id }, PHRASE, t.across),
    'PIN to passphrase': (t) => changeLock(t.ks, t.db, t.id, PIN, PHRASE, 'passphrase', t.across),
    'PIN to passphrase, wrong PIN': (t) => changeLock(t.ks, t.db, t.id, '654321', PHRASE, 'passphrase', t.across),
    'passphrase to PIN': (t) => changeLock(t.ks, t.db, t.id, PHRASE, PIN, 'pin', t.across),
    'set a PIN': (t) => setLock(t.ks, t.db, t.id, PIN, 'pin', t.across),
    'set a passphrase': (t) => setLock(t.ks, t.db, t.id, PHRASE, 'passphrase', t.across),
    'reset to a PIN': (t) => resetChildPin({ db: t.db, openChildKeyStore: async () => t.ks, ...t.across }, escrow, t.id, { secret: PIN, kind: 'pin' }),
    'reset to a passphrase': (t) => resetChildPin({ db: t.db, openChildKeyStore: async () => t.ks, ...t.across }, escrow, t.id, { secret: PHRASE, kind: 'passphrase' }),
    'reset to no lock': (t) => resetChildPin({ db: t.db, openChildKeyStore: async () => t.ks, ...t.across }, escrow, t.id, null),
    'open with the PIN': (t) => profiles.healLockRow({ db: t.db, ...t.across }, t.id, PIN, t.ks),
  };
  const STARTS: readonly (readonly [Row, string | null])[] = [['none', null], ['pin', PIN], ['passphrase', PHRASE], ['none', PIN], ['none', PHRASE], ['passphrase', PIN]];

  /** Runs all to their end, letting one waiting call go at a time: `order[i]` says which when several wait. The fault is the first tab's. Returns how many could have gone at each step. */
  async function play(w: World, works: readonly Work[], fault: Fault, order: readonly number[]): Promise<number[]> {
    const waiting: ((() => void) | null)[] = works.map(() => null);
    const gateOf = (i: number) => (): Promise<void> => new Promise<void>((go) => { waiting[i] = go; });
    let ended = 0;
    const run = (work: Work, i: number, f: Fault): void => void work(tab(w, gateOf(i), f)).then(() => ended++, () => ended++);
    works.forEach((work, i) => run(work, i, i === 0 ? fault : {}));
    const width: number[] = [];
    for (;;) {
      await new Promise<void>((r) => setImmediate(r));
      const ready = waiting.flatMap((go, i) => (go === null ? [] : [i]));
      if (ready.length === 0) {
        expect(ended, 'every tab came to an end').toBe(works.length);
        return width;
      }
      const i = ready[order[width.length] ?? 0]!;
      width.push(ready.length);
      const go = waiting[i]!;
      waiting[i] = null;
      go();
    }
  }

  const FAULTS: readonly Fault[] = [{}, { late: true }, ...[1, 2, 3, 4, 5, 6].map((stopAt) => ({ stopAt }))];

  /** Every order of the calls' steps, from every row and store a stop can leave, with the first tab stopping or failing at each point. `bad` judges what is left. */
  async function sweep(works: readonly Work[], bad: (w: World, row: ProfileRow) => boolean, starts = STARTS, faults = FAULTS): Promise<void> {
    for (const [row, held] of starts) for (const fault of faults) {
      let order: number[] | null = [];
      while (order !== null) {
        const w = await world(row, held);
        const width = await play(w, works, fault, order);
        const now = (await w.db.profile(w.id))!;
        if (bad(w, now)) throw new Error(`from ${row} over ${held}, ${JSON.stringify(fault)}, order ${order.join('')}: the row says ${now.lock} over ${w.held}`);
        // The next order: the last step where the other tab could have gone instead.
        const taken: number[] = width.map((_, i) => order![i] ?? 0);
        let last = width.length - 1;
        while (last >= 0 && taken[last]! + 1 >= width[last]!) last--;
        order = last < 0 ? null : [...taken.slice(0, last), taken[last]! + 1];
      }
    }
  }
  const cannotAnswer = (w: World, row: ProfileRow): boolean => (row.lock === 'pin' ? w.held === null || !digits(w.held) : row.lock === 'passphrase' && w.held === null);

  it.each(Object.keys(WORK).flatMap((a) => Object.keys(WORK).map((b) => [a, b] as const)))('%s, and %s', async (a, b) => {
    await sweep([WORK[a]!, WORK[b]!], cannotAnswer);
  }, 30_000);

  // Spec 15 §3: a guardian's profile that holds a child's keys has a lock. The add-a-child makes the keys once `requireGuardianLock` lets it go on.
  const ADD: Work = async (t) => { await requireGuardianLock(t.db, t.id, t.across); t.world.childKeys = true; };
  const unlocked = (w: World, row: ProfileRow): boolean => cannotAnswer(w, row) || (w.childKeys === true && (w.held === null || !row.lockRequired));
  it.each(Object.keys(WORK).filter((name) => !name.startsWith('reset')))('an add-a-child makes no key once the lock is going, whichever writes first: %s', async (name) => {
    await sweep([ADD, WORK[name]!], unlocked);
    await sweep([WORK[name]!, ADD], unlocked);
  }, 30_000);
  it.each([true, false])('two add-a-childs while the lock is turned off: the one that is refused does not take off the mark the other made its keys behind (taking turns: %s)', async (turns) => {
    const add: Work = turns ? ADD : async (t) => { await requireGuardianLock(t.db, t.id); t.world.childKeys = true; };
    await sweep([add, add, WORK['turn off']!], unlocked, [['pin', PIN]], [{}]);
  }, 60_000);
});

describe("two tabs over the browser's own KeyStore", () => {
  /** One profile locked with the PIN, open in two tabs; `load` is another page load over the same storage. */
  async function real() {
    const db = memoryDeviceDb();
    const p = await createProfile(db, deps, { person: fx.people.mum.pubkey, device: fx.devices.mumPhone.pubkey, role: 'child', name: 'Sam', colour: 'blue' });
    const map = new Map<string, string>(), slots = memoryGraceSlots(), fail = { graceClear: false, burn: false };
    const grace: typeof slots = { ...slots, slot: (ns) => { const s = slots.slot(ns); return { ...s, clear: async () => { if (fail.graceClear) throw new Error('no clear'); await s.clear(); } }; } };
    const across = { locks: inProcessLocks(), timers: patient };
    const at = { idb: new IDBFactory(), profileId: p.id, grace, locks: across.locks, rp: { rpId: 'fathom.test', rpName: 'Fathom' }, strings: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => { if (fail.burn && k.endsWith('pin.encryptedKey')) throw new Error('killed'); map.delete(k); } } };
    const load = () => profileKeyStore(at);
    const a = load(), b = load();
    expect(await a.unlockGrace()).toBe(true);
    await a.put('device', Uint8Array.of(1, 2, 3));
    expect(await setLock(a, db, p.id, PIN, 'pin', across)).toEqual({ ok: true });
    expect(await b.unlockPin(PIN)).toBe(true);
    const lock = async (): Promise<Row> => (await db.profile(p.id))!.lock;
    return { db, id: p.id, a, b, load, across, lock, fail };
  }

  it('a refused change to a passphrase, while the other tab turns the lock off, does not bring the PIN row back', async () => {
    const { db, id, a, b, load, across, lock } = await real();
    let wroteNone!: () => void, aEnded!: () => void;
    const none = new Promise<void>((r) => (wroteNone = r)), ended = new Promise<void>((r) => (aEnded = r));
    // The first tab has looked at the store and is about to write; the second writes its row and is about to clear the PIN.
    const slowA = Object.assign(Object.create(a) as typeof a, { keyState: async () => { const s = await a.keyState(); await none; return s; } });
    const slowB = Object.assign(Object.create(b) as typeof b, { clearPin: async () => { wroteNone(); await ended; await b.clearPin(); } });
    const first = changeLock(slowA, db, id, '654321', PHRASE, 'passphrase', across).finally(aEnded);
    const second = turnLockOff(slowB, db, { id }, PIN, across);
    expect(await first).toEqual({ ok: false, reason: 'wrong' });
    expect(await second).toEqual({ ok: true });
    expect(await lock()).toBe('none');
    expect(await load().unlockGrace()).toBe(true);
  });

  it('the same change to a passphrase sent from both tabs leaves a row that takes the passphrase', async () => {
    const { db, id, a, b, load, across, lock } = await real();
    const both = await Promise.all([a, b].map((ks) => changeLock(ks, db, id, PIN, PHRASE, 'passphrase', across)));
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await lock()).toBe('passphrase');
    expect(await load().unlockPin(PHRASE)).toBe(true);
  });

  it("a guardian's reset to a passphrase that lands and then throws keeps the row that takes it", async () => {
    const { db, id, a, load, across, lock, fail } = await real();
    const openChildKeyStore = async (): Promise<SessionKeyStore> => Object.assign(Object.create(a) as typeof a, { lock: () => undefined });
    fail.graceClear = true;
    await expect(resetChildPin({ db, openChildKeyStore, ...across }, escrow, id, { secret: PHRASE, kind: 'passphrase' })).rejects.toThrow('no clear');
    fail.graceClear = false;
    expect(await load().unlockPin(PHRASE)).toBe(true);
    expect(await lock()).toBe('passphrase');
  });

  it('a change that cannot have its turn says so after a while, and changes nothing', async () => {
    const { db, id, a, load, across, lock } = await real();
    const held = await across.locks.tryHold(profiles.lockChangeName(id));
    const now = { locks: across.locks, timers: { schedule: (_ms: number, fn: () => void) => { queueMicrotask(fn); return () => undefined; } } };
    expect(await changeLock(a, db, id, PIN, PHRASE, 'passphrase', now)).toEqual({ ok: false, reason: 'busy' });
    expect(await turnLockOff(a, db, { id }, PIN, now)).toEqual({ ok: false, reason: 'busy' });
    const openChildKeyStore = async (): Promise<SessionKeyStore> => Object.assign(Object.create(a) as typeof a, { lock: () => undefined });
    expect(await resetChildPin({ db, openChildKeyStore, ...now }, escrow, id, null)).toEqual({ ok: false, reason: 'busy' });
    expect(await lock()).toBe('pin');
    expect(await load().unlockPin(PIN)).toBe(true);
    void held!.release();
    expect(await turnLockOff(a, db, { id }, PIN, across)).toEqual({ ok: true });
  });

  it('a tab stopped as it turns the lock off, with the PIN not gone yet, leaves a store that opens without one: an open with the PIN does not write a lock on the row', async () => {
    const { db, id, a, load, across, lock, fail } = await real();
    const opening = load();
    fail.burn = true;
    expect((await turnLockOff(a, db, { id }, PIN, across)).ok).toBe(false);
    fail.burn = false;
    expect(await lock()).toBe('none');
    expect(await opening.keyState()).toBe('grace');
    expect(await opening.unlockPin(PIN), 'the PIN still opens it').toBe(true);
    await profiles.healLockRow({ db, ...across }, id, PIN, opening);
    expect(await lock()).toBe('none');
    expect(await load().unlockGrace()).toBe(true);
  });

  it("a guardian's reset that waits its turn opens nothing until it has it, and changes nothing if the guardian's profile locked meanwhile", async () => {
    const { db, id, a, load, across, lock } = await real();
    const seen: string[] = [];
    let guardianLocked = false;
    const keys = { get: async () => { seen.push('key'); if (guardianLocked) throw Object.assign(new Error('locked'), { name: 'Locked' }); return new Uint8Array(32); } } as unknown as KeyStore;
    const openChildKeyStore = async (): Promise<SessionKeyStore> => { seen.push('open'); return Object.assign(Object.create(a) as typeof a, { lock: () => undefined }); };
    const held = await across.locks.tryHold(profiles.lockChangeName(id));
    const reset = resetChildPin({ db, openChildKeyStore, ...across }, keys, id, null).then(() => 'done', (e: Error) => e.name);
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    expect(seen).toEqual([]);
    guardianLocked = true;
    void held!.release();
    expect(await reset).toBe('Locked');
    expect(seen).toEqual(['key']);
    expect(await lock()).toBe('pin');
    expect(await load().unlockPin(PIN)).toBe(true);
  });

  it('the lock cannot be turned off between an add-a-child reading the row and marking it', async () => {
    const { db, id, a, load, across } = await real();
    let off: ReturnType<typeof turnLockOff> | null = null;
    const between = new Proxy(db, { get: (t, name, r) => (name === 'updateProfile' ? async (...x: Parameters<DeviceDb['updateProfile']>) => { off ??= turnLockOff(a, db, { id }, PIN, across); return t.updateProfile(...x); } : Reflect.get(t, name, r)) });
    await requireGuardianLock(between, id, across);
    expect(await off).toEqual({ ok: false, reason: 'required' });
    expect(await db.profile(id)).toMatchObject({ lock: 'pin', lockRequired: true });
    expect(await load().unlockPin(PIN)).toBe(true);
  });

  it('an add-a-child that cannot have its turn waits, and marks nothing', async () => {
    const { db, id, across } = await real();
    const held = await across.locks.tryHold(profiles.lockChangeName(id));
    const now = { locks: across.locks, timers: { schedule: (_ms: number, fn: () => void) => { queueMicrotask(fn); return () => undefined; } } };
    await expect(requireGuardianLock(db, id, now)).rejects.toMatchObject({ outcome: { status: 'waiting', cause: 'working' } });
    expect(await db.profile(id)).toMatchObject({ lock: 'pin', lockRequired: false });
    void held!.release();
  });

  it('an add-a-child with no lock to share, stopped by a lock that went, leaves its mark for the next open to clear', async () => {
    const { db, id, a, across } = await real();
    let off = false;
    const between = new Proxy(db, { get: (t, name, r) => (name === 'updateProfile' ? async (...x: Parameters<DeviceDb['updateProfile']>) => { if (!off) expect(await turnLockOff(a, db, { id }, PIN, across)).toEqual({ ok: true }); off = true; return t.updateProfile(...x); } : Reflect.get(t, name, r)) });
    await expect(requireGuardianLock(between, id)).rejects.toMatchObject({ outcome: { status: 'refused', detail: 'needs-guardian-lock' } });
    expect(await db.profile(id)).toMatchObject({ lock: 'none' });
  });
});
