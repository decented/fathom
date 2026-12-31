import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';

// Render the actual route with its actual translations. Only the existing
// removed-setup notice's empty shell state stands in; no page/template mock.
const state = vi.hoisted(() => ({ unfinished: [] as object[] }));
vi.mock('../../lib/ui/shell/shell.svelte', () => ({ shell: {
  snap: { reminders: [], get unfinished() { return state.unfinished; } }, dismissReminders: async () => undefined,
} }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const plain = (text: string): string => text.replace(/<[^>]*>/g, '').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&amp;/g, '&').trim();

it.each(['web', 'android', 'desktop'] as const)('%s setup menu offers only its supported ordinary routes', async target => {
  vi.stubEnv('VITE_FATHOM_TARGET', target); vi.resetModules();
  const [{ render }, { default: Welcome }] = await Promise.all([import('svelte/server'), import('./+page.svelte')]);
  const html = render(Welcome).body;
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map(match => ({ href: match[1]!, text: plain(match[2]!) }));
  const expected = target === 'desktop'
    ? ['/setup/sign-in', '/setup/restore', '/setup/invited']
    : ['/setup/sign-in', '/setup/device', '/setup/restore', '/setup/invited', '/setup/child-device'];
  expect(links.map(link => link.href)).toEqual(expected);
  const invited = links.filter(link => link.href === '/setup/invited');
  // The desktop app joins by the invitation code, pasted, as Android does (no camera needed).
  expect(invited).toEqual([{ href: '/setup/invited', text: "I've been invited" }]);
  if (target !== 'desktop') {
    expect(links.find(link => link.href === '/setup/child-device')?.text).toBe("Set this up as a child's device");
  }
});

// Spec 01 §4 "Resuming, in detail": a set-up that is not finished is offered here as it is on the picker, so going back during set-up is never a dead end.
it('shows the set-ups that are not finished, above the choices, and nothing about them when there are none', async () => {
  vi.stubEnv('VITE_FATHOM_TARGET', 'web'); vi.resetModules();
  const [{ render }, { default: Welcome }] = await Promise.all([import('svelte/server'), import('./+page.svelte')]);
  const loading = '<p role="status">Loading</p>';
  expect(render(Welcome).body).not.toContain(loading);
  state.unfinished = [{ profileId: 'p', name: '168db9bc', colour: 'blue', state: 'signedIn', next: 'used-before' }];
  try {
    const html = render(Welcome).body;
    expect(html).toContain(loading);
    expect(html.indexOf(loading)).toBeLessThan(html.indexOf('id="setup-choices"'));
  } finally { state.unfinished = []; }
  const source = readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8');
  // Loaded when there is one to show, as the picker does: the welcome screen is in the first load.
  expect(source).toMatch(/\{#await import\('\$lib\/ui\/setup\/UnfinishedSetups\.svelte'\)\}[\s\S]*?<panel\.default setups=\{unfinished\} \/>/);
});

it('says that Signet is a separate app', async () => {
  vi.stubEnv('VITE_FATHOM_TARGET', 'web'); vi.resetModules();
  const [{ render }, { default: Welcome }] = await Promise.all([import('svelte/server'), import('./+page.svelte')]);
  expect(plain(render(Welcome).body)).toContain('Signet, a separate app');
});
