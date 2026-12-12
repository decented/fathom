import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

// Only a person's press may open My Signet (the owner's ruling, 01 §2; docs/m5-nip55.md). `session.retry()`, `shell.retryWork()` and the signer's `allowOneScreen()` set the mark that lets it, so every call site is listed here by what it follows. A new caller fails this test until someone says which it is: a timer, an effect or anything else automatic uses `recheckPending` instead.
// Read from the source, so it says what calls what and not that a button's click reaches it (the repository has no DOM test environment).

const SETTERS = /\bretryWork\(\)|\bsession\??\.retry\(\)|\ballowSignerScreen\(\)|\ballowOneScreen\?\.\(\)/g;

const ROOT = new URL('../', import.meta.url).pathname;
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return /\.(ts|svelte)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}
/** Comments say these names too. */
const code = (text: string): string => text.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).map((line) => line.replace(/\s\/\/ .*$/, '')).join('\n');

const CALLERS: Readonly<Record<string, { count: number; what: string }>> = {
  // Each of these follows a person's press.
  'ui/setup/JoinStep.svelte': { count: 2, what: 'press: Check again; press: the join button, after its save' },
  'ui/setup/Working.svelte': { count: 1, what: 'press: tryAgain, from Try again and the fix screen\'s button' },
  'ui/shell/AppFrame.svelte': { count: 1, what: 'press: the finishing-restore banner\'s Try again' },
  'ui/settings/FlowStatus.svelte': { count: 1, what: 'press: a flow\'s Try again' },
  'ui/settings/SignerAskLine.svelte': { count: 1, what: 'press: the button' },
  'ui/calendar/CalendarEditor.svelte': { count: 1, what: 'press: Try again while an audience waits' },
  'ui/settings/family-host.svelte.ts': { count: 9, what: 'press: eight submits and buttons (audience, edit, storage, remove, set up again, remove device, signer only, cut); press: a yes in the confirm dialog' },
  'app/backup.ts': { count: 2, what: 'press: a restore the person started; press: giving up an unreadable note' },
  'app/first-run.ts': { count: 1, what: 'press: the fix screen\'s button, through the sign-in\'s retry' },
  // The definitions, not callers.
  'app/runtime.ts': { count: 3, what: 'definition: allowSignerScreen on the interface; retry and allowSignerScreen on the session' },
  'ui/shell/shell.svelte.ts': { count: 1, what: 'definition: retryWork' },
};

it('every setter of the mark is a press, and each is listed', () => {
  const found: Record<string, number> = {};
  for (const path of files(ROOT)) {
    const hits = code(readFileSync(path, 'utf8')).match(SETTERS);
    if (hits) found[relative(ROOT, path)] = hits.length;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(CALLERS).map(([path, { count }]) => [path, count])));
});
