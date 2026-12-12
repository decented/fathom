import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { doneClass } from './lock-done';

// The line under the lock's heading says what just happened. A biometrics refusal is not a success: it is drawn in the warning style, not the "done" colour.
describe('the lock screen\'s result line', () => {
  it.each(['lock.biometric.noneEnrolled', 'lock.biometric.cancelled', 'lock.biometric.lockout', 'lock.biometric.error', 'lock.biometric.offError', 'lock.biometric.unavailable', 'lock.biometric.unavailable.app', 'lock.biometric.requiredNote'] as const)('%s is a refusal, drawn as a warning', (id) => {
    expect(doneClass(id)).toBe('warn');
  });
  it.each(['lock.done.set', 'lock.done.changed', 'lock.done.off', 'lock.done.biometric', 'lock.done.biometricOff', null] as const)('%s keeps the done colour', (id) => {
    expect(doneClass(id)).toBe('ok');
  });
  it('AppLock draws the line with that class (code check: AppLock)', () => {
    const screen = readFileSync(new URL('./AppLock.svelte', import.meta.url), 'utf8');
    expect(screen).toContain('<p role="status" class={doneClass(done)}>{done ? t(done) : \'\'}</p>');
    expect(screen).not.toContain('<p role="status" class="ok">');
  });
});
