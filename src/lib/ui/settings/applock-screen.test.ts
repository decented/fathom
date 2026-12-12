import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import LockForm from './LockForm.svelte';
import { t } from '../t';

// The repository has no DOM test environment, so these are the server renderer's first draw and code checks on the wiring. The rules behind them are tested in applock.test.ts and the stores' own tests.
const screen = readFileSync(new URL('./AppLock.svelte', import.meta.url), 'utf8');

describe('turning biometrics on asks for the PIN (spec 15 §4)', () => {
  const html = render(LockForm, { props: { mode: 'confirm', idPrefix: 'lock-biometric', submit: async () => null, label: 'Unlock with biometrics too' } }).body;

  it('the form asks for the current PIN or passphrase and nothing else', () => {
    expect(html).toContain('Your current PIN or passphrase');
    expect(html.match(/<input[^>]*type="password"/g)?.length).toBe(1);
    expect(html).not.toContain('type="radio"');
    expect(html).toContain('Unlock with biometrics too');
  });
  it('the button opens that form, and only its answer goes to the store (code check: AppLock)', () => {
    expect(screen).toContain("onclick={() => (panel = 'biometric')}");
    expect(screen).not.toContain('onclick={() => void biometric()}');
    expect(screen).toMatch(/<LockForm mode="confirm"[^>]*submit=\{biometric\}/);
    expect(screen).toContain('useBiometric(ks, db, profile.id, v.current)');
  });
});

describe('a mandatory lock is PIN only (spec 15 §3, §4)', () => {
  it('the screen draws what biometricControls says, and looks again when the lock becomes mandatory (code check: AppLock)', () => {
    expect(screen).toContain('biometricControls({');
    for (const name of ['controls.turnOn', 'controls.turnOff', 'controls.sayOn', 'controls.sayAnyone', 'controls.sayRefused']) expect(screen).toContain(name);
    expect(screen).toMatch(/lookAtBiometrics\(store, mandatory\)/);
    expect(screen).toContain('useBiometric(ks, db, profile.id, v.current)');
  });
  it('the words: no "phone" in the browser\'s sentence, and the Android one keeps it', () => {
    expect(t('lock.biometric.anyone')).toContain('this phone');
    expect(t('lock.biometric.anyoneDevice')).not.toMatch(/phone/i);
    expect(screen).toMatch(/VITE_FATHOM_TARGET === 'android' \? t\('lock\.biometric\.anyone'\) : t\('lock\.biometric\.anyoneDevice'\)/);
    for (const id of ['lock.biometric.requiredNote', 'lock.biometric.dropped', 'lock.biometric.anyoneDevice'] as const) { expect(t(id)).not.toMatch(/phone/i); expect(t(id)).not.toContain('\u2014'); }
    expect(t('lock.biometricRequired', { kind: 'PIN' })).toContain('a child');
    expect(t('lock.biometricRequired', { kind: 'PIN' })).toContain('Use your PIN');
  });
  it('the lock screen is told the row as it now is, not the one it last read (code check: root)', () => {
    expect(readFileSync(new URL('../shell/root.ts', import.meta.url), 'utf8')).toContain('keyProbe(keysFor(epoch, profileId), (await db.profile(profileId))?.lockRequired === true)');
  });
  it('the lock screen has words for it (code check: LockScreen)', () => {
    const lock = readFileSync(new URL('../lock/LockScreen.svelte', import.meta.url), 'utf8');
    expect(lock).toContain("lock.error === 'biometric-required'");
    expect(lock).toContain("t('lock.biometricRequired'");
  });
});

describe('Settings never says on when it is off (spec 15 §4)', () => {
  // The lock turned off and set again: the store's copy has gone, and whether it is on is the store's word, not this screen's memory.
  const closing = screen.slice(screen.indexOf('async function close('), screen.indexOf('async function onset('));
  const looking = screen.slice(screen.indexOf('$effect(() => {\n    const store = ks'), screen.indexOf('lookAtBiometrics(store'));
  it('every lock change reads the store again as its form closes (code check: AppLock)', () => {
    expect(closing).toContain('bioOn = ks?.biometricEnabled() ?? false');
    for (const form of ['onset', 'onchange', 'onoff']) expect(screen.slice(screen.indexOf(`async function ${form}(`))).toMatch(/await close\('lock\.done\./);
  });
  it('turning biometrics on closes its form the same way, so the row is read again and the store has the last word (code check: AppLock)', () => {
    const turning = screen.slice(screen.indexOf('async function biometric('), screen.indexOf('async function biometricOff('));
    expect(turning).toContain("await close('lock.done.biometric')");
    expect(turning).toContain('await close(');
    expect(turning).not.toContain('bioOn = true');
    expect(turning).not.toContain("panel = 'none'");
  });
  it('the look runs again when the row\'s lock changes, from this screen or another (code check: AppLock)', () => {
    expect(looking).toContain('profile?.lock');
    expect(looking).toContain('required');
  });
});
