import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';

const fixtureRoots: string[] = [];
const source = new URL('../scripts/android-trial.mjs', import.meta.url);
const config = new URL('../capacitor.config.json', import.meta.url);
const release = 'android/app/build/outputs/apk/release';

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'fathom-trial-builder-'));
  fixtureRoots.push(folder);
  const main = join(folder, 'main checkout');
  const sdk = join(folder, 'sdk');
  mkdirSync(join(main, 'scripts'), { recursive: true });
  copyFileSync(source, join(main, 'scripts/android-trial.mjs'));
  copyFileSync(config, join(main, 'capacitor.config.json'));
  writeFileSync(join(main, 'scripts/run-trial.mjs'), `
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTrial } from './android-trial.mjs';
buildTrial(process.env, process.cwd(), (root, command, args, env) => {
  if (command === 'keytool') {
    writeFileSync(args[args.indexOf('-keystore') + 1], 'simulated key');
  } else if (command === 'npm' || command === 'node') {
    return;
  } else if (command === 'fixture-gradle') {
    if (env.READY) {
      writeFileSync(env.READY, 'ready');
      const until = Date.now() + 5000;
      while (!existsSync(env.RELEASE)) {
        if (Date.now() > until) throw new Error('Fake Gradle pause expired');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    const release = join(root, '${release}');
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, 'app-release-unsigned.apk'), args.find((arg) => arg.startsWith('-PfathomVersionCode=')));
  } else if (command.endsWith('/apksigner')) {
    if (args[0] === 'sign') copyFileSync(args.at(-1), args[args.indexOf('--out') + 1]);
    else if (env.REFUSE_VERIFY === '1') throw new Error('Simulated signature verification failed');
  } else {
    throw new Error('Unexpected fixture tool: ' + command);
  }
});`);
  const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'trial fixture');
  const attached = join(folder, 'attached checkout');
  git('worktree', 'add', '--detach', attached);

  function options(checkout: string, signing: string, extra: Record<string, string> = {}) {
    return { cwd: checkout, env: {
      PATH: process.env.PATH, ANDROID_HOME: sdk,
      FATHOM_TRIAL_SIGNING_DIR: signing, FATHOM_GRADLE_COMMAND: 'fixture-gradle', ...extra,
    } };
  }
  function run(checkout: string, signing: string, extra?: Record<string, string>) {
    return spawnSync(process.execPath, ['scripts/run-trial.mjs'], { ...options(checkout, signing, extra), encoding: 'utf8', timeout: 7000 });
  }
  async function pauseBuild(checkout: string, signing: string) {
    const ready = join(folder, 'waiting'), release = join(folder, 'proceed');
    const child = spawn(process.execPath, ['scripts/run-trial.mjs'], { ...options(checkout, signing, { READY: ready, RELEASE: release }), stdio: 'ignore' });
    const done = new Promise((resolve) => child.once('exit', resolve));
    const until = Date.now() + 4000;
    while (!existsSync(ready) && Date.now() < until) await delay(20);
    if (!existsSync(ready)) throw new Error('Fake Gradle did not start');
    return async () => {
      writeFileSync(release, 'continue');
      return await done;
    };
  }
  const artifact = (checkout: string, version: number) => join(checkout, release, `fathom-android-trial-${version}.apk`);
  return { folder, main, attached, run, pauseBuild, artifact };
}

afterEach(() => {
  for (const folder of fixtureRoots.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('Android trial builder', () => {
  it('refuses repository and worktree destinations, including symlinks and missing descendants', () => {
    const { folder, main, attached, run } = fixture();
    const alias = join(folder, 'checkout alias');
    symlinkSync(main, alias, 'dir');
    for (const [checkout, signing] of [
      [main, 'trial credentials'],
      [main, join(alias, 'uncreated/trial credentials')],
      [main, join(attached, 'trial credentials')],
      [attached, join(main, 'trial credentials')],
      [attached, join(main, '.git/trial credentials')],
    ] as const) {
      const result = run(checkout, signing);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('must be outside the repository and all of its worktrees');
      expect(existsSync(resolve(checkout, signing))).toBe(false);
    }
    expect(existsSync(join(main, 'uncreated'))).toBe(false);
  });

  it('uses an external destination via its canonical path and does not follow credential links', () => {
    const { folder, main, run, artifact } = fixture();
    const signing = join(folder, 'external signing');
    const alias = join(main, 'safe external link');
    mkdirSync(signing);
    symlinkSync(signing, alias, 'dir');
    const valid = run(main, join(alias, 'new identity'));
    expect(valid.stderr).toBe('');
    expect(valid.status).toBe(0);
    expect(readFileSync(artifact(main, 1), 'utf8')).toBe('-PfathomVersionCode=1');

    const linked = join(signing, 'linked');
    mkdirSync(linked);
    symlinkSync(join(main, 'capacitor.config.json'), join(linked, 'fathom-trial.p12'));
    const invalid = run(main, linked);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('regular, unlinked trial signing file');
    expect(existsSync(join(linked, 'password'))).toBe(false);
  });

  it('holds checkout and signing-directory locks for the build, then allows the next version', async () => {
    const { folder, main, attached, run, pauseBuild, artifact } = fixture();
    const signing = join(folder, 'external signing');
    const signingAlias = join(folder, 'external signing alias');
    const otherSigning = join(folder, 'another external signing');
    const finish = await pauseBuild(main, signing);
    try {
      symlinkSync(signing, signingAlias, 'dir');
      const checkoutConflict = run(main, otherSigning);
      expect(checkoutConflict.status).toBe(1);
      expect(checkoutConflict.stderr).toContain('trial checkout is locked');
      expect(existsSync(otherSigning)).toBe(false);
      const signingConflict = run(attached, signingAlias);
      expect(signingConflict.status).toBe(1);
      expect(signingConflict.stderr).toContain('trial signing directory is locked');
    } finally {
      expect(await finish()).toBe(0);
    }
    expect(run(attached, signingAlias).status).toBe(0);
    expect(readFileSync(artifact(main, 1), 'utf8')).toBe('-PfathomVersionCode=1');
    expect(readFileSync(artifact(attached, 2), 'utf8')).toBe('-PfathomVersionCode=2');
    expect(readFileSync(join(signing, 'version-code'), 'utf8')).toBe('2\n');
  });

  it('leaves an existing artifact in the checkout intact', () => {
    const { folder, main, run, artifact } = fixture();
    const original = join(folder, 'first signing directory');
    const other = join(folder, 'second signing directory');
    expect(run(main, original).status).toBe(0);
    const conflict = run(main, other);
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain('Android trial output already exists');
    expect(readFileSync(artifact(main, 1), 'utf8')).toBe('-PfathomVersionCode=1');
    expect(existsSync(join(other, 'version-code'))).toBe(false);
  });

  it('does not publish an unverified file or reuse its reserved code', () => {
    const { folder, main, run, artifact } = fixture();
    const signing = join(folder, 'external signing');
    expect(run(main, signing, { REFUSE_VERIFY: '1' }).status).toBe(1);
    expect(existsSync(artifact(main, 1))).toBe(false);
    expect(readFileSync(join(signing, 'version-code'), 'utf8')).toBe('1\n');
    expect(run(main, signing).status).toBe(0);
    expect(readFileSync(artifact(main, 2), 'utf8')).toBe('-PfathomVersionCode=2');
  });
});
