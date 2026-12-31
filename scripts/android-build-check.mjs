// The Android web build's gates (spec 16 §9, 14 §10, 16 §27; review R10-01). `npm run build:android` runs this right after `vite build`, before Capacitor copies the build into the
// Android project, so a build that fails it never reaches the packaged assets. It reads the build's marker, not the shell it runs in:
//   - a build for another target fails;
//   - a build that may be released runs the same gates as `check:build:one`: the bundle check, the size budget, the page's policy and the signer relays;
//   - a build carrying the test signer or the Join diagnostics fails unless the caller says it is a test build (FATHOM_TEST_BUILD=1: the mode 2 recipe in docs/android-trial.md, an
//     engineering APK with docs/join-diagnostics.md on). With the test signer the bundle check then runs in its opposite sense (`--expect`: the fake signer must be there); the size
//     budget, the policy and the signer relays are checks of what may ship, and are not run on it.
// android/app/build.gradle refuses a release (`assembleRelease`, `bundleRelease`) whose packaged marker says anything but a releasable Android build, whatever this script was told.
//   node scripts/android-build-check.mjs     run after VITE_FATHOM_TARGET=android vite build (build:android does)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertReleasable, MARKER_FILE } from './build-marker.mjs';

/**
 * The scripts to run on an app build (Android or desktop) with this marker, each as node arguments; throws for a build that must not go on.
 * @param {'android' | 'desktop'} target the app being built
 * @param {{ target?: unknown; testSigner?: unknown; joinTrace?: unknown } | null} marker the build's marker, or null when it has none
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[][]}
 */
export function appBuildChecks(target, marker, env = process.env) {
  if (!marker) throw new Error(`${target} build check: build/${MARKER_FILE} does not exist (run VITE_FATHOM_TARGET=${target} vite build first)`);
  if (marker.target !== target) throw new Error(`${target} build check: the build is for the ${JSON.stringify(marker.target)} target, not ${target}`);
  if (typeof marker.testSigner !== 'boolean' || typeof marker.joinTrace !== 'boolean') throw new Error(`${target} build check: the build marker has no boolean testSigner and joinTrace`);
  assertReleasable(marker, env);
  if (marker.testSigner) return [['scripts/check-bundle.mjs', '--expect']];
  return [['scripts/check-bundle.mjs'], ['scripts/size.mjs'], ['scripts/csp.mjs'], ['scripts/signer-relays-check.mjs']];
}

/**
 * @param {{ target?: unknown; testSigner?: unknown; joinTrace?: unknown } | null} marker
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[][]}
 */
export function androidBuildChecks(marker, env = process.env) {
  return appBuildChecks('android', marker, env);
}

/**
 * Runs the checks on build/ and ends the process on the first that fails.
 * @param {'android' | 'desktop'} target
 */
export function runAppBuildChecks(target) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const file = join(root, 'build', MARKER_FILE);
  const marker = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  for (const args of appBuildChecks(target, marker)) {
    const run = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
    if (run.error) throw run.error;
    if (run.status !== 0) process.exit(run.status ?? 1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runAppBuildChecks('android');
