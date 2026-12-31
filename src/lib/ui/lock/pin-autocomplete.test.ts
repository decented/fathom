import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LockForm from '../settings/LockForm.svelte';
import LockScreen from './LockScreen.svelte';

// Spec 15 §4: a field that takes a PIN is never offered to the browser's password store, which on a shared device could fill it in for whoever opens the lock screen.
// A passphrase's fields keep the password manager's hints. The browser's own behaviour is a manual check.
const fake = vi.hoisted(() => ({ lock: 'pin' as string }));
vi.mock('../shell/shell.svelte', () => ({
  shell: { get snap() { return { profile: { id: 'ann', name: 'Ann', colour: 'teal', role: 'adult', lock: fake.lock }, profiles: [], lock: { error: null, lost: false, biometric: false, busy: false } }; } },
}));

const hints = (html: string): string[] => [...html.matchAll(/<input[^>]*type="password"[^>]*>/g)].map((m) => /autocomplete="([^"]*)"/.exec(m[0])?.[1] ?? 'missing');
const source = (at: string): string => readFileSync(new URL(at, import.meta.url), 'utf8');

describe('the lock screen', () => {
  beforeEach(() => { fake.lock = 'pin'; });
  it.each([['pin', 'off'], ['none', 'off'], ['passphrase', 'current-password']])('a row that says %s: %s', (lock, hint) => {
    fake.lock = lock;
    expect(hints(render(LockScreen, { props: {} }).body)).toEqual([hint]);
  });
});

describe('the lock form', () => {
  const form = (props: { mode: 'set' | 'change' | 'off' | 'confirm' | 'reset'; held?: 'pin' | 'passphrase' }) => hints(render(LockForm, { props: { idPrefix: 'x', submit: async () => null, label: 'Go', ...props } }).body);
  it('a new PIN is not offered for saving', () => {
    expect(form({ mode: 'set' })).toEqual(['off', 'off']);
    expect(form({ mode: 'reset' })).toEqual(['off', 'off']);
  });
  it('the current secret follows the lock the profile has now, not the kind being chosen', () => {
    expect(form({ mode: 'change', held: 'pin' })).toEqual(['off', 'off', 'off']);
    expect(form({ mode: 'change', held: 'passphrase' })[0]).toBe('current-password');
    for (const mode of ['off', 'confirm'] as const) {
      expect(form({ mode, held: 'pin' })).toEqual(['off']);
      expect(form({ mode, held: 'passphrase' })).toEqual(['current-password']);
    }
  });
  it('a new passphrase keeps new-password, and Settings says which lock there is now (code check)', () => {
    expect(source('../settings/LockForm.svelte').match(/autocomplete=\{kind === 'pin' \? 'off' : 'new-password'\}/g)?.length).toBe(2);
    const settings = source('../settings/AppLock.svelte');
    for (const mode of ['change', 'off', 'confirm']) expect(settings).toMatch(new RegExp(`<LockForm mode="${mode}"[^>]*\\{held\\}`));
  });
});

describe('the forgotten-lock screen', () => {
  it('its fields for a PIN are not offered for saving (code check)', () => {
    const fields = source('../backup/ForgottenScreen.svelte').match(/<input[^>]*type="password"[^>]*>/g) ?? [];
    expect(fields).toHaveLength(2);
    for (const f of fields) expect(f).toContain('autocomplete="off"');
  });
});
