import { describe, expect, it } from 'vitest';
import { resolveBuildTarget } from '../scripts/build-target.mjs';

describe('resolveBuildTarget', () => {
  it('is web when unset or empty', () => {
    expect(resolveBuildTarget({})).toBe('web');
    expect(resolveBuildTarget({ VITE_FATHOM_TARGET: '' })).toBe('web');
  });
  it('accepts the three targets', () => {
    for (const t of ['web', 'android', 'desktop'] as const) expect(resolveBuildTarget({ VITE_FATHOM_TARGET: t })).toBe(t);
  });
  it('fails the build on any other value, and ignores unrelated variables', () => {
    expect(() => resolveBuildTarget({ VITE_FATHOM_TARGET: 'Android' })).toThrow(/web, android, desktop/);
    expect(() => resolveBuildTarget({ VITE_FATHOM_TARGET: '1' })).toThrow();
    expect(resolveBuildTarget({ VITE_FATHOM_TEST_SIGNER: '1' })).toBe('web');
  });
});
