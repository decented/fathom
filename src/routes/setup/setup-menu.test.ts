import { afterEach, expect, it, vi } from 'vitest';

// Render the actual route with its actual translations. Only the existing
// removed-setup notice's empty shell state stands in; no page/template mock.
vi.mock('../../lib/ui/shell/shell.svelte', () => ({ shell: {
  snap: { reminders: [] }, dismissReminders: async () => undefined,
} }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const plain = (text: string): string => text.replace(/<[^>]*>/g, '').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&amp;/g, '&').trim();

it.each(['web', 'android', 'desktop'] as const)('%s setup menu offers only its supported ordinary routes', async target => {
  vi.stubEnv('VITE_FATHOM_TARGET', target); vi.resetModules();
  const [{ render }, { default: Welcome }] = await Promise.all([import('svelte/server'), import('./+page.svelte')]);
  const html = render(Welcome).body;
  const links = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map(match => ({ href: match[1]!, text: plain(match[2]!) }));
  const expected = target === 'desktop'
    ? ['/setup/sign-in', '/setup/restore']
    : ['/setup/sign-in', '/setup/device', '/setup/restore', '/setup/invited', '/setup/child-device'];
  expect(links.map(link => link.href)).toEqual(expected);
  const invited = links.filter(link => link.href === '/setup/invited');
  if (target === 'desktop') {
    expect(invited).toEqual([]);
    expect(plain(html)).toContain('Open the invitation link in a browser. Joining from this app is still to come.');
  } else {
    expect(invited).toEqual([{ href: '/setup/invited', text: "I've been invited" }]);
    expect(plain(html)).not.toContain('Joining from this app is still to come.');
    expect(links.find(link => link.href === '/setup/child-device')?.text).toBe("Set this up as a child's device");
  }
});
