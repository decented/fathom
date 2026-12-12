// What the desktop package carries that is not the web build (spec 14 §5, §10): its copyright file, its version, its identity strings (description, category) and that Linux ships the .deb only.
// The Linux `.deb` holds `/usr/share/doc/fathom/copyright`: the MIT licence and the third-party notices of the web build that the shell embeds, the same text the app carries as `/third-party-notices.txt`. It is generated here
// from that file when `npm run notices:desktop` runs (so `desktop:web`, the Tauri build's first step, and `check:build:desktop` both make it) and is named by `bundle.linux.deb.files` in src-tauri/tauri.linux.conf.json.
// `npm run check:desktop-package` fails if the file has drifted from the notices, if the configuration does not install it, if the desktop version is not the app's version (package.json, the one About shows), if a description or the
// category reads as a spike or is missing, if the Linux bundle targets are not exactly the .deb, if the bundle identifier changed without the old one in the shell's migration list (src-tauri/src/migrate.rs), or if it changed while the macOS web view store is not migrated.
//   node scripts/desktop-package.mjs [dir]    checks the desktop build in dir (default build/); the copyright file is checked when the build's marker says desktop
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MARKER_FILE } from './build-marker.mjs';
import { NOTICES_FILE, REPO_ROOT } from './notices.mjs';

/** Where the generated file is written, relative to the repository (src-tauri/gen/ is git-ignored), and as the bundle configuration names it (relative to src-tauri/). */
export const COPYRIGHT_SOURCE = 'src-tauri/gen/copyright';
export const COPYRIGHT_CONFIG_SOURCE = 'gen/copyright';
/** What the Linux package says about itself (the .deb `Description:` and the desktop entry's category). */
export const PACKAGE_CATEGORY = 'Education';
/** The identifier of the first builds. A later identifier must keep it in the shell's migration list (src-tauri/src/migrate.rs, LEGACY_IDENTIFIERS). */
export const FIRST_IDENTIFIER = 'org.fathom.desktopspike';
/** The macOS web view's own store (WKWebView keeps it under the bundle identifier, outside Application Support) is not carried across an identifier change, and nothing here proves otherwise on a Mac. */
const MACOS_STORE_FLAG = /MACOS_WEBVIEW_STORE_MIGRATED:\s*bool\s*=\s*(true|false)/;
/** Words that make a description read as unfinished. */
const SPIKE_WORDS = /\b(spike|prototype|todo|placeholder)\b|\(none\)/i;
/** The Debian package is named from the product name, lower case (`Package: fathom`). */
export const COPYRIGHT_INSTALLED = '/usr/share/doc/fathom/copyright';

const HEADER = `Upstream-Name: Fathom
Copyright: 2026 The Fathom contributors
License: MIT

This file is made at build time from the third-party notices of the desktop build (the same text the app carries as /third-party-notices.txt): the MIT licence of
Fathom itself, then the licence text of each component in this package.

`;

/**
 * The Debian copyright file for a desktop package, from the notices text the build carries.
 * @param {string} noticesText the build's third-party-notices.txt
 * @returns {string}
 */
export function copyrightText(noticesText) {
  return HEADER + noticesText;
}

/**
 * Writes the copyright file from the notices in a finished desktop build.
 * @param {string} dir the build directory
 * @param {string} [root]
 * @returns {string} the path written
 */
export function writeCopyright(dir, root = REPO_ROOT) {
  const out = join(root, COPYRIGHT_SOURCE);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, copyrightText(readFileSync(join(dir, NOTICES_FILE), 'utf8')));
  return out;
}

/** @param {string} file @returns {any} */
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/**
 * The version a Tauri configuration names: a literal, or a path to a package.json (relative to the configuration's folder), whose version is used.
 * @param {string} configured
 * @param {string} configDir
 * @returns {string}
 */
export function configuredVersion(configured, configDir) {
  return configured.endsWith('.json') ? readJson(join(configDir, configured)).version : configured;
}

/**
 * The identifiers in the shell's migration list (`LEGACY_IDENTIFIERS` in src-tauri/src/migrate.rs).
 * @param {string} tauriDir
 * @returns {string[]}
 */
export function legacyIdentifiers(tauriDir) {
  const file = join(tauriDir, 'src/migrate.rs');
  if (!existsSync(file)) return [];
  const list = /LEGACY_IDENTIFIERS:[^=]*=\s*&\[([^\]]*)\]/.exec(readFileSync(file, 'utf8'))?.[1] ?? '';
  return [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/**
 * Whether the shell says the macOS web view store is migrated across an identifier change (`MACOS_WEBVIEW_STORE_MIGRATED` in src-tauri/src/migrate.rs). False when the flag or the file is missing.
 * @param {string} tauriDir
 * @returns {boolean}
 */
export function macosStoreMigrated(tauriDir) {
  const file = join(tauriDir, 'src/migrate.rs');
  return existsSync(file) && MACOS_STORE_FLAG.exec(readFileSync(file, 'utf8'))?.[1] === 'true';
}

/**
 * Why the desktop package would not carry what it should (an empty list when it does).
 * @param {string} dir the build directory
 * @param {string} [root]
 * @returns {string[]}
 */
export function desktopPackageProblems(dir, root = REPO_ROOT) {
  /** @type {string[]} */
  const problems = [];
  const app = readJson(join(root, 'package.json')).version;
  const tauriDir = join(root, 'src-tauri');
  const base = readJson(join(tauriDir, 'tauri.conf.json'));
  const linux = readJson(join(tauriDir, 'tauri.linux.conf.json'));
  const bundled = configuredVersion(String(base.version ?? ''), tauriDir);
  if (bundled !== app) problems.push(`the desktop package version is ${bundled || 'not set'} but the app's (package.json, shown by About) is ${app}: set "version" in src-tauri/tauri.conf.json to "../package.json"`);
  const cargo = /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(join(tauriDir, 'Cargo.toml'), 'utf8'))?.[1];
  if (cargo !== app) problems.push(`src-tauri/Cargo.toml has version ${cargo ?? 'none'}, not the app's ${app}`);
  const lock = /name = "fathom-desktop"\nversion = "([^"]+)"/.exec(readFileSync(join(tauriDir, 'Cargo.lock'), 'utf8'))?.[1];
  if (lock !== app) problems.push(`src-tauri/Cargo.lock has fathom-desktop ${lock ?? 'none'}, not the app's ${app}`);
  if (String(base.productName).toLowerCase() !== 'fathom') problems.push(`the product name is ${base.productName}: the .deb would not be named fathom, so ${COPYRIGHT_INSTALLED} is the wrong path`);
  const files = linux.bundle?.linux?.deb?.files ?? {};
  if (files[COPYRIGHT_INSTALLED] !== COPYRIGHT_CONFIG_SOURCE) problems.push(`src-tauri/tauri.linux.conf.json does not install ${COPYRIGHT_CONFIG_SOURCE} as ${COPYRIGHT_INSTALLED} (bundle.linux.deb.files)`);
  const targets = linux.bundle?.targets;
  if (JSON.stringify(targets) !== '["deb"]') problems.push(`src-tauri/tauri.linux.conf.json bundle.targets is ${JSON.stringify(targets)}: Linux ships the .deb only (the AppImage bundles system libraries outside the notices)`);
  if (JSON.stringify(linux).toLowerCase().includes('appimage')) problems.push('src-tauri/tauri.linux.conf.json still names the AppImage');
  for (const key of ['shortDescription', 'longDescription']) {
    const text = String(base.bundle?.[key] ?? '').trim();
    if (!text) problems.push(`src-tauri/tauri.conf.json bundle.${key} is empty: the .deb would say "(none)"`);
    else if (SPIKE_WORDS.test(text)) problems.push(`src-tauri/tauri.conf.json bundle.${key} reads as unfinished: ${text}`);
  }
  if (base.bundle?.category !== PACKAGE_CATEGORY) problems.push(`src-tauri/tauri.conf.json bundle.category is ${base.bundle?.category}, not ${PACKAGE_CATEGORY}`);
  const description = /^description\s*=\s*"([^"]*)"/m.exec(readFileSync(join(tauriDir, 'Cargo.toml'), 'utf8'))?.[1] ?? '';
  if (!description.trim() || SPIKE_WORDS.test(description)) problems.push(`src-tauri/Cargo.toml description is "${description}": it must be a real one-line description`);
  if (base.identifier !== FIRST_IDENTIFIER && !legacyIdentifiers(tauriDir).includes(FIRST_IDENTIFIER)) problems.push(`the bundle identifier is ${base.identifier}, so ${FIRST_IDENTIFIER} must be in LEGACY_IDENTIFIERS (src-tauri/src/migrate.rs) or the data of earlier installs is left behind`);
  if (base.identifier !== FIRST_IDENTIFIER && !macosStoreMigrated(tauriDir)) problems.push(`the bundle identifier is ${base.identifier}, not ${FIRST_IDENTIFIER}, and the macOS web view store is not migrated: WKWebView keeps its storage (the page's IndexedDB, the only local copy in mode 1) under the bundle identifier outside Application Support, so a macOS build with a new identifier would open on an empty app while the family's data stays under the old identifier. Move or pin that store, test it on a Mac, then set MACOS_WEBVIEW_STORE_MIGRATED to true (src-tauri/src/migrate.rs)`);
  const marker = join(dir, MARKER_FILE);
  if (existsSync(marker) && readJson(marker).target === 'desktop') {
    const made = join(root, COPYRIGHT_SOURCE);
    if (!existsSync(made)) problems.push(`${COPYRIGHT_SOURCE} does not exist: run npm run notices:desktop`);
    else if (readFileSync(made, 'utf8') !== copyrightText(readFileSync(join(dir, NOTICES_FILE), 'utf8'))) problems.push(`${COPYRIGHT_SOURCE} differs from the notices in ${dir}: run npm run notices:desktop`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? join(REPO_ROOT, 'build');
  const problems = desktopPackageProblems(dir);
  if (problems.length > 0) {
    console.log(`desktop package check failed:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log(`desktop package check: .deb only, real description and category ${PACKAGE_CATEGORY}; version ${readJson(join(REPO_ROOT, 'package.json')).version} agrees with the app; ${COPYRIGHT_INSTALLED} is installed from ${COPYRIGHT_SOURCE}`);
}
