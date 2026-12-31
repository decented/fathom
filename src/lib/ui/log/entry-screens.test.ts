import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProfileSession } from '../../app/runtime';
import { activeStyle } from '../style';

// The entry editor's screens as the server renderer draws them (the repository has no DOM test environment), and, for what only a press does, the source.
const ME = 'aa'.repeat(32);
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/log/new'), params: {}, route: { id: '/log/new' } } }));
vi.mock('$app/navigation', () => ({ goto: () => undefined, beforeNavigate: () => undefined }));
vi.mock('./live.svelte', () => ({ liveSnapshot: () => ({ value: null }) }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 1_798_000_000, tz: 'UTC' } }) }));
vi.mock('../shell/shell.svelte', () => ({ shell: { snap: { profile: { person: 'aa'.repeat(32), role: 'child', name: 'Sam' }, viewing: null, people: [], session: null }, editsHeld: false, painted: 'captain', after: () => () => undefined } }));
const { EntryEditor } = await import('./editor.svelte');
const { default: EntryEditorScreen } = await import('./EntryEditor.svelte');
const { default: StopWriting } = await import('./StopWriting.svelte');

const source = (file: string): string => readFileSync(new URL(file, import.meta.url), 'utf8');
const flat = (body: string): string => body.replace(/<!--.*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, ' ');
const nothing = (): void => undefined;
afterEach(() => activeStyle.set('journal'));

describe('the done screen (spec 07 §3)', () => {
  const done = (): string => {
    const editor = new EntryEditor({} as ProfileSession, { kind: 'new', id: '0'.repeat(31) + '1', owner: ME, date: '2026-12-01', text: 'We went to the museum.', step: 'done' }, ME);
    return render(EntryEditorScreen, { props: { editor, onsaved: nothing, onlater: nothing, ondiscarded: nothing } }).body;
  };
  it('offers Save straight under its heading, before what may fill a small screen', () => {
    const body = done();
    const save = body.indexOf('Save entry');
    expect(save).toBeGreaterThan(body.indexOf('id="done-h"'));
    expect(save).toBeLessThan(body.indexOf('We went to the museum.'));
    // One save button, in the place the other screens keep theirs.
    expect(body.match(/<div class="actions[^>]*>\s*(?:<!--.*?-->)*<button type="button" class="primary/g)).toHaveLength(1);
  });
  it('says save, not record, in the captain’s words too', () => {
    activeStyle.set('captain');
    const words = flat(done());
    expect(words).toContain('Save log entry');
    expect(words).not.toContain('Record entry');
  });
});

describe('searching the log (spec 07 §8)', () => {
  const list = source('./LogList.svelte');
  it('Search takes the person to the answer: into view, and with the focus, so a screen reader says it', () => {
    const search = /function search\([\s\S]*?\n {2}\}/.exec(list)?.[0] ?? '';
    expect(search).toMatch(/tick\(\)\.then\([\s\S]*answer\.focus\(\{ preventScroll: true \}\)[\s\S]*answer\.scrollIntoView\(/);
  });
  it('the answer can take the focus whether anything matched or not', () => {
    const answers = [...list.matchAll(/<p [^>]*bind:this=\{answer\}[^>]*>/g)].map((m) => m[0]);
    expect(answers).toHaveLength(2);
    for (const p of answers) expect(p).toContain('tabindex="-1"');
  });
});

describe('Cancel in the editor (spec 07 §7: leaving keeps the words)', () => {
  const ask = (ticked = false): string => render(StopWriting, { props: { ticked, busy: false, onstay: nothing, onlater: nothing, onscrap: nothing } }).body;
  it('offers to go on writing, to finish later and to throw it away, and says which one keeps the words', () => {
    activeStyle.set('captain');
    const body = ask();
    expect([...body.matchAll(/<button[^>]*>([^<]*)/g)].map((m) => m[1])).toEqual(['Keep writing', 'Scrap this log', 'Finish later']);
    expect(flat(body)).toContain('Finish later keeps what you wrote as a draft in your log. If you scrap this log, it will be lost.');
    expect(body).toMatch(/<button[^>]*class="[^"]*danger[^"]*"[^>]*>Scrap this log/);
    expect(body).not.toMatch(/<button[^>]*class="[^"]*danger[^"]*"[^>]*>Finish later/);
    activeStyle.set('journal');
    expect([...ask().matchAll(/<button[^>]*>([^<]*)/g)].map((m) => m[1])).toEqual(['Keep writing', 'Throw this away', 'Finish later']);
  });
  it('says that ticked to-dos stay ticked, when there are any', () => {
    expect(flat(ask(true))).toContain('The to-dos you ticked will stay ticked.');
    expect(flat(ask())).not.toContain('ticked');
  });
  it('both writing screens ask it, Finish later leaves only once the draft is stored, and it goes to the log', () => {
    const editor = source('./EntryEditor.svelte');
    expect(editor).toContain('oncancel={stopWriting}');
    expect(editor).toContain("<button type=\"button\" onclick={stopWriting}>{t('common.cancel')}</button>");
    expect(/async function finishLater\([\s\S]*?\n {2}\}/.exec(editor)?.[0]).toMatch(/await editor\.keepDraft\(\)[\s\S]*if \(kept\) onlater\(\)/);
    // The navigation is an ordinary one, with the editor still open, so a recording is asked about (`leave.ts`).
    const later = /function later\(\): void \{[\s\S]*?\n {2}\}/.exec(source('./EditorHost.svelte'))?.[0] ?? '';
    expect(later).toMatch(/goto\([\s\S]*'\/log'[\s\S]*replaceState: true/);
    expect(later).not.toContain('dispose');
  });
});
