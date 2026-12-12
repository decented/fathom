import { describe, expect, it } from 'vitest';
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
});
