// Bundle check (M2 plan decision 14): the fake signer is swapped in by a build-time flag, and a normal build must not contain any of it.
//   node scripts/check-bundle.mjs            fails if the build output (build/) contains any fake-signer marker
//   node scripts/check-bundle.mjs --expect   the opposite, for a build made with VITE_FATHOM_TEST_SIGNER=1: fails if the markers are NOT found,
//                                            so the check cannot pass just because it looked in the wrong place or the markers were renamed
// The markers are strings that exist in the output only if test/fake-signer/browser.ts does (see FAKE_SIGNER_MARKER there; test/fake-signer/browser.test.ts
// keeps the two in step). Task 21's `npm run size` adds the size budget beside this and may call it.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { joinTraceOn } from './build-marker.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const BUILD_DIR = 'build';

/** Strings that appear in a build only if the fake signer is in it. */
export const MARKERS = ['fathom-test-signer-marker-7c1e5a90', '__fathomTestSigner', 'fathom test signer: the one person'];

/**
 * @param {string} dir the build output directory
 * @returns {{ file: string; marker: string }[]} every marker found, in which file
 */
export function findMarkers(dir) {
  /** @type {{ file: string; marker: string }[]} */
  const found = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else {
        const text = readFileSync(p, 'latin1');
        for (const marker of MARKERS) if (text.includes(marker)) found.push({ file: relative(dir, p), marker });
      }
    }
  };
  walk(dir);
  return found;
}

/**
 * @param {string} dir
 * @param {boolean} expect
 * @returns {{ ok: boolean; message: string }}
 */
export function checkBundle(dir, expect) {
  if (!existsSync(dir)) return { ok: false, message: `bundle check: ${dir} does not exist (run npm run build first)` };
  const found = findMarkers(dir);
  const files = [...new Set(found.map((f) => f.file))];
  if (expect) {
    const missing = MARKERS.filter((m) => !found.some((f) => f.marker === m));
    return missing.length === 0
      ? { ok: true, message: `bundle check: the test-signer build contains the fake signer (${files.join(', ')})` }
      : { ok: false, message: `bundle check: a test-signer build is missing ${missing.join(', ')}` };
  }
  return found.length === 0
    ? { ok: true, message: `bundle check: no fake-signer code in the build output` }
    : { ok: false, message: `bundle check: FAKE SIGNER FOUND in a normal build: ${found.map((f) => `${f.file} (${f.marker})`).join(', ')}` };
}

/**
 * The peer-connection API (WebRTC) opens STUN and ICE traffic to servers that the page's own policy does not govern, and the contact test (test/e2e/contacts.spec.ts) cannot show that a build never starts one. The build holds none:
 * no JavaScript file of it names the API, in its standard or prefixed spelling.
 * @param {string} dir the build output directory
 * @returns {{ ok: boolean; message: string }}
 */
export function checkNoPeerConnection(dir) {
  if (!existsSync(dir)) return { ok: false, message: `bundle check: ${dir} does not exist (run npm run build first)` };
  /** @type {string[]} */
  const found = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.m?js$/.test(name) && /RTCPeerConnection/.test(readFileSync(p, 'latin1'))) found.push(relative(dir, p));
    }
  };
  walk(dir);
  return found.length === 0
    ? { ok: true, message: 'bundle check: no peer connection (WebRTC) in the build output' }
    : { ok: false, message: `bundle check: the build names RTCPeerConnection, which would open STUN or ICE traffic outside the page's policy: ${found.join(', ')}` };
}

// Ordinary save, export, restore, re-key, recovery, relay/upload/receive transport and record/epoch fanout and device setup load on demand.
// Markers inside their implementation bodies must exist in lazy chunks and stay out of the first page.
export const LAZY_MARKERS = ['Outbox receipt could not be stored', 'Device setup key scope retired', 'keystore-kit-encryption-key', 'IndexedDB key read failed', 'IndexedDB exchange read failed', 'IndexedDB profile transaction aborted', 'Device setup must finish before ordinary opening', 'fathom-device-setup-delivery-basis-v1', 'fathom:device-check:v1:', 'source leases are retiring', 'device setup QR: ', 'device setup metadata: ', 'save: sealed event has unreadable tags', 'restore: this session is read-only', 'contentsFromStore: the database holds no family', 'restore: the saved progress changed under this step', 're-key: a new profile', 'locks-stuck', 'Sync worker deployment headers are invalid', 'Worker stopped before ready', 'A bounded device principal and unique pool nonce are required', 'device-local-intent-and-proof-names', 'invalid record envelope ephemeral key', 'Upload refused (HTTP', 'upload-settled', 'Network worker retirement could not be established', 'nothing-to-query', 'query-settled', 'neg-settled', 'revision-exhausted', 'not-addressed-to-device', 'conflicting-history', 'delivered epoch index is malformed', 'accepted epoch set is', 'device epoch envelope: ', 'unconfigured-relay', 'Keep what your old device saved', 'createVault: give both vaultId and tierIds', 'ensureRoot: vault id must be 32 lowercase hex', 'invalid epoch fanout evidence'];
// This closed selector list belongs to the actual media-repair parser body.
LAZY_MARKERS.push('`expectedRecord`,`configurationRevision`,`endpoint`,`sha256`,`signal`');
// Actual Runtime preparation/publication owners must remain behind their owned command imports.
LAZY_MARKERS.push('runtime media repair: invalid prepared ciphertext', 'fact-repair comparison transport unavailable');

/** The JavaScript files the first page loads: its modulepreload links and the entry modules it imports (build/index.html). */
export function initialChunks(dir) {
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  const hrefs = [...html.matchAll(/(?:href|import\()\s*=?\s*"(\/[^"]+\.js)"/g)].map((m) => m[1].replace(/^\//, ''));
  return [...new Set(hrefs)];
}

/**
 * @param {string} dir the build output directory
 * @returns {{ ok: boolean; message: string }}
 */
export function checkInitialChunks(dir) {
  if (!existsSync(join(dir, 'index.html'))) return { ok: false, message: `bundle check: ${dir}/index.html does not exist (run npm run build first)` };
  const initial = initialChunks(dir);
  if (initial.length === 0) return { ok: false, message: 'bundle check: found no first-page chunks in index.html (has its layout changed?)' };
  /** @type {string[]} */
  const inInitial = [];
  const seen = new Set();
  for (const file of initial) {
    const text = readFileSync(join(dir, file), 'latin1');
    for (const marker of LAZY_MARKERS) {
      if (text.includes(marker)) inInitial.push(`${file} (${marker})`);
    }
  }
  // The markers must exist somewhere in the build, or this check would pass by looking for strings that were renamed.
  const all = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js')) all.push(p);
    }
  };
  walk(dir);
  for (const p of all) {
    const text = readFileSync(p, 'latin1');
    for (const marker of LAZY_MARKERS) if (text.includes(marker)) seen.add(marker);
  }
  const missing = LAZY_MARKERS.filter((m) => !seen.has(m));
  if (inInitial.length > 0) return { ok: false, message: `bundle check: LAZY FEATURE CODE IN THE FIRST PAGE: ${inInitial.join(', ')}` };
  if (missing.length > 0) return { ok: false, message: `bundle check: the lazy-code markers are not in the build at all (renamed?): ${missing.join(', ')}` };
  return { ok: true, message: `bundle check: export, restore, re-key, relay/upload/receive transport, record/epoch reception, device AUTH and key initialization code is not in the ${initial.length} first-page chunks` };
}

// The desktop shell's vault bridge and KeyStore (plan M5 task 3) are loaded only by the desktop build (root.ts compares the build target inline), and so are the
// desktop app's own sentences (ui/desktop/DesktopNote.svelte, imported inside branches that compare the build target alone): no other target's output may
// contain them, and the desktop build must (so the check cannot pass by looking in the wrong place). Six of them are fragments of those messages: the automatic backup retention note, the keychain ones, "not available in the desktop app"
// (what a child's device set-up says there: it is still refused, adult set-up is open) and "on Windows or macOS yet" (the new-device note where the shell has no camera to give).
// The last two are the desktop WAV voice recorder (platform/browser/wav-recorder.ts, loaded only by the desktop build): its worklet's processor name and one of its errors.
export const DESKTOP_MARKERS = ['vault_commit', '__TAURI_INTERNALS__', 'fathom-desktop-handle-v1', 'files_begin_save', 'backup_commit', 'keeps the seven newest files',
  "keychain, which did not answer", "found both in this computer's keychain", 'No keychain was available on this computer', 'not available in the desktop app', 'on Windows or macOS yet',
  'fathom-wav-tap', 'wav: already started'];

/**
 * @param {string} dir
 * @param {string} target the build's target, from the build marker
 * @returns {{ ok: boolean; message: string }}
 */
export function checkTargetCode(dir, target) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js') || name.endsWith('.html')) { const text = readFileSync(p, 'latin1'); for (const m of DESKTOP_MARKERS) if (text.includes(m)) seen.add(m); }
    }
  };
  walk(dir);
  if (target === 'desktop') {
    const missing = DESKTOP_MARKERS.filter((m) => !seen.has(m));
    return missing.length === 0 ? { ok: true, message: 'bundle check: the desktop build contains the desktop vault code' } : { ok: false, message: `bundle check: the desktop build is missing the desktop vault markers (renamed?): ${missing.join(', ')}` };
  }
  return seen.size === 0 ? { ok: true, message: `bundle check: no desktop vault code in the ${target} build` } : { ok: false, message: `bundle check: DESKTOP VAULT CODE IN THE ${target.toUpperCase()} BUILD: ${[...seen].join(', ')}` };
}

// The Android screen, Back and camera plugins' names (platform/android/screen.ts, back.ts and camera.ts, loaded only by the Android build: ui/setup/secure-screen.ts, for one, compares the build target inline): neither the web nor the desktop
// build may contain it, and the Android build must (so the check cannot pass by looking in the wrong place or after a rename).
export const ANDROID_MARKERS = ['FathomScreen', 'FathomBack', 'FathomCamera'];

/**
 * @param {string} dir
 * @param {string} target the build's target, from the build marker
 * @returns {{ ok: boolean; message: string }}
 */
export function checkAndroidCode(dir, target) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.js') || name.endsWith('.html')) { const text = readFileSync(p, 'latin1'); for (const m of ANDROID_MARKERS) if (text.includes(m)) seen.add(m); }
    }
  };
  walk(dir);
  if (target === 'android') {
    const missing = ANDROID_MARKERS.filter((m) => !seen.has(m));
    return missing.length === 0 ? { ok: true, message: 'bundle check: the Android build contains the Android screen plugin' } : { ok: false, message: `bundle check: the Android build is missing the Android screen markers (renamed?): ${missing.join(', ')}` };
  }
  return seen.size === 0 ? { ok: true, message: `bundle check: no Android screen code in the ${target} build` } : { ok: false, message: `bundle check: ANDROID SCREEN CODE IN THE ${target.toUpperCase()} BUILD: ${[...seen].join(', ')}` };
}

/**
 * The Join diagnostics (docs/join-diagnostics.md) are for a test build only: a build whose marker says they are on fails unless FATHOM_TEST_BUILD=1 says it is never released (review R10-05).
 * @param {{ joinTrace?: unknown } | null} marker the build's marker
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ ok: boolean; message: string }}
 */
export function checkJoinTrace(marker, env = process.env) {
  if (marker?.joinTrace !== true) return { ok: true, message: 'bundle check: the Join diagnostics are off' };
  return env['FATHOM_TEST_BUILD'] === '1'
    ? { ok: true, message: 'bundle check: the Join diagnostics are on, in a test build (FATHOM_TEST_BUILD=1)' }
    : { ok: false, message: 'bundle check: the build has the Join diagnostics on (VITE_FATHOM_JOIN_TRACE=1); no release may. Rebuild without it, or set FATHOM_TEST_BUILD=1 for a test build that is never released' };
}

/** @param {string} dir */
function buildMarkerOf(dir) {
  try { return JSON.parse(readFileSync(join(dir, '.fathom-build.json'), 'utf8')); } catch { return null; }
}

/** @param {string} dir */
function buildTarget(dir) {
  try { return JSON.parse(readFileSync(join(dir, '.fathom-build.json'), 'utf8')).target ?? 'web'; } catch { return process.env.VITE_FATHOM_TARGET ?? 'web'; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = join(REPO_ROOT, BUILD_DIR);
  for (const r of [checkBundle(dir, process.argv.includes('--expect')), checkInitialChunks(dir), checkTargetCode(dir, buildTarget(dir)), checkAndroidCode(dir, buildTarget(dir)), checkNoPeerConnection(dir), checkJoinTrace(buildMarkerOf(dir))]) {
    console.log(r.message);
    if (!r.ok) process.exitCode = 1;
  }
}
