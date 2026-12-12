import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildOnce, playwrightRunId } from './build-once';

// The Playwright webServer's build swaps the signer for the in-page fake (VITE_FATHOM_TEST_SIGNER=1, src/lib/ui/setup/signers.ts), which removes the wire from sign-in, opening, restore and re-key.
// The one spec that reads the wire (signer-wire.spec.ts) needs the app as shipped: the real signer adapter, on the same screens. This makes that build beside the webServer's, never in its place.
// Three spec files ask for it from parallel workers: it is built once per Playwright run (build-once.ts), never while another worker serves from it. Its lock and done marker live in
// `build-real-signer-once/` (git-ignored as `build-*/`), outside the folder the adapter empties.
const BUILD_DIR = 'build-real-signer', OUT = BUILD_DIR, STATE = 'build-real-signer-once';

/** The folder holding a web build with the real signer. FATHOM_REAL_SIGNER_REUSE=1 keeps a build already there, for quick local iteration. */
export function buildWithRealSigner(): string {
  if (process.env['FATHOM_REAL_SIGNER_REUSE'] === '1' && existsSync(join(OUT, '200.html'))) return OUT;
  buildOnce(STATE, playwrightRunId(), () => {
    execFileSync('node', ['node_modules/vite/bin/vite.js', 'build'], {
      env: { ...process.env, VITE_FATHOM_TEST_SIGNER: '', VITE_FATHOM_TARGET: 'web', FATHOM_BUILD_DIR: BUILD_DIR },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  });
  return OUT;
}
