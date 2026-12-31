import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The repository has no DOM test environment: the size of the link is read from the source.
const src = readFileSync(new URL('./LockScreen.svelte', import.meta.url), 'utf8');

describe('the lock screen’s "forgotten" link', () => {
  it('is as tall as the app’s other targets', () => {
    expect(src).toMatch(/<p class="forgot">\s*<a href=\{forgottenLockHref\(profile\.id\)\}>/);
    const rule = src.match(/\.forgot a \{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('display: inline-flex');
    expect(rule).toContain('align-items: center');
    expect(rule).toContain('min-height: var(--target)');
  });
});
