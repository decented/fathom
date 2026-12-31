import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { guardLeave, leaveBlocked, type LeaveAttempt } from './leave';

// Leaving the editor while something is being recorded or made ready (spec 07 §7): every way out meets the same question.

const url = (path: string): URL => new URL(path, 'http://localhost');
const attempt = (a: Partial<LeaveAttempt> & { path?: string }): LeaveAttempt => ({ type: 'link', willUnload: false, from: { url: url('/log/new') }, to: { url: url(a.path ?? '/plan') }, ...a });
const recording = { recording: { kind: 'audio', elapsed: 3 }, busy: false };
const busy = { recording: null, busy: true };
const quiet = { recording: null, busy: false };

describe('leaving the editor', () => {
  it('is held back while recording and while a file is made ready, and at no other time', () => {
    expect(leaveBlocked(recording)).toBe(true);
    expect(leaveBlocked(busy)).toBe(true);
    expect(leaveBlocked(quiet)).toBe(false);
    expect(leaveBlocked(null)).toBe(false);
    expect(guardLeave(quiet, attempt({}))).toEqual({ act: 'go' });
    expect(guardLeave(null, attempt({ type: 'leave', willUnload: true, to: null }))).toEqual({ act: 'go' });
  });

  it('a link is asked about and then followed as a link', () => {
    for (const e of [recording, busy]) expect(guardLeave(e, attempt({ path: '/plan?x=1#y' }))).toEqual({ act: 'ask', to: { how: 'open', href: '/plan?x=1#y', replace: false } });
  });

  it('browser Back and Forward are asked about and then taken as steps in the history', () => {
    expect(guardLeave(recording, attempt({ type: 'popstate', delta: -1 }))).toEqual({ act: 'ask', to: { how: 'step', delta: -1 } });
    expect(guardLeave(recording, attempt({ type: 'popstate', delta: 2 }))).toEqual({ act: 'ask', to: { how: 'step', delta: 2 } });
  });

  it("a navigation the page starts (Android's Back) is asked about and then replaces the entry, as Back does", () => {
    expect(guardLeave(recording, attempt({ type: 'goto', path: '/log' }))).toEqual({ act: 'ask', to: { how: 'open', href: '/log', replace: true } });
  });

  it('closing the tab gets the browser’s own question; a link out of the app gets ours', () => {
    expect(guardLeave(recording, attempt({ type: 'leave', willUnload: true, to: null }))).toEqual({ act: 'warn' });
    expect(guardLeave(recording, { ...attempt({ willUnload: true }), to: { url: new URL('https://example.org/a') } })).toEqual({ act: 'ask', to: { how: 'load', href: 'https://example.org/a' } });
  });

  it('a jump within the page leaves nothing, so it is not asked about; another way to start an entry is', () => {
    expect(guardLeave(recording, attempt({ path: '/log/new#main' }))).toEqual({ act: 'go' });
    expect(guardLeave(recording, attempt({ path: '/log/new?guided=1' })).act).toBe('ask');
  });
});

describe('the wiring', () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
  it('the editor screen asks the guard before every navigation', () => {
    expect(source('./EditorHost.svelte')).toMatch(/beforeNavigate\(\(\w+\) => \{[\s\S]*?guardLeave\(editor, /);
  });
  it('an entry that was saved or thrown away gives up its place in the history, and the guard, with nothing under way any more, lets that go', () => {
    const host = source('./EditorHost.svelte');
    for (const end of ['saved', 'discarded']) {
      const fn = new RegExp(`function ${end}\\(\\): void \\{[\\s\\S]*?\\n {2}\\}`).exec(host)?.[0] ?? '';
      expect(fn, end).toMatch(/dispose\(\);[\s\S]*goto\([\s\S]*, \{ replaceState: true \}\)/);
    }
    // What `dispose` leaves, and the navigation `goto` makes.
    expect(guardLeave(quiet, attempt({ type: 'goto', path: '/log/e1?saved=1' }))).toEqual({ act: 'go' });
  });
  it("Android's Back goes through the page's own navigation, which the guard sees", () => {
    expect(source('../shell/back-android.ts')).toContain('go: (href) => void goto(href, { replaceState: true })');
  });
});
