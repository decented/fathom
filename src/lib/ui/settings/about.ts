// About (spec 15 §5): the version, the licences and the source repository.

/** The version in package.json, fixed at build time (vite.config.ts `define`); a tool that does not define it (a unit test) reads `0.0.0`. */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

/** The commit this build was made from, in full ('' when unknown, and in a unit test), with `-dirty` after it for a build of uncommitted work (vite.config.ts `define`, scripts/build-identity.mjs). */
export const SOURCE_COMMIT: string = typeof __SOURCE_COMMIT__ === 'string' ? __SOURCE_COMMIT__ : '';

/** The commit as About shows it: twelve characters, and `-dirty` when the build was of uncommitted work; null when the build does not know its commit. */
export function shownCommit(commit: string): string | null {
  const match = /^([0-9a-f]{40})(-dirty)?$/.exec(commit);
  return match ? `${match[1]!.slice(0, 12)}${match[2] ?? ''}` : null;
}

/**
 * Where the source lives. About shows it as a link; null makes About say the build names no address. package.json `repository` names the same address (src/lib/ui/settings/about.test.ts).
 * It is a link the person may follow (it opens in a new window), not an address the app contacts: the build check (scripts/signer-relays-check.mjs) allows this address exactly as written and nothing longer on its host.
 */
export const SOURCE_REPO: string | null = 'https://github.com/decented/fathom';
