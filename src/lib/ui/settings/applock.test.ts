import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { createProfile, updateProfile } from '../../app/profiles';
import type { DeviceDb } from '../../app/device-db';
import { fixedClock, inProcessLocks, insecureSeededRng } from '../../core/ports';
import { profileKeyStore } from '../../platform/browser/keystore';
import { memoryGraceSlots } from '../../platform/browser/keystore-storage';
import { biometricControls, changeLock, lookAtBiometrics, secretProblem, setLock, stopBiometric, turnLockOff, useBiometric } from './applock';

// Spec 15 §4: a PIN is 6 or more digits, a passphrase 10 or more characters; the test PIN is 123456.

const fx = makeFixtureFamily();
/** No other tab: nothing here waits. */
const across = { locks: inProcessLocks(), timers: { schedule: () => () => undefined } };
const deps = { rng: insecureSeededRng('applock'), clock: fixedClock(1_800_000_000) };

/** A KeyStore that remembers one secret, as keystore-kit does. */
function fakeKs() {
  let secret: string | null = null;
  const weak = (s: string, kind: 'pin' | 'passphrase'): boolean => !(kind === 'pin' ? /^[0-9]{6,}$/.test(s) : [...s].length >= 10);
  return {
    get secret() {
      return secret;
    },
    async setPin(s: string, kind: 'pin' | 'passphrase') {
      if (weak(s, kind)) throw Object.assign(new Error('weak'), { name: 'WeakPin' });
      secret = s;
    },
    async changePin(current: string, next: string, kind: 'pin' | 'passphrase') {
      if (current !== secret) return false;
      if (weak(next, kind)) throw Object.assign(new Error('weak'), { name: 'WeakPin' });
      secret = next;
      return true;
    },
    async clearPin() {
      secret = null;
    },
    isProtected: () => secret !== null,
    keyState: async () => (secret === null ? ('grace' as const) : ('protected' as const)),
  };
}

async function world(lockRequired = false) {
  const db = memoryDeviceDb();
  const p = await createProfile(db, deps, { person: fx.people.mum.pubkey, device: fx.devices.mumPhone.pubkey, role: 'guardian', name: 'Mum', colour: 'blue', lockRequired });
  return { db, p, ks: fakeKs() };
}

describe('secretProblem', () => {
  it('a PIN is at least six digits, a passphrase at least ten characters, and the two entries match', () => {
    expect(secretProblem('12345', '12345', 'pin')).toBe('weak');
    expect(secretProblem('12345a', '12345a', 'pin')).toBe('weak');
    expect(secretProblem('123456', '123457', 'pin')).toBe('mismatch');
    expect(secretProblem('123456', '123456', 'pin')).toBeNull();
    expect(secretProblem('short one', 'short one', 'passphrase')).toBe('weak');
    expect(secretProblem('a long enough phrase', 'a long enough phrase', 'passphrase')).toBeNull();
  });
});

describe('the app lock', () => {
  it('Set a lock refuses a store that already holds a PIN, whatever its row says, and changes nothing', async () => {
    const { db, p, ks } = await world();
    await ks.setPin('123456', 'pin'); // a PIN under a row saying none
    expect((await db.profile(p.id))?.lock).toBe('none');
    expect(await setLock(ks, db, p.id, '654321', 'pin', across)).toEqual({ ok: false, reason: 'error' });
    expect(ks.secret).toBe('123456');
    expect((await db.profile(p.id))?.lock).toBe('none');
  });

  it('sets, changes (needing the current one) and turns off, and the registry row follows', async () => {
    const { db, p, ks } = await world();
    expect(await setLock(ks, db, p.id, '123456', 'pin', across)).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('pin');
    expect(await changeLock(ks, db, p.id, '000000', '654321', 'pin', across)).toEqual({ ok: false, reason: 'wrong' });
    expect(await changeLock(ks, db, p.id, '123456', 'a long enough phrase', 'passphrase', across)).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('passphrase');
    const row = (await db.profile(p.id))!;
    expect(await turnLockOff(ks, db, row, 'wrong wrong wrong', across)).toEqual({ ok: false, reason: 'wrong' });
    expect(ks.secret).toBe('a long enough phrase');
    expect(await turnLockOff(ks, db, row, 'a long enough phrase', across)).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('none');
    expect(ks.secret).toBeNull();
  });

  it('refuses a weak secret and leaves the row alone', async () => {
    const { db, p, ks } = await world();
    expect(await setLock(ks, db, p.id, '123', 'pin', across)).toEqual({ ok: false, reason: 'weak' });
    expect((await db.profile(p.id))?.lock).toBe('none');
  });

  it('cannot be turned off while the profile is marked as required: a child profile on this device makes it mandatory (spec 15 §3)', async () => {
    const { db, p, ks } = await world(true);
    await setLock(ks, db, p.id, '123456', 'pin', across);
    expect(await turnLockOff(ks, db, (await db.profile(p.id))!, '123456', across)).toEqual({ ok: false, reason: 'required' });
    expect((await db.profile(p.id))?.lock).toBe('pin');
  });

  it('reads the row as it is now, not as the screen last saw it: a lock made mandatory in another tab stays on', async () => {
    const { db, p, ks } = await world();
    await setLock(ks, db, p.id, '123456', 'pin', across);
    const stale = (await db.profile(p.id))!;
    await updateProfile(db, p.id, { lockRequired: true }); // another tab added a child
    expect(await turnLockOff(ks, db, stale, '123456', across)).toEqual({ ok: false, reason: 'required' });
    expect(ks.secret).toBe('123456');
    expect((await db.profile(p.id))?.lock).toBe('pin');
  });

  it('a lock that became mandatory while the PIN was being checked stays on, and the row goes back', async () => {
    const { db, p, ks } = await world();
    await setLock(ks, db, p.id, '123456', 'pin', across);
    const slow = { ...ks, changePin: async (...a: Parameters<typeof ks.changePin>) => { const ok = await ks.changePin(...a); await updateProfile(db, p.id, { lockRequired: true }); return ok; } };
    expect(await turnLockOff(slow, db, (await db.profile(p.id))!, '123456', across)).toEqual({ ok: false, reason: 'required' });
    expect(ks.secret).toBe('123456');
    expect(await db.profile(p.id)).toMatchObject({ lock: 'pin', lockRequired: true });
  });

  it('an old row that says a PIN is not proof of one: off in another tab already is off', async () => {
    const { db, p, ks } = await world();
    await setLock(ks, db, p.id, '123456', 'pin', across);
    const stale = (await db.profile(p.id))!;
    expect(await turnLockOff(ks, db, stale, '123456', across)).toEqual({ ok: true });
    expect(await turnLockOff(ks, db, stale, '123456', across)).toEqual({ ok: true });
  });

  it('is the guardian\'s own choice again once the app has cleared the mark (the last child profile is gone)', async () => {
    const { db, p, ks } = await world(true);
    await setLock(ks, db, p.id, '123456', 'pin', across);
    await updateProfile(db, p.id, { lockRequired: false }); // what removing the last child profile does (child-profile.ts)
    expect(await turnLockOff(ks, db, (await db.profile(p.id))!, '123456', across)).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('none');
  });
});

describe('a lock change that stops half-way never leaves a row the right secret cannot answer (spec 15 §4)', () => {
  /** The browser's own KeyStore for the profile, locked with the PIN 123456; `load` is a page load (a new KeyStore over the same storage). */
  async function real() {
    const { db, p } = await world();
    const map = new Map<string, string>();
    const at = { idb: new IDBFactory(), profileId: p.id, grace: memoryGraceSlots(), locks: inProcessLocks(), rp: { rpId: 'fathom.test', rpName: 'Fathom' }, strings: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) } };
    const load = () => profileKeyStore(at);
    const ks = load();
    expect(await ks.unlockGrace()).toBe(true);
    await ks.put('device', Uint8Array.of(1, 2, 3));
    expect(await setLock(ks, db, p.id, '123456', 'pin', across)).toEqual({ ok: true });
    return { db, p, ks, load };
  }
  /** The device database, with every profile write from `from` on refused (the app was killed, or the write failed). */
  const failing = (db: DeviceDb, from: number): DeviceDb => {
    let writes = 0;
    return new Proxy(db, { get: (t, name, r) => (name === 'updateProfile' ? async (...a: Parameters<DeviceDb['updateProfile']>) => { if (++writes >= from) throw new Error('no write'); return t.updateProfile(...a); } : Reflect.get(t, name, r)) });
  };
  const lockOf = async (db: DeviceDb, id: string) => (await db.profile(id))!.lock;

  it('turning it off: a row that cannot be written leaves the PIN in place, and it still opens', async () => {
    const { db, p, ks, load } = await real();
    expect(await turnLockOff(ks, failing(db, 1), (await db.profile(p.id))!, '123456', across)).toEqual({ ok: false, reason: 'error' });
    expect(await lockOf(db, p.id)).toBe('pin');
    expect(await load().unlockPin('123456')).toBe(true);
  });
  it('turning it off: the row says none before the PIN goes, so a stop in between is the state the open puts right', async () => {
    const { db, p, ks, load } = await real();
    let row = '';
    const watched = Object.assign(Object.create(ks) as typeof ks, { clearPin: async () => { row = await lockOf(db, p.id); await new Promise<void>((_, reject) => reject(new Error('killed'))); }, keyState: async () => { throw new Error('killed'); } });
    expect(await turnLockOff(watched, db, (await db.profile(p.id))!, '123456', across)).toEqual({ ok: false, reason: 'error' });
    expect(row).toBe('none');
    expect(await load().unlockPin('123456')).toBe(true);
  });
  it('turning it off: a PIN that would not go puts the old lock back', async () => {
    const { db, p, ks, load } = await real();
    const refusing = Object.assign(Object.create(ks) as typeof ks, { clearPin: async () => { throw new Error('no'); } });
    expect(await turnLockOff(refusing, db, (await db.profile(p.id))!, '123456', across)).toEqual({ ok: false, reason: 'error' });
    expect(await lockOf(db, p.id)).toBe('pin');
    expect(await load().unlockPin('123456')).toBe(true);
  });
  it('a PIN changed to a passphrase: the row says passphrase before the secret changes, so a stop in between leaves a screen that takes any characters', async () => {
    const { db, p, ks, load } = await real();
    let row = '';
    const watched = Object.assign(Object.create(ks) as typeof ks, { changePin: async (...a: Parameters<typeof ks.changePin>) => { row = await lockOf(db, p.id); return ks.changePin(...a); } });
    // The app is killed once the secret has changed: no write after that one lands.
    await changeLock(watched, failing(db, 2), p.id, '123456', 'a long enough phrase', 'passphrase', across);
    expect(row).toBe('passphrase');
    expect(await lockOf(db, p.id)).toBe('passphrase');
    expect(await load().unlockPin('a long enough phrase')).toBe(true);
  });
  it('a PIN changed to a passphrase: a refused or failed change leaves the row as it was', async () => {
    const { db, p, ks } = await real();
    expect(await changeLock(ks, db, p.id, '654321', 'a long enough phrase', 'passphrase', across)).toEqual({ ok: false, reason: 'wrong' });
    expect(await lockOf(db, p.id)).toBe('pin');
    expect(await changeLock(ks, db, p.id, '123456', 'short', 'passphrase', across)).toEqual({ ok: false, reason: 'weak' });
    expect(await lockOf(db, p.id)).toBe('pin');
    const busy = Object.assign(Object.create(ks) as typeof ks, { changePin: async () => { throw Object.assign(new Error('busy'), { name: 'Busy' }); } });
    expect(await changeLock(busy, db, p.id, '123456', 'a long enough phrase', 'passphrase', across)).toEqual({ ok: false, reason: 'busy' });
    expect(await lockOf(db, p.id)).toBe('pin');
  });
  it('a passphrase changed to a PIN: the row still says passphrase when the secret changes', async () => {
    const { db, p, ks } = await real();
    expect(await changeLock(ks, db, p.id, '123456', 'a long enough phrase', 'passphrase', across)).toEqual({ ok: true });
    expect(await changeLock(ks, failing(db, 1), p.id, 'a long enough phrase', '123456', 'pin', across)).toEqual({ ok: false, reason: 'error' });
    expect(await lockOf(db, p.id)).toBe('passphrase'); // takes any characters, so the new PIN can be typed
  });
  it('turning it off with the PIN works under a row that says passphrase, where a change that stopped leaves it; a PIN too short to be one is only wrong', async () => {
    const { db, p, ks, load } = await real();
    await updateProfile(db, p.id, { lock: 'passphrase' });
    expect(await turnLockOff(ks, db, p, '123', across)).toEqual({ ok: false, reason: 'wrong' });
    expect(await turnLockOff(ks, db, p, 'short', across)).toEqual({ ok: false, reason: 'wrong' });
    expect(await turnLockOff(ks, db, p, '654321', across)).toEqual({ ok: false, reason: 'wrong' });
    expect(await turnLockOff(ks, db, p, '123456', across)).toEqual({ ok: true });
    expect(await lockOf(db, p.id)).toBe('none');
    expect(await load().unlockGrace()).toBe(true);
  });
  it('turning it off: a PIN that went before the store threw is not asked for again', async () => {
    const { db, p, ks, load } = await real();
    const late = Object.assign(Object.create(ks) as typeof ks, { clearPin: async () => { await ks.clearPin(); throw new Error('late'); } });
    expect(await turnLockOff(late, db, (await db.profile(p.id))!, '123456', across)).toEqual({ ok: false, reason: 'error' });
    expect(await lockOf(db, p.id)).toBe('none');
    expect(await load().unlockGrace()).toBe(true);
  });
});

describe('biometrics in settings', () => {
  const on = (o: Partial<{ enableBiometric: (current: string) => Promise<{ ok: true } | { ok: false; reason: 'none-enrolled' | 'wrong' }>; disableBiometric: () => Promise<void> }> = {}) => ({ enableBiometric: async () => ({ ok: true as const }), disableBiometric: async () => undefined, ...o });

  it('a store that throws reads as an error, not a crash', async () => {
    const { db, p } = await world();
    expect(await useBiometric(on({ enableBiometric: async () => { throw new Error('no'); } }), db, p.id, '123456')).toEqual({ ok: false, reason: 'error' });
    expect(await stopBiometric({ disableBiometric: async () => { throw new Error('no'); } })).toBe(false);
  });
  it('tells the answers as they are', async () => {
    const { db, p } = await world();
    expect(await useBiometric(on({ enableBiometric: async () => ({ ok: false, reason: 'none-enrolled' }) }), db, p.id, '123456')).toEqual({ ok: false, reason: 'none-enrolled' });
    expect(await stopBiometric({ disableBiometric: async () => undefined })).toBe(true);
  });
  it('turning it on hands the store what was typed, and a wrong one says so', async () => {
    const { db, p } = await world(), given: string[] = [];
    const ks = on({ enableBiometric: async (current: string) => { given.push(current); return current === '123456' ? { ok: true as const } : { ok: false as const, reason: 'wrong' as const }; } });
    expect(await useBiometric(ks, db, p.id, '654321')).toEqual({ ok: false, reason: 'wrong' });
    expect(await useBiometric(ks, db, p.id, '123456')).toEqual({ ok: true });
    expect(given).toEqual(['654321', '123456']);
  });
});

describe('a child and biometrics (spec 15 §3)', () => {
  const child = { locked: true, child: true, childMayChange: false, required: false, available: true, on: false };
  it('not allowed: neither turning on nor off is offered, and no "anyone" sentence invites it', () => {
    expect(biometricControls(child)).toEqual({ turnOn: false, turnOff: false, sayOn: false, sayAnyone: false, sayRefused: false });
  });
  it('not allowed, with a copy already held: it can\'t be turned off, and the sentences still say what is true', () => {
    expect(biometricControls({ ...child, on: true })).toEqual({ turnOn: false, turnOff: false, sayOn: true, sayAnyone: true, sayRefused: false });
  });
  it('allowed by a guardian: the child may turn it on, or off once it is on', () => {
    expect(biometricControls({ ...child, childMayChange: true })).toMatchObject({ turnOn: true, turnOff: false, sayAnyone: true });
    expect(biometricControls({ ...child, childMayChange: true, on: true })).toMatchObject({ turnOn: false, turnOff: true, sayOn: true });
  });
  it('a child with no lock has none of it, allowed or not', () => {
    expect(biometricControls({ ...child, locked: false, childMayChange: true, on: true })).toEqual({ turnOn: false, turnOff: false, sayOn: false, sayAnyone: false, sayRefused: false });
  });
});

describe('a mandatory lock is PIN only (spec 15 §3, §4; the owner\'s ruling)', () => {
  it('turning biometrics on is refused while the lock is mandatory, before anything is asked of the store', async () => {
    const { db, p } = await world(true);
    const enable = vi.fn(async () => ({ ok: true as const }));
    expect(await useBiometric({ enableBiometric: enable, disableBiometric: async () => undefined }, db, p.id, '123456')).toEqual({ ok: false, reason: 'required' });
    expect(enable).not.toHaveBeenCalled();
  });
  it('it reads the row as it is now, not as the screen last saw it', async () => {
    const { db, p } = await world();
    await updateProfile(db, p.id, { lockRequired: true });
    const enable = vi.fn(async () => ({ ok: true as const }));
    expect(await useBiometric({ enableBiometric: enable, disableBiometric: async () => undefined }, db, p.id, '123456')).toEqual({ ok: false, reason: 'required' });
    expect(enable).not.toHaveBeenCalled();
  });
  it('a lock that became mandatory while the prompt was up: the new copy goes at once', async () => {
    const { db, p } = await world(), disable = vi.fn(async () => undefined);
    const enable = async () => { await updateProfile(db, p.id, { lockRequired: true }); return { ok: true as const }; };
    expect(await useBiometric({ enableBiometric: enable, disableBiometric: disable }, db, p.id, '123456')).toEqual({ ok: false, reason: 'required' });
    expect(disable).toHaveBeenCalledTimes(1);
  });
  it('allowed again once the lock is not mandatory', async () => {
    const { db, p } = await world(true);
    await updateProfile(db, p.id, { lockRequired: false });
    expect(await useBiometric({ enableBiometric: async () => ({ ok: true as const }), disableBiometric: async () => undefined }, db, p.id, '123456')).toEqual({ ok: true });
  });

  const store = (o: { on?: boolean; stop?: 'changed' | 'lockout' | null; disable?: () => Promise<void> } = {}) => {
    let held = o.on ?? false, stop = o.stop ?? null;
    return { biometricEnabled: () => held, biometricAvailable: async () => true, takeBiometricStop: () => { const said = stop; stop = null; return said; }, disableBiometric: o.disable ?? (async () => { held = false; }) };
  };
  it('looking while it is mandatory drops a copy and says why, once', async () => {
    const ks = store({ on: true });
    expect(await lookAtBiometrics(ks, true)).toEqual({ available: true, on: false, told: 'required' });
    expect(await lookAtBiometrics(ks, true)).toEqual({ available: true, on: false, told: null });
  });
  it('looking while it is not mandatory leaves a copy alone', async () => {
    expect(await lookAtBiometrics(store({ on: true }), false)).toEqual({ available: true, on: true, told: null });
  });
  it('a drop that fails says nothing and is tried again on the next look', async () => {
    let refuse = true;
    const ks = store({ on: true }), real = ks.disableBiometric;
    ks.disableBiometric = async () => { if (refuse) throw new Error('no'); await real(); };
    expect(await lookAtBiometrics(ks, true)).toEqual({ available: true, on: true, told: null });
    refuse = false;
    expect(await lookAtBiometrics(ks, true)).toEqual({ available: true, on: false, told: 'required' });
  });
  it('a dead copy found by looking is still told', async () => {
    expect(await lookAtBiometrics(store({ stop: 'changed' }), false)).toEqual({ available: true, on: false, told: 'changed' });
    expect(await lookAtBiometrics(store({ stop: 'lockout' }), false)).toEqual({ available: true, on: false, told: null });
  });

  const adult = { locked: true, child: false, childMayChange: false, required: false, available: true, on: false };
  it('the controls: a mandatory lock offers no turning on, says why, and makes no "anyone" promise', () => {
    expect(biometricControls({ ...adult, required: true })).toEqual({ turnOn: false, turnOff: false, sayOn: false, sayAnyone: false, sayRefused: true });
    // Hardware that can't do it has nothing to refuse.
    expect(biometricControls({ ...adult, required: true, available: false })).toEqual({ turnOn: false, turnOff: false, sayOn: false, sayAnyone: false, sayRefused: false });
  });
  it('the controls: a copy the drop has not yet reached can still be turned off', () => {
    expect(biometricControls({ ...adult, required: true, on: true })).toMatchObject({ turnOn: false, turnOff: true, sayOn: true, sayAnyone: true });
  });
  it('the controls: where it is allowed, turning on is offered with the "anyone" sentence', () => {
    expect(biometricControls(adult)).toEqual({ turnOn: true, turnOff: false, sayOn: false, sayAnyone: true, sayRefused: false });
  });
});
