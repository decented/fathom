import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { createProfile, updateProfile } from '../../app/profiles';
import { fixedClock, insecureSeededRng } from '../../core/ports';
import { biometricControls, changeLock, lookAtBiometrics, secretProblem, setLock, stopBiometric, turnLockOff, useBiometric } from './applock';

// Spec 15 §4: a PIN is 6 or more digits, a passphrase 10 or more characters; the test PIN is 123456.

const fx = makeFixtureFamily();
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
    expect(await setLock(ks, db, p.id, '654321', 'pin')).toEqual({ ok: false, reason: 'error' });
    expect(ks.secret).toBe('123456');
    expect((await db.profile(p.id))?.lock).toBe('none');
  });

  it('sets, changes (needing the current one) and turns off, and the registry row follows', async () => {
    const { db, p, ks } = await world();
    expect(await setLock(ks, db, p.id, '123456', 'pin')).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('pin');
    expect(await changeLock(ks, db, p.id, '000000', '654321', 'pin')).toEqual({ ok: false, reason: 'wrong' });
    expect(await changeLock(ks, db, p.id, '123456', 'a long enough phrase', 'passphrase')).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('passphrase');
    const row = (await db.profile(p.id))!;
    expect(await turnLockOff(ks, db, row, 'wrong wrong wrong')).toEqual({ ok: false, reason: 'wrong' });
    expect(ks.secret).toBe('a long enough phrase');
    expect(await turnLockOff(ks, db, row, 'a long enough phrase')).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('none');
    expect(ks.secret).toBeNull();
  });

  it('refuses a weak secret and leaves the row alone', async () => {
    const { db, p, ks } = await world();
    expect(await setLock(ks, db, p.id, '123', 'pin')).toEqual({ ok: false, reason: 'weak' });
    expect((await db.profile(p.id))?.lock).toBe('none');
  });

  it('cannot be turned off while the profile is marked as required: a child profile on this device makes it mandatory (spec 15 §3)', async () => {
    const { db, p, ks } = await world(true);
    await setLock(ks, db, p.id, '123456', 'pin');
    expect(await turnLockOff(ks, db, (await db.profile(p.id))!, '123456')).toEqual({ ok: false, reason: 'required' });
    expect((await db.profile(p.id))?.lock).toBe('pin');
  });

  it('is the guardian\'s own choice again once the app has cleared the mark (the last child profile is gone)', async () => {
    const { db, p, ks } = await world(true);
    await setLock(ks, db, p.id, '123456', 'pin');
    await updateProfile(db, p.id, { lockRequired: false }); // what removing the last child profile does (child-profile.ts)
    expect(await turnLockOff(ks, db, (await db.profile(p.id))!, '123456')).toEqual({ ok: true });
    expect((await db.profile(p.id))?.lock).toBe('none');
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
