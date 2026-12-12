import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { resolveBuildDir, resolveBuildTarget } from './scripts/build-target.mjs';
import { CSP_DIRECTIVES } from './scripts/csp.mjs';
import { writeJsNotices } from './scripts/notices-collect.mjs';
import { withIndexHtml } from './scripts/spa-adapter.mjs';
import { buildMarker } from './scripts/build-marker.mjs';
import { currentIdentity } from './scripts/build-identity.mjs';

// SPA mode (spec 14 §2, plan decision 13): every route is served through the 200.html fallback, and the build also emits the same page as
// index.html for hosts that answer `/` with the directory index (scripts/spa-adapter.mjs).
// The service worker is Kit's built-in one; version polling stays off so a redeploy never reloads mid-entry. The content security policy is a meta tag
// (scripts/csp.mjs holds it and checks the build for it).
// FATHOM_BUILD_DIR names another output directory (and Kit's working directory beside it), for the signer relay build test (test/signer-relays-build), which makes builds that must not touch `build/`.
// The adapter empties that directory, so only `build` or a `build-*` name is accepted (scripts/build-target.mjs).
const BUILD_DIR = resolveBuildDir();
const OUTPUT = { pages: BUILD_DIR, fallback: '200.html' };

/** @type {import('@sveltejs/kit').Config} */
export default {
  preprocess: vitePreprocess(),
  kit: {
    adapter: withIndexHtml(adapter(OUTPUT), OUTPUT, { notices: (dir) => writeJsNotices(dir) }),
    ...(BUILD_DIR === 'build' ? {} : { outDir: `.svelte-kit-${BUILD_DIR}` }),
    // The version name is the build id, not Kit's default (the build time), so two builds of one commit are the same bytes (scripts/build-identity.mjs).
    version: { name: currentIdentity(buildMarker()).id, pollInterval: 0 },
    // The apps bundle their assets and update by APK or installer (spec 14 §5, §7), so only the web build registers the service worker.
    serviceWorker: { register: resolveBuildTarget() === 'web' },
    // Absolute asset paths everywhere: the app lives at a domain root (spec 14 §2), and the service worker answers every route with the one shell it cached for `/`, which
    // must not work out its base from the address it is shown at (Kit's default for a page rendered at request time, as `vite preview` does).
    paths: { relative: false },
    csp: { mode: 'hash', directives: CSP_DIRECTIVES },
  },
};
