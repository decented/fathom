// The build target (spec 14 §3): one web build per target, chosen by VITE_FATHOM_TARGET at build time. Unset or empty is `web`.
// Any other value than the three below fails the build, so a misspelt target never ships as the web build.
export const BUILD_TARGETS = /** @type {const} */ (['web', 'android', 'desktop']);

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {'web' | 'android' | 'desktop'}
 */
export function resolveBuildTarget(env = process.env) {
  const raw = env['VITE_FATHOM_TARGET'];
  if (raw === undefined || raw === '') return 'web';
  const found = BUILD_TARGETS.find((t) => t === raw);
  if (!found) throw new Error(`VITE_FATHOM_TARGET must be one of ${BUILD_TARGETS.join(', ')}, not "${raw}"`);
  return found;
}

/**
 * The directory a build is written to, and that the static adapter empties first (svelte.config.js): `build`, or `build-` and a name for the test builds that must not touch `build/`
 * (`.gitignore` ignores both). Any other value fails, so a stray FATHOM_BUILD_DIR can never name a directory of the source tree.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveBuildDir(env = process.env) {
  const raw = env['FATHOM_BUILD_DIR'];
  if (raw === undefined || raw === '') return 'build';
  if (raw !== 'build' && !/^build-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) throw new Error(`FATHOM_BUILD_DIR must be "build" or a name that starts with "build-" (letters, digits, dots, dashes), not "${raw}"`);
  if (raw.includes('..')) throw new Error(`FATHOM_BUILD_DIR must not contain "..", not "${raw}"`);
  return raw;
}
