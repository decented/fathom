// The build marker: `build/.fathom-build.json` records which target, signer, Join diagnostics and signer relays the web build was made for, so the desktop shell (src-tauri/build.rs) can refuse
// to embed a build that is not the desktop build, or that carries the test signer, and the Android release (android/app/build.gradle, scripts/android-build-check.mjs) can refuse either.
// Every target writes it; the desktop shell never serves it (src-tauri/src/serve.rs), and Android leaves dotfiles out of the APK (aapt's `.*` ignore rule).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveBuildTarget } from './build-target.mjs';
import { resolveSignerRelays } from './signer-relays.mjs';
import { sourceCommit } from './build-identity.mjs';

export const MARKER_FILE = '.fathom-build.json';

/**
 * The test signer is on only for exactly VITE_FATHOM_TEST_SIGNER=1 (vite.config.ts pins it the same way).
 * @param {Record<string, string | undefined>} [env]
 */
export function testSignerOn(env = process.env) {
  return env['VITE_FATHOM_TEST_SIGNER'] === '1';
}

/**
 * The Join diagnostics (docs/join-diagnostics.md) are on only for exactly VITE_FATHOM_JOIN_TRACE=1 (vite.config.ts pins it the same way, so a `.env` file cannot turn them on behind the marker's back).
 * @param {Record<string, string | undefined>} [env]
 */
export function joinTraceOn(env = process.env) {
  return env['VITE_FATHOM_JOIN_TRACE'] === '1';
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ target: 'web' | 'android' | 'desktop'; testSigner: boolean; joinTrace: boolean; signerRelays: string[] }}
 */
export function buildMarker(env = process.env) {
  return { target: resolveBuildTarget(env), testSigner: testSignerOn(env), joinTrace: joinTraceOn(env), signerRelays: resolveSignerRelays(env) };
}

/**
 * What a marker says the build carries that no release may (spec 16 §9; docs/join-diagnostics.md): the test signer, the Join diagnostics. A field that is not exactly `false` counts, so a
 * marker from before a field existed, or a malformed one, never passes as releasable.
 * @param {{ testSigner?: unknown; joinTrace?: unknown } | null | undefined} marker
 * @returns {string[]}
 */
export function releaseBlockers(marker) {
  return [...(marker?.testSigner === false ? [] : ['the test signer']), ...(marker?.joinTrace === false ? [] : ['the Join diagnostics'])];
}

/**
 * A build that carries what no release may passes the gates only when the caller says, with FATHOM_TEST_BUILD=1, that it is a test build that is never released.
 * @param {{ testSigner?: unknown; joinTrace?: unknown } | null | undefined} marker
 * @param {Record<string, string | undefined>} [env]
 */
export function assertReleasable(marker, env = process.env) {
  const blockers = releaseBlockers(marker);
  if (blockers.length && env['FATHOM_TEST_BUILD'] !== '1') {
    throw new Error(`build check: the build carries ${blockers.join(' and ')}, which no release may. Rebuild without VITE_FATHOM_TEST_SIGNER and VITE_FATHOM_JOIN_TRACE, or, for a test build that is never released, set FATHOM_TEST_BUILD=1`);
  }
}

/**
 * @param {string} dir the build output directory
 * @param {Record<string, string | undefined>} [env]
 */
export function writeBuildMarker(dir, env = process.env) {
  // The marker also names the commit the bundle was made from (scripts/build-identity.mjs); the Android release guard compares it with the commit the package is built at.
  writeFileSync(path.join(dir, MARKER_FILE), `${JSON.stringify({ ...buildMarker(env), commit: sourceCommit(env) })}\n`);
}
