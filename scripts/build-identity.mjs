// The source identity of a build: which commit the web bundle (and so the Android package) was made from, and the build id the page and its sync worker share
// (docs/m5-release.md "F-Droid: reproducible-build note").
//
// A build made from a clean checkout of one commit, with the same settings, must produce the same bytes, so nothing here reads the clock for it:
//   - the commit is FATHOM_SOURCE_COMMIT when set (a source tarball without git history), else `git rev-parse HEAD`, else '' (not a git checkout, no override);
//   - the tree is dirty when git reports a change to a tracked file or an untracked file that is not ignored; the commit then carries a `-dirty` suffix, so a package made from
//     uncommitted work never claims to be the commit alone;
//   - the build id is a hash of the commit and the build's marker (target, signers, relays), so two differently configured builds of one commit do not share an id, which the
//     sync worker compares (sync-worker-service.ts). A dirty tree, or no commit, has no identity to derive it from, so the id is the build time as before (never reproducible).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function git(args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {string} the 40-hex commit, with `-dirty` after it when the tree has changes; '' when there is no commit to name
 */
export function sourceCommit(env = process.env) {
  const named = (env['FATHOM_SOURCE_COMMIT'] ?? '').trim();
  if (named) {
    if (!/^[0-9a-f]{40}(-dirty)?$/.test(named)) throw new Error('FATHOM_SOURCE_COMMIT must be a full lowercase 40-hex commit id, optionally followed by -dirty');
    return named;
  }
  const head = git(['rev-parse', 'HEAD']);
  if (!head || !/^[0-9a-f]{40}$/.test(head)) return '';
  const changes = git(['status', '--porcelain']);
  return changes === null || changes !== '' ? `${head}-dirty` : head;
}

/**
 * The id the page and its worker share, and the SvelteKit version name.
 * @param {unknown} marker the build marker (build-marker.mjs `buildMarker`), whatever configures the build
 * @param {string} commit from `sourceCommit`
 * @param {() => number} [now]
 */
export function buildId(marker, commit, now = Date.now) {
  if (!commit || commit.endsWith('-dirty')) return String(now());
  return createHash('sha256').update(commit).update('\0').update(JSON.stringify(marker)).digest('hex').slice(0, 20);
}

let memo = null;
/**
 * The identity of the build this process makes: its commit and its id, worked out once so vite.config.ts and svelte.config.js (which both name the id) agree even on a dirty tree, where the id is the time.
 * @param {unknown} marker the build's marker (build-marker.mjs `buildMarker`)
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ commit: string; id: string }}
 */
export function currentIdentity(marker, env = process.env) {
  if (env === process.env && memo) return memo;
  const commit = sourceCommit(env);
  const identity = { commit, id: buildId(marker, commit) };
  if (env === process.env) memo = identity;
  return identity;
}
