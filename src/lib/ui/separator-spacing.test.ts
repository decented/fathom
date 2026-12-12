import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Svelte drops the space right after `{#if ...}`, so "never{#if x} · y{/if}" showed as "never· y" (trial 34: "Last updated: never· ..." and "Android· android"). A separator
// that follows a block opening is written as `{' · '}`.
function svelteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? svelteFiles(path) : path.endsWith('.svelte') ? [path] : [];
  });
}

describe('separators after a block opening', () => {
  it('are never plain text, which Svelte would trim', () => {
    const bad = svelteFiles('src').filter((f) => /\{(#if[^}]*|:else if[^}]*|:else|#each[^}]*)\}\s*·/.test(readFileSync(f, 'utf8')));
    expect(bad).toEqual([]);
  });
});
