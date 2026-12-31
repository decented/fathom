import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import messages from '../../../../messages/en-GB.json';

// Giving up a sign-in (spec 01 §4 "Resuming, in detail"): Cancel is there while Fathom waits for Signet's answer, and what the screen says is left is what the device holds.
// The template is drawn by the server renderer (test/fixtures/signin-render.mjs, message ids for words); the order of the steps is read from the source, and what they do is tested in
// app/first-run.test.ts and shell/root-signin-cancel.test.ts.
const m = messages as unknown as Record<string, string>;
const source = readFileSync(new URL('./SignIn.svelte', import.meta.url), 'utf8');
type Drawn = { name: string; text: string; buttons: { label: string; off: boolean }[] };
let drawn: Drawn[];
beforeAll(() => {
  const file = fileURLToPath(new URL('../../../../test/fixtures/signin-render.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'SignIn template render failed');
  drawn = JSON.parse(result.stdout) as Drawn[];
});
const screen = (name: string): Drawn => drawn.find((row) => row.name === name)!;
const body = (name: string): string => { const at = source.indexOf(`async function ${name}(`); return source.slice(at, source.indexOf('\n  }\n', at)); };

describe('Cancel while "Allow always" is being checked', () => {
  it('can be pressed, and is held only while the set-up is being removed', () => {
    expect(screen('checking').buttons).toContainEqual({ label: 'common.cancel', off: false });
    expect(screen('cancelling').buttons).toContainEqual({ label: 'common.cancel', off: true });
  });
  it('a retry does not hold it: only a cancel under way does', () => {
    expect(body('retry')).not.toMatch(/busy = true/);
    expect(body('cancel')).toMatch(/if \(busy\) return;\s*busy = true;/);
  });
  it('the welcome screen comes back only once what was made is gone', () => {
    const cancel = body('cancel');
    expect(cancel).toContain('await drop(p.cancel)');
    expect(cancel).toContain('await winding');
    expect(cancel.indexOf('await winding')).toBeLessThan(cancel.indexOf('shell.refreshSetups()'));
  });
  it('after a while it says what to do about a Signet that does not answer', () => {
    expect(screen('checking').text).not.toContain('setup.work.slow');
    expect(screen('checking-slow').text).toContain('setup.work.slow');
    expect(source).toMatch(/SLOW_AFTER_MS = 10_000/);
  });
});

describe('what a failed sign-in says is left on the device', () => {
  it('a set-up that is still there is named, with the way to it, and never "Nothing was saved"', () => {
    const kept = screen('kept');
    expect(kept.text).toContain('setup.unfinished.title');
    expect(kept.text).toContain('setup.signin.kept');
    expect(kept.text).not.toContain('setup.signin.failed');
    expect(kept.buttons.map((b) => b.label)).toEqual(['setup.signin.list']);
    expect(m['setup.signin.kept']).toContain('still on this device');
  });
  it('the words come from what the device holds after the failure, whichever step threw', () => {
    for (const name of ['run', 'retry', 'cancel']) expect(body(name)).toContain('await lost()');
    expect(body('lost')).toContain('shell.refreshSetups()');
    expect(body('lost')).toContain('shell.snap.unfinished');
  });
  it('only the pairing that kept nothing says so', () => {
    expect(Object.entries(m).filter(([, text]) => typeof text === 'string' && /nothing was (?:saved|kept)/i.test(text)).map(([id]) => id)).toEqual(['setup.signin.failed.unknown']);
    expect(m['setup.signin.failed.unclear']).not.toMatch(/nothing/i);
  });
});

describe('a person who is already set up here', () => {
  it('is taken to the list of people, and what this sign-in made is removed on the way', () => {
    expect(screen('already').buttons).toEqual([{ label: 'setup.signin.list', off: false }]);
    expect(source).toMatch(/phase\.kind === 'already'[\s\S]*?onclick=\{\(\) => void cancel\(showPeople\)\}/);
    expect(m['setup.signin.list']).toBe('Show the list of people');
  });
});

describe('what Signet is', () => {
  it('is said before anything is scanned, with no web address (17 S16)', () => {
    expect(screen('qr-ready-trusted').text).toContain('setup.signin.separate');
    expect(m['setup.signin.separate']).toContain('separate app');
    for (const id of ['setup.signin.separate', 'setup.welcome.signet']) expect(m[id]).not.toMatch(/https?:|\.app\b|\.com\b|www\./);
  });
});
