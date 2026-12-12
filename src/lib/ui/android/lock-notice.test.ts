import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import TrialNotice from './TrialNotice.svelte';

// The PIN note on Android does not talk about a browser's stored data: the Android catalogue carries its own wording, shown where the web build shows `lock.pinProtects`.
const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('what the Android build says about its PIN', () => {
  it('has wording of its own that names no browser', () => {
    const html = render(TrialNotice, { props: { kind: 'lock' } }).body;
    expect(html).toContain('Keep the phone itself locked');
    expect(html).not.toMatch(/browser/i);
  });
  it.each(['../settings/AppLock.svelte', '../settings/GuardianLockFirst.svelte'])('%s shows it in the Android build and the web wording elsewhere', (file) => {
    const text = source(file);
    expect(text).toMatch(/import\.meta\.env\.VITE_FATHOM_TARGET === 'android'\}.*<TrialNotice kind="lock" \/>.*\{:else\}.*t\(lockWords\('lock\.pinProtects'\)\)/);
  });
});
