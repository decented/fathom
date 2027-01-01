import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { sveltekit } from '@sveltejs/kit/vite';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { buildMarker, joinTraceOn, testSignerOn } from './scripts/build-marker.mjs';
import { resolveBuildDir, resolveBuildTarget } from './scripts/build-target.mjs';
import { resolveSignerRelays } from './scripts/signer-relays.mjs';
import { fathomMessageRegistry } from './scripts/message-registry.mjs';
import { CLOSURE_FILE, NOTICES_FILE } from './scripts/notices.mjs';
import { fathomClosure } from './scripts/notices-collect.mjs';
import { currentIdentity } from './scripts/build-identity.mjs';

// Decision 14 of the M2 build plan (not published): the flag that swaps in the fake signer is pinned to a constant at build time, so a normal build folds the branch away and the
// fake's code is never bundled. It is on only for exactly VITE_FATHOM_TEST_SIGNER=1: '0', 'false', empty or anything else leaves it off (the constant
// is then ''). `npm run check:bundle` proves it.
// Settings, About shows the version from package.json (Task 19 of the build plan), fixed at build time.
const VERSION = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version;

// The build id the page and its sync worker share, and the commit the build is made from (About shows it). Both come from the source, never the clock, for a build of a clean tree, so two builds
// of one commit are the same bytes (scripts/build-identity.mjs).
const IDENTITY = currentIdentity(buildMarker());
const SYNC_BUILD = IDENTITY.id;

// Spec 14 §3: the build target ('web' | 'android' | 'desktop') is pinned to a constant the same way, so the other targets' branches fold away.
const BUILD_TARGET = resolveBuildTarget();

// Spec 01 §2, 14 §10: the signer relays are pinned to a constant the same way, from the same resolver that writes the content security policy (scripts/csp.mjs), so the two cannot differ.
// A private or self-hosted deployment sets VITE_FATHOM_SIGNER_RELAYS to its own list; unset is the shipped list. A build holds only its own list.
const SIGNER_RELAYS = JSON.stringify(resolveSignerRelays());

const TEST_SIGNER = testSignerOn() ? '1' : '';

// The Join diagnostics (docs/join-diagnostics.md) are pinned the same way, from the build's environment only, so a `.env` file cannot turn them on behind the build marker's back.
const JOIN_TRACE = joinTraceOn() ? '1' : '';

export default defineConfig({
  // Plan Task 20: export, restore and re-key are loaded with import(), never with the first page. src/lib/core is pure: `npm run globals` keeps browser and Node globals out of it and `npm run purity` fails any top-level statement that is not a
  // declaration (a call, an assignment, control flow, a bare import), so a module there does nothing but declare and the bundler may drop one nobody uses. Without this, the core index's `export ... from './export/restore'` kept the restore code in the first page's chunk as soon as a lazy chunk used it
  // (`npm run check:bundle` fails if any of it is there).
  // Fathom uses three headless functions of signet-login (createBunkerSigner, buildNostrConnectUri, createBunkerSignerFromNostrConnect), and all three live in its signers module. The root
  // entry also holds the login modal, the age-verification flow and the SDK's own defaults (verify.signet.forgesworn.dev, a nos.lol relay, mysignet.app) that Fathom never calls. Pointing the
  // import at the signers module leaves that code, and the addresses in it, out of every build (scripts/signer-relays-check.mjs, test/signer-relays-build).
  resolve: { alias: [{ find: /^signet-login$/, replacement: fileURLToPath(new URL('./node_modules/signet-login/dist/signers.js', import.meta.url)) }] },
  // A single self-contained worker makes the offline transport graph explicit and verifiable.
  // The third-party notices cover the modules the bundler really put in the build, the Worker's bundle included (scripts/notices-collect.mjs).
  worker: { format: 'iife', plugins: () => [fathomClosure({ main: false })] },
  // The WAV recorder's AudioWorklet module (src/lib/platform/browser/wav-worklet.js) is loaded by URL, and the page's policy (script-src 'self') refuses a data: URL, so it is always emitted as a file, never inlined.
  build: { assetsInlineLimit: (file: string) => (file.endsWith('wav-worklet.js') ? false : undefined), rolldownOptions: { treeshake: { moduleSideEffects: [{ test: /[\\/]src[\\/]lib[\\/]core[\\/]/, sideEffects: false }] } } },
  define: { 'import.meta.env.VITE_FATHOM_TARGET': JSON.stringify(BUILD_TARGET), 'import.meta.env.VITE_FATHOM_TEST_SIGNER': JSON.stringify(TEST_SIGNER), 'import.meta.env.VITE_FATHOM_JOIN_TRACE': JSON.stringify(JOIN_TRACE), 'import.meta.env.FATHOM_SIGNER_RELAYS_PINNED': JSON.stringify(SIGNER_RELAYS), __APP_VERSION__: JSON.stringify(VERSION), __SYNC_BUILD__: JSON.stringify(SYNC_BUILD), __SOURCE_COMMIT__: JSON.stringify(IDENTITY.commit) },
  plugins: [
    // Kit preview serves its own output. The static adapter adds these two files later, beside the app shell.
    {
      name: 'fathom-preview-notices',
      configurePreviewServer(server) {
        const files = new Map([['/' + CLOSURE_FILE, CLOSURE_FILE], ['/' + NOTICES_FILE, NOTICES_FILE]]);
        const dir = join(server.config.root, resolveBuildDir());
        server.middlewares.use((req, res, next) => {
          const file = files.get(req.url?.split('?')[0] ?? '');
          if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
          void readFile(join(dir, file)).then(data => {
            res.setHeader('Content-Type', (file === CLOSURE_FILE ? 'application/json' : 'text/plain') + '; charset=utf-8');
            res.setHeader('Content-Length', data.length);
            res.setHeader('Cache-Control', 'no-cache');
            res.end(req.method === 'HEAD' ? undefined : data);
          }, (error: NodeJS.ErrnoException) => next(error.code === 'ENOENT' ? undefined : error));
        });
      },
    },
    // Kit preview names every file the page loads first in one `Link` header, which grows past the 16 KB that Node takes. Where the app is served from files nothing sends it, and the page names them itself.
    {
      name: 'fathom-preview-no-link-header',
      configurePreviewServer(server) {
        server.middlewares.use((_req, res, next) => {
          const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => typeof res;
          res.writeHead = ((...args: unknown[]) => { res.removeHeader('link'); return writeHead(...args); }) as typeof res.writeHead;
          next();
        });
      },
    },
    // Each module registers the messages it names, so a chunk carries only its own (scripts/message-registry.mjs).
    fathomMessageRegistry(),
    fathomClosure({ main: true }),
    paraglideVitePlugin({ project: './project.android.inlang', outdir: './src/lib/paraglide-android', emitTsDeclarations: true, strategy: ['baseLocale'] }),
    sveltekit(),
    // Spec 13 §5: the en-GB messages compile to typed functions in src/lib/paraglide (git-ignored output).
    paraglideVitePlugin({
      project: './project.inlang',
      outdir: './src/lib/paraglide',
      emitTsDeclarations: true,
      strategy: ['baseLocale'],
    }),
  ],
});
