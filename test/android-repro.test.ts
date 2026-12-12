import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLEAN_PATHS, diffDigests, diffListings, digestTree, parseArgs, REMOVED_ENV } from '../scripts/android-repro.mjs';

describe('android reproducibility check', () => {
  it('hashes every file of a tree by relative path, and says exactly which differ', () => {
    const root = mkdtempSync(join(tmpdir(), 'fathom-repro-'));
    try {
      for (const name of ['a', 'b']) { mkdirSync(join(root, name, 'sub'), { recursive: true }); writeFileSync(join(root, name, 'same'), 'x'); writeFileSync(join(root, name, 'sub', 'file'), name === 'a' ? '1' : '2'); }
      writeFileSync(join(root, 'a', 'only-a'), 'a'); writeFileSync(join(root, 'b', 'only-b'), 'b');
      const a = digestTree(join(root, 'a')), b = digestTree(join(root, 'b'));
      expect([...a.keys()]).toEqual(['only-a', 'same', 'sub/file']);
      expect(diffDigests(a, b)).toEqual({ onlyA: ['only-a'], onlyB: ['only-b'], changed: ['sub/file'] });
      expect(diffDigests(a, a)).toEqual({ onlyA: [], onlyB: [], changed: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('reports the listing lines that differ, which a content hash does not cover (entry order, dates)', () => {
    expect(diffListings('x\ny', 'x\ny')).toEqual([]);
    expect(diffListings('x\ny', 'x\nz')).toEqual(['- y\n+ z']);
    expect(diffListings('x', 'x\nz')).toEqual(['- (none)\n+ z']);
  });
  it('reads its options, and refuses a wrong one', () => {
    expect(parseArgs([])).toEqual({ secondTree: null, versionCode: 1, out: null, online: false, allowDirty: false });
    expect(parseArgs(['--version-code', '40', '--online', '--allow-dirty']).versionCode).toBe(40);
    expect(() => parseArgs(['--version-code', '0'])).toThrow(/integer/);
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown option/);
    expect(() => parseArgs(['--out'])).toThrow(/needs a value/);
  });
  it('starts each build from nothing: no earlier output is left, and Gradle\'s library build under node_modules is among what goes', () => {
    for (const path of ['build', 'android/app/build', 'android/app/src/main/assets', 'android/capacitor-cordova-android-plugins', 'node_modules/@capacitor/android/capacitor/build']) expect(CLEAN_PATHS).toContain(path);
    expect(CLEAN_PATHS).not.toContain('node_modules');
  });
  it('keeps the test signer, the Join diagnostics and a signing file out of the builds', () => {
    for (const name of ['FATHOM_SIGNING_PROPERTIES', 'VITE_FATHOM_TEST_SIGNER', 'VITE_FATHOM_JOIN_TRACE', 'FATHOM_TEST_BUILD']) expect(REMOVED_ENV).toContain(name);
  });
});
