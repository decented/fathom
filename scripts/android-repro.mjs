// Builds the unsigned Android release APK twice from a clean state and compares the two, byte for byte. The reproducibility check an F-Droid build depends on
// (docs/m5-release.md "F-Droid: reproducible-build note").
//
//   npm run check:apk-repro                              two builds in this checkout, one after the other
//   npm run check:apk-repro -- --second-tree <path>      the second build in another checkout of the same commit, at another path (a build that is
//                                                        the same only in one directory is not reproducible: F-Droid builds somewhere else)
//   options: --version-code <n> (default 1; both builds use it), --out <dir> (where the two APKs and the extracted entries are kept; default a new
//            folder under the system temporary directory), --online (let Gradle fetch; the default is Gradle --offline), --allow-dirty (see below)
//
// "Clean state" means: build output, Kit's working directory, generated message modules, the Gradle project cache, the generated Capacitor files, the
// copied web assets and the library build folder Gradle writes under node_modules/@capacitor/android are all deleted before each build. node_modules
// itself is not touched (npm ci is the caller's step), nor is the Gradle dependency cache in the user's Gradle home.
//
// The build is of the checkout as it is. A checkout with uncommitted work is refused unless --allow-dirty: its build id is the clock, so two
// builds cannot match, and the commit it names ends in -dirty (scripts/build-identity.mjs). The APK is not signed (no signing file is passed, and
// FATHOM_SIGNING_PROPERTIES is removed from the environment): signing happens afterwards and is not reproducible by design.
//
// Needs ANDROID_HOME (or ANDROID_SDK_ROOT) and JAVA_HOME (JDK 21), and `unzip` and `zipinfo`. It takes no resource lock and does not run under one: the caller wraps it
// (scripts/resource-run.py), and to prove nothing is fetched, in a network namespace (`unshare -rn`).
// It prints the whole-APK SHA-256 of each build and, when they differ, every entry that differs, is missing from one, or is stored differently; exit 0 only for identical APKs.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkoutRoot = fileURLToPath(new URL('..', import.meta.url));

/** Paths, relative to a checkout, deleted before a build so none of an earlier build is left to be packaged. */
export const CLEAN_PATHS = [
  'build',
  '.svelte-kit',
  'src/lib/paraglide',
  'src/lib/paraglide-android',
  'android/.gradle',
  'android/build',
  'android/app/build',
  'android/app/src/main/assets',
  'android/capacitor-cordova-android-plugins',
  'node_modules/@capacitor/android/capacitor/build',
];

/** Variables that must not reach a release build: a test signer, the Join diagnostics, a signing file. */
export const REMOVED_ENV = ['FATHOM_SIGNING_PROPERTIES', 'VITE_FATHOM_TEST_SIGNER', 'VITE_FATHOM_JOIN_TRACE', 'FATHOM_TEST_BUILD', 'VITE_FATHOM_TARGET'];

export const UNSIGNED_APK = 'android/app/build/outputs/apk/release/app-release-unsigned.apk';

/**
 * The SHA-256 of every file under a directory, by path relative to it (forward slashes), sorted.
 * @param {string} dir
 * @returns {Map<string, string>}
 */
export function digestTree(dir) {
  const out = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.set(relative(dir, path).split('\\').join('/'), createHash('sha256').update(readFileSync(path)).digest('hex'));
    }
  };
  walk(dir);
  return out;
}

/**
 * What differs between two digest maps.
 * @param {Map<string, string>} a
 * @param {Map<string, string>} b
 * @returns {{ onlyA: string[]; onlyB: string[]; changed: string[] }}
 */
export function diffDigests(a, b) {
  const onlyA = [...a.keys()].filter((name) => !b.has(name));
  const onlyB = [...b.keys()].filter((name) => !a.has(name));
  const changed = [...a.keys()].filter((name) => b.has(name) && a.get(name) !== b.get(name));
  return { onlyA, onlyB, changed };
}

/**
 * The lines of a `zipinfo -l` listing that differ, as pairs by position: the entry order, sizes, methods and stored dates are in the listing, which a content hash of each entry does not cover.
 * @param {string} a
 * @param {string} b
 * @returns {string[]}
 */
export function diffListings(a, b) {
  const x = a.split('\n'), y = b.split('\n');
  const out = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) out.push(`- ${x[i] ?? '(none)'}\n+ ${y[i] ?? '(none)'}`);
  return out;
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = { secondTree: null, versionCode: 1, out: null, online: false, allowDirty: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => { const next = argv[++i]; if (next === undefined) throw new Error(`${flag} needs a value`); return next; };
    if (flag === '--second-tree') options.secondTree = resolve(value());
    else if (flag === '--version-code') {
      options.versionCode = Number(value());
      if (!Number.isInteger(options.versionCode) || options.versionCode < 1 || options.versionCode > 2100000000) throw new Error('--version-code must be an integer from 1 to 2100000000');
    } else if (flag === '--out') options.out = resolve(value());
    else if (flag === '--online') options.online = true;
    else if (flag === '--allow-dirty') options.allowDirty = true;
    else throw new Error(`unknown option ${flag}`);
  }
  return options;
}

function run(root, command, args, env) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${root} (exit ${result.status})`);
}

/**
 * @param {string} root a checkout
 * @param {Record<string, string | undefined>} env
 * @param {{ versionCode: number; online: boolean }} options
 * @returns {string} the path of the unsigned APK
 */
export function buildOnce(root, env, options) {
  const buildEnv = { ...env };
  for (const name of REMOVED_ENV) delete buildEnv[name];
  for (const path of CLEAN_PATHS) rmSync(join(root, path), { recursive: true, force: true });
  run(root, 'npm', ['run', 'sync'], buildEnv);
  run(root, 'npm', ['run', 'build:android'], buildEnv);
  const gradle = join(root, 'android', 'gradlew');
  run(root, gradle, ['-p', 'android', '--no-daemon', '--max-workers=2', ...(options.online ? [] : ['--offline']), `-PfathomVersionCode=${options.versionCode}`, '-PfathomSigningProperties=', ':app:assembleRelease'], buildEnv);
  const apk = join(root, UNSIGNED_APK);
  if (!existsSync(apk)) throw new Error(`Gradle made no unsigned release APK at ${apk}`);
  return apk;
}

function extract(apk, dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('unzip', ['-qq', '-o', apk, '-d', dir]);
}

const listing = (apk) => execFileSync('zipinfo', ['-l', apk], { encoding: 'utf8' }).split('\n').filter((line) => !line.startsWith('Archive:')).join('\n');
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (!(env['ANDROID_HOME'] ?? env['ANDROID_SDK_ROOT'])) throw new Error('Set ANDROID_HOME to the installed Android SDK');
  if (!env['JAVA_HOME']) throw new Error('Set JAVA_HOME to a JDK 21');
  const first = realpathSync(checkoutRoot);
  const head = (root) => execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const dirty = (root) => execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim() !== '';
  const second = options.secondTree ? realpathSync(options.secondTree) : first;
  if (second !== first && head(second) !== head(first)) throw new Error(`the second tree is at ${head(second)}, not ${head(first)}`);
  for (const root of new Set([first, second])) if (dirty(root) && !options.allowDirty) throw new Error(`${root} has uncommitted changes: a build of it cannot be reproduced (its build id is the clock). Commit them, or pass --allow-dirty to see the difference that makes`);
  const out = options.out ?? mkdtempSync(join(tmpdir(), 'fathom-apk-repro-'));
  mkdirSync(out, { recursive: true });
  const apks = [];
  [first, second].forEach((root, index) => {
    console.log(`\n=== build ${index + 1} of 2, in ${root} ===`);
    const apk = join(out, `build${index + 1}.apk`);
    copyFileSync(buildOnce(root, env, options), apk);
    apks.push(apk);
  });
  const [one, two] = apks;
  const digests = [sha(one), sha(two)];
  console.log(`\nbuild 1: ${digests[0]}  ${statSync(one).size} bytes  ${one}\nbuild 2: ${digests[1]}  ${statSync(two).size} bytes  ${two}`);
  if (digests[0] === digests[1]) {
    console.log('IDENTICAL: the two unsigned APKs are byte for byte the same.');
    return 0;
  }
  console.log('DIFFERENT: the two unsigned APKs are not the same.');
  extract(one, join(out, 'build1'));
  extract(two, join(out, 'build2'));
  const diff = diffDigests(digestTree(join(out, 'build1')), digestTree(join(out, 'build2')));
  console.log(`entries only in build 1: ${diff.onlyA.length}${diff.onlyA.map((name) => `\n  ${name}`).join('')}`);
  console.log(`entries only in build 2: ${diff.onlyB.length}${diff.onlyB.map((name) => `\n  ${name}`).join('')}`);
  console.log(`entries with different content: ${diff.changed.length}${diff.changed.map((name) => `\n  ${name}`).join('')}`);
  const lines = diffListings(listing(one), listing(two));
  console.log(`zip listing lines that differ (order, sizes, methods, dates): ${lines.length}${lines.slice(0, 40).map((line) => `\n${line}`).join('')}`);
  console.log(`\nEntries are kept in ${out}; diffoscope ${one} ${two} says more where it is installed.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`check:apk-repro: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
