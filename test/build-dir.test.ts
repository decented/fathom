import { describe, expect, it } from 'vitest';
import { resolveBuildDir } from '../scripts/build-target.mjs';

// FATHOM_BUILD_DIR names the directory the static adapter writes and empties (svelte.config.js), so it may only be `build` or a `build-` name of the test builds (`.gitignore` ignores both).
describe('resolveBuildDir', () => {
  it('is build when unset or empty', () => {
    expect(resolveBuildDir({})).toBe('build');
    expect(resolveBuildDir({ FATHOM_BUILD_DIR: '' })).toBe('build');
  });
  it('accepts build and build-* names of one path segment', () => {
    for (const name of ['build', 'build-relays-shipped', 'build-x', 'build-a.b_c']) expect(resolveBuildDir({ FATHOM_BUILD_DIR: name })).toBe(name);
  });
  it('fails on any other name, because the adapter deletes the directory', () => {
    for (const name of ['.', '..', '/', '/home', 'src', 'src/lib', '../build', 'build/', 'build/x', 'build-', 'build-../src', 'build-a/b', 'builds', 'Build-x', ' build', 'node_modules']) {
      expect(() => resolveBuildDir({ FATHOM_BUILD_DIR: name }), name).toThrow(/FATHOM_BUILD_DIR/);
    }
  });
});
