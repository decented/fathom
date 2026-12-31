import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';

// WCAG 2.4.2, spec 15 §2: the page title names the screen. A screen of the shell that sets none keeps the title of the one before it.
vi.mock('./shell/shell.svelte', () => ({ shell: { snap: { profiles: [], unfinished: [], rekeys: [], reminders: [], profile: null, lock: { busy: false, error: null, biometric: false, lost: false } } } }));
const { default: LockScreen } = await import('./lock/LockScreen.svelte');
const { default: ProfilePicker } = await import('./profile/ProfilePicker.svelte');
const { default: HandoverCover } = await import('./shell/HandoverCover.svelte');
const { t } = await import('./t');

it('the lock screen, the picker and the hand-over cover have titles of their own', () => {
  expect(render(LockScreen).head).toContain(`<title>${t('lock.title')}</title>`);
  expect(render(ProfilePicker).head).toContain('<title>');
  expect(render(HandoverCover, { props: { ready: true, choose: () => undefined } }).head).toContain(`<title>${t('profile.passDevice')}</title>`);
});

it('the join screen sets its title again when sign-in, which has its own, is done', () => {
  const source = readFileSync(new URL('./setup/JoinStep.svelte', import.meta.url), 'utf8');
  expect(source).toMatch(/<svelte:head>\s*\{#if !signInShown\}<title>\{t\('setup\.join\.title'\)\}<\/title>\{\/if\}\s*<\/svelte:head>/);
  expect(source).toContain('{#if signInShown && invite}');
});
