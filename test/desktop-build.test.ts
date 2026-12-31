import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { androidBuildChecks } from '../scripts/android-build-check.mjs';
import { desktopBuildChecks } from '../scripts/desktop-build-check.mjs';
import { assertReleaseEnv, remapFlags, rustFlags, tauriBuildArgs } from '../scripts/desktop-build.mjs';

describe('desktop build path remapping', () => {
  it('remaps home, rustup, cargo and the checkout, the most specific last', () => {
    expect(remapFlags({ home: '/h/u', cargoHome: '/h/u/.cargo', rustupHome: '/h/u/.rustup', root: '/h/u/src/app' })).toEqual([
      '--remap-path-prefix=/h/u=/home', '--remap-path-prefix=/h/u/.rustup=/rustup', '--remap-path-prefix=/h/u/.cargo=/cargo', '--remap-path-prefix=/h/u/src/app=/fathom',
    ]);
  });
  it('honours CARGO_HOME and RUSTUP_HOME and keeps the flags the caller set', () => {
    const flags = rustFlags({ HOME: '/h/u', CARGO_HOME: '/opt/cargo', RUSTUP_HOME: '/opt/rustup', RUSTFLAGS: '-C target-cpu=native' }, '/h/u/app');
    expect(flags.startsWith('-C target-cpu=native --remap-path-prefix=/h/u=/home')).toBe(true);
    expect(flags).toContain('--remap-path-prefix=/opt/cargo=/cargo');
    expect(flags).toContain('--remap-path-prefix=/opt/rustup=/rustup');
    expect(flags.endsWith('--remap-path-prefix=/h/u/app=/fathom')).toBe(true);
  });
  it('defaults the cargo and rustup homes under HOME', () => {
    expect(rustFlags({ HOME: '/h/u' }, '/r')).toContain('--remap-path-prefix=/h/u/.cargo=/cargo');
  });
  it('refuses a path that cannot be written as a flag', () => {
    expect(() => remapFlags({ home: '/h/a=b', cargoHome: '/c', rustupHome: '/r', root: '/x' })).toThrow(/"="/);
  });
});

describe('desktop build arguments', () => {
  it('builds the executable only unless installers are asked for', () => {
    expect(tauriBuildArgs([])).toEqual(['build', '--no-bundle']);
    expect(tauriBuildArgs(['--target', 'x86_64-unknown-linux-gnu'])).toEqual(['build', '--no-bundle', '--target', 'x86_64-unknown-linux-gnu']);
  });
  it('builds the named installers, in the form Tauri takes, without --no-bundle', () => {
    expect(tauriBuildArgs(['--bundles', 'deb'])).toEqual(['build', '--bundles', 'deb']);
    expect(tauriBuildArgs(['-b', 'deb'])).toEqual(['build', '-b', 'deb']);
    expect(tauriBuildArgs(['--no-bundle'])).toEqual(['build', '--no-bundle']);
  });
  it('refuses a debug build and a feature or config override, which a release must not take', () => {
    for (const bad of [['--debug'], ['-d'], ['--features', 'probe'], ['-f', 'probe'], ['--features=probe'], ['--config', 'x.json'], ['-c', 'x.json'], ['--config=x.json'], ['-dv'], ['-vd'], ['-vf', 'probe'], ['-cx.json'], ['-fprobe'], ['--', '--features', 'probe'], ['--', '-F', 'probe'], ['--', '--profile', 'dev'], ['--profile=dev'], ['--all-features']]) {
      expect(() => tauriBuildArgs(bad)).toThrow(/release/);
    }
    // Clustered short flags that hold no refused one pass.
    expect(tauriBuildArgs(['-v', '-b', 'deb'])).toEqual(['build', '-v', '-b', 'deb']);
    expect(tauriBuildArgs(['-vb', 'deb'])).toEqual(['build', '-vb', 'deb']);
    expect(tauriBuildArgs(['-bdeb'])).toEqual(['build', '-bdeb']);
    expect(tauriBuildArgs(['--', '--locked'])).toEqual(['build', '--no-bundle', '--', '--locked']);
  });
});


describe('desktop release environment', () => {
  it('refuses environment routes around the release probe guard', () => {
    expect(() => assertReleaseEnv({})).not.toThrow();
    for (const env of [{ TAURI_CONFIG: '{"build":{"features":["probe"]}}' }, { CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS: 'true' }, { TAURI_CONFIG: '' }]) {
      expect(() => assertReleaseEnv(env)).toThrow(/not allowed in a release build/);
    }
  });
  it('refuses FATHOM_TEST_BUILD, which would let the web build carry the test signer or the Join diagnostics', () => {
    for (const value of ['1', '0', '']) expect(() => assertReleaseEnv({ FATHOM_TEST_BUILD: value })).toThrow(/FATHOM_TEST_BUILD is not allowed in a release build/);
  });
});

describe('desktop build check', () => {
  const normal = { target: 'desktop', testSigner: false, joinTrace: false };
  const gates = [['scripts/check-bundle.mjs'], ['scripts/size.mjs'], ['scripts/csp.mjs'], ['scripts/signer-relays-check.mjs']];
  it('runs the same gates as the Android build on a build that may be released', () => {
    expect(desktopBuildChecks(normal, {})).toEqual(gates);
    expect(desktopBuildChecks(normal, {})).toEqual(androidBuildChecks({ ...normal, target: 'android' }, {}));
  });
  it('refuses the test signer and the Join diagnostics unless the caller says it is a test build', () => {
    expect(() => desktopBuildChecks({ ...normal, testSigner: true }, {})).toThrow(/test signer.*FATHOM_TEST_BUILD=1/);
    expect(() => desktopBuildChecks({ ...normal, joinTrace: true }, {})).toThrow(/Join diagnostics.*FATHOM_TEST_BUILD=1/);
    expect(desktopBuildChecks({ ...normal, testSigner: true }, { FATHOM_TEST_BUILD: '1' })).toEqual([['scripts/check-bundle.mjs', '--expect']]);
  });
  it('refuses a missing marker and another target', () => {
    expect(() => desktopBuildChecks(null, {})).toThrow(/does not exist/);
    for (const target of ['web', 'android', undefined]) expect(() => desktopBuildChecks({ ...normal, target }, {})).toThrow(/not desktop/);
  });
  it('is what desktop:web, the first step of every desktop package, runs straight after the web build', () => {
    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<string, string>;
    expect(scripts['desktop:web']).toMatch(/^VITE_FATHOM_TARGET=desktop vite build && node scripts\/desktop-build-check\.mjs && /);
    expect(JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).build.beforeBuildCommand).toBe('npm run desktop:web');
  });
});
