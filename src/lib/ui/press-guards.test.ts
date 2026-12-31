import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A press that awaits the core must free its button again when the core throws (spec 01 §4 / 15 §5: a problem is a message and a way on, never a dead screen). The repository has no DOM test environment, so these read each handler's body from the source.
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
/** The text of the first function whose head starts with `head`, up to the next function head at the same indent. */
function body(source: string, head: string): string {
  const at = source.indexOf(head);
  expect(at, `${head} is in the source`).toBeGreaterThan(-1);
  const rest = source.slice(at + head.length);
  const end = rest.search(/\n {2}(?:async )?function |\n {2}\/\*\*|\n {2}\/\/ |\n<\/script>/);
  return source.slice(at, at + head.length + (end === -1 ? rest.length : end));
}
const frees = (fn: string): boolean => /finally \{[^}]*busy = false/.test(fn);

describe('sign-in presses free the screen when the work throws', () => {
  const src = read('./setup/SignIn.svelte');
  // `lost` puts the message up: from what the device still holds, and also when the device cannot be read.
  it('Try again never holds the buttons, and a throw ends in the message', () => { const fn = body(src, 'async function retry()'); expect(fn).not.toContain('busy = true'); expect(fn).toMatch(/catch \{ if \(mine === attempt\) await lost\(\); \}/); });
  it('Cancel', () => { const fn = body(src, 'async function cancel('); expect(frees(fn)).toBe(true); expect(fn).toMatch(/catch \{ await lost\(\); \}/); });
  it('a sign-in that throws leaves a message and Try again, never the old code', () => {
    expect(body(src, 'async function run(')).toMatch(/try \{ await follow\(work\); \} catch \{ if \(mine === attempt\) await lost\(\); \}/);
    const fn = body(src, 'async function lost(');
    expect(fn).toMatch(/await shell\.refreshSetups\(\)\.catch\(/);
    expect(fn).toContain("kind: 'failed'");
  });
});

describe('family and lock forms free the form when the begin throws', () => {
  it.each([
    ['./settings/AddGuardian.svelte', 'async function onsubmit(', 'family.begin.generic'],
    ['./settings/InviteAgain.svelte', 'async function invite(', 'family.begin.generic'],
    ['./settings/AddChildForm.svelte', 'async function go(', 'family.begin.generic'],
    ['./settings/AddChildToDevice.svelte', 'async function start(', 'family.begin.generic'],
    ['./settings/RemoveChildProfile.svelte', 'async function start(', 'family.begin.generic'],
    ['./settings/LockForm.svelte', 'async function onsubmit(', 'lock.form.error'],
  ])('%s', (file, head, message) => {
    const fn = body(read(file), head);
    expect(frees(fn)).toBe(true);
    expect(fn).toContain(`'${message}'`);
  });
});

describe('the give-up press on the restore banner frees itself when the core throws', () => {
  it('RestoreBanner', () => expect(body(read('./backup/RestoreBanner.svelte'), 'async function giveUp()')).toMatch(/try \{ const \{ familyHost \} = await import\('[^']+'\); r = await familyHost\.giveUpFinishingRestore\(\); \} catch/));
});

describe('Me → Save takes one press at a time (review R8-09: a double press made two settings items)', () => {
  const src = read('./settings/MeSection.svelte');
  it('a press while a save is out does nothing, and the save frees the button whatever happens', () => {
    const fn = body(src, 'async function onsubmit(');
    expect(fn).toMatch(/if \(saving\) return;[^]*saving = true;/);
    expect(fn).toMatch(/finally \{[^}]*saving = false/);
  });
  it('the button is disabled while saving', () => expect(src).toMatch(/<button type="submit" class="primary" disabled=\{saving \|\|/));
});

describe('a part of the entry editor that cannot load is reported, never left as an unhandled rejection', () => {
  it('every lazy import in the markup goes through the frame’s `part`', () => {
    const awaits = [...read('./log/EntryEditor.svelte').matchAll(/\{#await ([^}]*)\}/g)].map((m) => m[1]!);
    expect(awaits.length).toBeGreaterThan(0);
    for (const loading of awaits) expect(loading).toMatch(/^part\(import\('[^']+'\)\) then /);
  });
});
