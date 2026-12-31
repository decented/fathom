import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// A finished restore leaves the list of unfinished set-ups before the page changes, and "no set-up in focus" is also what a person who has not signed in looks like. The screen keeps saying the
// restore is done until the app opens. The repository has no DOM test environment, so this reads the branch from the source.
const source = readFileSync(new URL('./RestoreStep.svelte', import.meta.url), 'utf8');
const markup = source.slice(source.indexOf('</script>'));

it('a finished restore never falls back to "Sign in to open your backup"', () => {
  expect(markup).toMatch(/\{#if focus === null && done && leftOut === null\}\s*<p class="status" role="status">\{t\('setup\.restore\.done'\)\}<\/p>\s*\{:else if focus === null && !done\}\s*<p class="lede">\{t\('setup\.restore\.signInFirst'\)\}/);
});
