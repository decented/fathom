import type { DeviceDb } from '../../app/device-db';
import { changingLock, type LockChangePorts, type ProfileRow, putLockBack, updateProfile } from '../../app/profiles';
import type { BiometricResult, LockKind, ProfileKeyStore } from '../../platform/browser/keystore';
import { MIN_PASSPHRASE_CHARS, MIN_PIN_DIGITS } from '../../platform/lock-policy';
import { dropBiometricForMandatoryLock } from '../shell/controller';

// The app lock's changes (spec 15 §4): set, change and turn off a PIN (6 or more digits) or a passphrase (10 or more characters), and the biometric wrap. Setting
// one goes to the profile's KeyStore first and then to its registry row, which the picker and the lock screen read; turning it off, and a PIN becoming a passphrase, go the other way round, so a
// stop in between leaves a row the right secret can still answer (spec 15 §4). Each change holds a lock across tabs from its first read to its last write (`changingLock`), so two tabs
// never mix theirs. Plain functions over the ports, so they are tested with a fake KeyStore and the in-memory device store.

export { MIN_PASSPHRASE_CHARS, MIN_PIN_DIGITS };
export type { LockKind };

/** What is wrong with a new secret before it is tried, in the order the form shows them; null when it is fine. */
export function secretProblem(secret: string, again: string, kind: LockKind): 'weak' | 'mismatch' | null {
  const ok = kind === 'pin' ? new RegExp(`^[0-9]{${MIN_PIN_DIGITS},}$`).test(secret) : [...secret].length >= MIN_PASSPHRASE_CHARS;
  if (!ok) return 'weak';
  return secret === again ? null : 'mismatch';
}

export type LockResult = { ok: true } | { ok: false; reason: 'weak' | 'wrong' | 'required' | 'busy' | 'error' };

const nameOf = (e: unknown): string => (e instanceof Error ? e.name : '');
const failure = (e: unknown): LockResult => (nameOf(e) === 'WeakPin' ? { ok: false, reason: 'weak' } : nameOf(e) === 'Busy' ? { ok: false, reason: 'busy' } : { ok: false, reason: 'error' });

/**
 * Sets the lock on an unlocked profile that has none. A store that already holds a PIN is refused (`error`): `setPin` would replace it without the current one
 * that `changeLock` asks for, and a row that wrongly says `none` must not be a way round that.
 */
export async function setLock(ks: Pick<ProfileKeyStore, 'setPin' | 'isProtected'>, db: DeviceDb, profileId: string, secret: string, kind: LockKind, across: LockChangePorts): Promise<LockResult> {
  try {
    return await changingLock(across, profileId, async (): Promise<LockResult> => {
      if (ks.isProtected()) return { ok: false, reason: 'error' };
      await ks.setPin(secret, kind);
      await updateProfile(db, profileId, { lock: kind });
      return { ok: true };
    });
  } catch (e) {
    return failure(e);
  }
}

/** Digits alone are a PIN's, anything else a passphrase's: what was typed says it, since a row can say `passphrase` over a PIN (a change that stopped half-way, spec 15 §4). */
const kindOf = (secret: string): LockKind => (/^[0-9]+$/.test(secret) ? 'pin' : 'passphrase');

/** Whether `current` is the secret the store holds, whichever kind the row names: checked by rewrapping the same key under it, so a wrong one changes nothing. One too short to be a secret is wrong too. */
async function holds(ks: Pick<ProfileKeyStore, 'changePin'>, current: string): Promise<boolean> {
  try {
    return await ks.changePin(current, current, kindOf(current));
  } catch (e) {
    if (nameOf(e) === 'WeakPin') return false;
    throw e;
  }
}

/**
 * Changes the lock to a new PIN or passphrase; `wrong` when the current one does not match. Works while the profile is open. A PIN becoming a passphrase writes the row
 * first, once the current PIN and the new passphrase are known to be good: the lock screen of a `pin` row offers digits only, where a passphrase could not be typed, while a
 * `passphrase` row takes anything (spec 15 §4). So the row is never put back: whether the change landed or not, that row takes the secret the store holds.
 */
export async function changeLock(ks: Pick<ProfileKeyStore, 'changePin'>, db: DeviceDb, profileId: string, current: string, next: string, kind: LockKind, across: LockChangePorts): Promise<LockResult> {
  try {
    return await changingLock(across, profileId, async (): Promise<LockResult> => {
      const rowFirst = kind === 'passphrase' && (await db.profile(profileId))?.lock === 'pin';
      if (rowFirst) {
        if (secretProblem(next, next, kind) !== null) return { ok: false, reason: 'weak' };
        if (!(await holds(ks, current))) return { ok: false, reason: 'wrong' };
        await updateProfile(db, profileId, { lock: kind });
      }
      if (!(await ks.changePin(current, next, kind))) return { ok: false, reason: 'wrong' };
      if (!rowFirst) await updateProfile(db, profileId, { lock: kind });
      return { ok: true };
    });
  } catch (e) {
    return failure(e);
  }
}

/**
 * Turns the lock off. It asks for the current PIN or passphrase first (an open app left on a table must not be able to drop its own lock: spec 15 §4 says
 * what a PIN is for), and is refused while the lock is mandatory (`lockRequired`: a guardian with a child's profile on this device, spec 15 §3; the app
 * clears the mark when the last child profile is removed, child-profile.ts, so this reads only the row). It is the row as it now is, not the one the screen
 * holds: another tab can add a child, or turn the lock off, while Settings is open here.
 * The row is written before the PIN goes: a row that still asked for a PIN the store no longer holds would refuse the right one for good (spec 15 §4).
 */
export async function turnLockOff(
  ks: Pick<ProfileKeyStore, 'changePin' | 'clearPin' | 'keyState'>,
  db: DeviceDb,
  profile: Pick<ProfileRow, 'id'>,
  current: string,
  across: LockChangePorts,
): Promise<LockResult> {
  try {
    return await changingLock(across, profile.id, async (): Promise<LockResult> => {
      const row = await db.profile(profile.id);
      if (row === null) return { ok: false, reason: 'error' };
      if (row.lockRequired) return { ok: false, reason: 'required' };
      // A row can say `none` over a store that still holds a secret (a turn-off that stopped half-way): that is not off yet.
      if (row.lock === 'none' && (await ks.keyState()) !== 'protected') return { ok: true };
      const held: LockKind = row.lock !== 'none' ? row.lock : kindOf(current);
      if (!(await holds(ks, current))) return { ok: false, reason: 'wrong' };
      // The write answers with the row as it now is: a lock made mandatory while the secret was being checked stays on.
      if ((await updateProfile(db, row.id, { lock: 'none' }))?.lockRequired) {
        await putLockBack(db, row.id, held, ks);
        return { ok: false, reason: 'required' };
      }
      try {
        await ks.clearPin();
      } catch (e) {
        await putLockBack(db, row.id, held, ks);
        throw e;
      }
      return { ok: true };
    });
  } catch (e) {
    return failure(e);
  }
}

/** Turns off unlocking with the device's biometrics. The PIN or passphrase stays. */
export async function stopBiometric(ks: Pick<ProfileKeyStore, 'disableBiometric'>): Promise<boolean> {
  try {
    await ks.disableBiometric();
    return true;
  } catch {
    return false;
  }
}

/**
 * Turns on unlocking with the device's biometrics (the Android Keystore with its system prompt in the app, WebAuthn PRF in a browser), where it is available. Refused while the lock is mandatory
 * (`lockRequired`, spec 15 §3, §4: a child's keys are behind this lock and any enrolled finger could answer), on the row as it now is, and again after the prompt, which can sit for a minute.
 * It asks for the current PIN or passphrase, for the reason `turnLockOff` does: a finger on an open app left on a table must not gain lasting access. The store checks it, before anything is asked of the device.
 */
export async function useBiometric(ks: Pick<ProfileKeyStore, 'enableBiometric' | 'disableBiometric'>, db: Pick<DeviceDb, 'profile'>, profileId: string, current: string): Promise<BiometricResult | { ok: false; reason: 'required' }> {
  try {
    if ((await db.profile(profileId))?.lockRequired) return { ok: false, reason: 'required' };
    const result = await ks.enableBiometric(current);
    if (result.ok && (await db.profile(profileId))?.lockRequired) {
      await ks.disableBiometric();
      return { ok: false, reason: 'required' };
    }
    return result;
  } catch {
    return { ok: false, reason: 'error' };
  }
}

/**
 * What Settings reads about biometrics. While the lock is mandatory a copy goes here too, so a screen open when it became mandatory says why. `told` is what to say, once: `required`, or
 * `changed` when asking found the copy dead. Any other stop is about a try on the lock screen.
 */
export async function lookAtBiometrics(ks: Pick<ProfileKeyStore, 'biometricEnabled' | 'biometricAvailable' | 'takeBiometricStop' | 'disableBiometric'>, lockRequired: boolean): Promise<{ available: boolean; on: boolean; told: 'required' | 'changed' | null }> {
  const dropped = lockRequired && (await dropBiometricForMandatoryLock(ks));
  const available = await ks.biometricAvailable();
  const stop = ks.takeBiometricStop();
  return { available, on: ks.biometricEnabled(), told: dropped ? 'required' : stop === 'changed' ? 'changed' : null };
}

/** Which of the biometric controls and sentences Settings shows. Turning it on or off counts as changing the lock, so a child has neither unless a guardian has allowed it (15 §3). */
export function biometricControls(v: { locked: boolean; child: boolean; childMayChange: boolean; required: boolean; available: boolean; on: boolean }): { turnOn: boolean; turnOff: boolean; sayOn: boolean; sayAnyone: boolean; sayRefused: boolean } {
  const mayChange = !v.child || v.childMayChange;
  return {
    turnOn: v.locked && v.available && !v.on && !v.required && mayChange,
    turnOff: v.locked && v.on && mayChange,
    sayOn: v.locked && v.on,
    sayAnyone: v.locked && (v.on || (v.available && !v.required && mayChange)),
    sayRefused: v.locked && v.required && v.available && !v.on,
  };
}
