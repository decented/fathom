import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The panel as the server renderer draws it (the repository has no DOM test environment): what it shows before the shell has answered, and nothing at all outside the desktop shell.
const { default: BackgroundPanel } = await import('./BackgroundPanel.svelte');
const html = (): string => render(BackgroundPanel, { props: {} }).body.replace(/&#39;|&#x27;/g, "'");

afterEach(() => vi.unstubAllGlobals());

describe('the Remind me when Fathom is closed panel', () => {
  it('draws the heading, what the option does and a switch that is off and waiting until the shell has answered', () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke: async () => ({ available: true, on: false, login: false }) } });
    const out = html();
    expect(out).toContain('Reminders when Fathom is closed');
    expect(out).toContain('Remind me when Fathom is closed');
    expect(out).toContain('start when you sign in');
    expect(out).toContain('makes no network connection');
    expect(out).toContain('Fathom is locked');
    expect(out).toMatch(/<input type="checkbox"[^>]*disabled/);
    expect(out).not.toMatch(/<input type="checkbox"[^>]*checked/);
    expect(out).not.toContain('no tray');
  });

  it('draws nothing outside the desktop shell', () => {
    vi.stubGlobal('window', {});
    expect(html()).not.toContain('Remind me when Fathom is closed');
  });
});

describe('where the panel is mounted', () => {
  const section = readFileSync(new URL('../settings/RemindersSection.svelte', import.meta.url), 'utf8');

  it('only in the desktop build and never in a child’s profile (code check: RemindersSection)', () => {
    const at = section.indexOf("import('../desktop/BackgroundPanel.svelte')");
    expect(at).toBeGreaterThan(0);
    const before = section.slice(0, at);
    expect(before.lastIndexOf("{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}")).toBeGreaterThan(before.lastIndexOf('{/if}'));
    expect(before.lastIndexOf('{#if !child}')).toBeGreaterThan(before.lastIndexOf("{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}"));
    expect(section).toContain("const child = $derived(shell.snap.profile?.role === 'child');");
  });
});
