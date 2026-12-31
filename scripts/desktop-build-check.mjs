// The desktop web build's gates (spec 16 §9, 16 §27): the same ones the Android build runs (scripts/android-build-check.mjs), on the build the shell is about to embed. `npm run desktop:web`, the Tauri
// build's first step, runs this right after `vite build`, so an installer is never made from a build that is over the size budget, has lost its policy or names a relay or server it should not,
// whether or not CI has seen the commit. src-tauri/build_marker.rs refuses a release that carries the test signer or the Join diagnostics, whatever this script was told.
//   node scripts/desktop-build-check.mjs     run after VITE_FATHOM_TARGET=desktop vite build (desktop:web does)
import { fileURLToPath } from 'node:url';
import { appBuildChecks, runAppBuildChecks } from './android-build-check.mjs';

/**
 * @param {{ target?: unknown; testSigner?: unknown; joinTrace?: unknown } | null} marker
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[][]}
 */
export function desktopBuildChecks(marker, env = process.env) {
  return appBuildChecks('desktop', marker, env);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runAppBuildChecks('desktop');
