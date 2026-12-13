// Build an unsigned native release, then sign it outside Gradle. Signing secrets
// stay in the caller's durable private directory, never in build intermediates.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const checkoutRoot = fileURLToPath(new URL('..', import.meta.url));
function runTool(root, command, args, env) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Android build command failed: ${command}`);
}
// Resolve symlinks in the existing part of an as-yet uncreated directory. A dangling
// symlink is not a directory we can safely create or re-point.
function canonicalPath(input) {
  const tail = [];
  let existing = resolve(input);
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    tail.unshift(basename(existing));
    existing = dirname(existing);
  }
  return resolve(realpathSync(existing), ...tail);
}

function signingDirectory(path, root) {
  const signing = canonicalPath(path);
  const protectedPaths = [root];
  if (lstatSync(join(root, '.git'), { throwIfNoEntry: false })) {
    const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    protectedPaths.push(git(['rev-parse', '--path-format=absolute', '--git-common-dir']).replace(/\r?\n$/, ''));
    for (const field of git(['worktree', 'list', '--porcelain', '-z']).split('\0')) {
      if (field.startsWith('worktree ')) protectedPaths.push(field.slice('worktree '.length));
    }
  }
  for (const path of protectedPaths) {
    const from = relative(canonicalPath(path), signing);
    if (!from || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from))) {
      throw new Error('FATHOM_TRIAL_SIGNING_DIR must be outside the repository and all of its worktrees');
    }
  }
  return signing;
}

function regularFileExists(path) {
  const status = lstatSync(path, { throwIfNoEntry: false });
  if (status && (!status.isFile() || status.nlink !== 1)) throw new Error(`Expected a regular, unlinked trial signing file: ${path}`);
  return status !== undefined;
}

function withLock(path, description, work) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Android trial ${description} is locked: ${path}. If a build was interrupted, check that no trial tools are still running before removing the empty lock directory.`);
    throw error;
  }
  try {
    work();
  } finally {
    rmdirSync(path);
  }
}

function reserveVersion(counter, version) {
  const staging = mkdtempSync(join(dirname(counter), '.version-code-'));
  try {
    const next = join(staging, 'next');
    writeFileSync(next, String(version) + '\n', { mode: 0o600 });
    renameSync(next, counter);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function buildTrial(env = process.env, rootPath = checkoutRoot, toolRunner = runTool) {
  const root = realpathSync(rootPath);
  const run = (command, args, options = {}) => toolRunner(root, command, args, options.env ?? env);
  if (env.VITE_FATHOM_TEST_SIGNER === '1') throw new Error('A trial APK must not contain the test signer');
  const signingPath = env.FATHOM_TRIAL_SIGNING_DIR;
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT;
  if (!signingPath || !sdk) throw new Error('Set FATHOM_TRIAL_SIGNING_DIR to a durable private folder and ANDROID_HOME to the installed SDK');
  const signing = signingDirectory(signingPath, root);
  withLock(join(root, '.fathom-trial-build.lock'), 'checkout', () => {
    mkdirSync(signing, { recursive: true, mode: 0o700 });
    chmodSync(signing, 0o700);
    withLock(join(signing, '.fathom-trial-signing.lock'), 'signing directory', () => {
      const key = join(signing, 'fathom-trial.p12'), password = join(signing, 'password');
      const hasKey = regularFileExists(key), hasPassword = regularFileExists(password);
      if (hasKey !== hasPassword) throw new Error('Incomplete signing identity; preserve and repair it before continuing');
      if (!hasKey) {
        writeFileSync(password, randomBytes(48).toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
        const keytool = env.JAVA_HOME ? join(env.JAVA_HOME, 'bin/keytool') : 'keytool';
        run(keytool, ['-genkeypair', '-keystore', key, '-storetype', 'PKCS12', '-storepass:file', password, '-keypass:file', password, '-alias', 'fathom-trial', '-keyalg', 'RSA', '-keysize', '3072', '-validity', '3650', '-dname', 'CN=Fathom Android Trial']);
        chmodSync(key, 0o600);
      }
      const counter = join(signing, 'version-code');
      const old = regularFileExists(counter) ? Number(readFileSync(counter, 'utf8').trim()) : 0;
      if (!Number.isSafeInteger(old) || old < 0 || old >= 2100000000) throw new Error('Invalid signing version counter');
      const version = old + 1;
      const output = resolve(root, `android/app/build/outputs/apk/release/fathom-android-trial-${version}.apk`);
      if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(`Android trial output already exists: ${output}`);
      const config = JSON.parse(readFileSync(join(root, 'capacitor.config.json'), 'utf8'));
      if (config.appId !== 'org.decented.fathom' || config.webDir !== 'build' || config.loggingBehavior !== 'none' || config.android?.loggingBehavior !== 'none' || config.android?.webContentsDebuggingEnabled !== false || config.android?.allowMixedContent !== false || config.server?.androidScheme !== 'https' || config.server?.cleartext !== false || config.server?.url !== undefined || config.server?.allowNavigation?.length !== 0 || config.plugins?.CapacitorHttp?.enabled !== false) throw new Error('Unexpected native trial host policy');
      run('npm', ['run', 'build:android']);
      run('node', ['scripts/check-bundle.mjs']);
      run('npm', ['run', 'size']);
      run('npm', ['run', 'check:csp']);
      run('node', ['scripts/signer-relays-check.mjs']);
      const gradle = env.FATHOM_GRADLE_COMMAND ?? join(root, 'android', 'gradlew');
      const input = join(root, 'android/app/build/outputs/apk/release/app-release-unsigned.apk');
      // A trial is signed here, with the trial identity, and never by Gradle with a release signing file (docs/m5-release.md): the file is switched off for this run, in the environment and on the
      // command line (a gradle.properties could name one). The unsigned APK of an earlier build is removed first, so only the one this run makes can be signed.
      rmSync(input, { force: true });
      const gradleEnv = { ...env };
      delete gradleEnv.FATHOM_SIGNING_PROPERTIES;
      run(gradle, ['-p', 'android', '--no-daemon', '--max-workers=2', ...(env.FATHOM_GRADLE_OFFLINE === '1' ? ['--offline'] : []), `-PfathomVersionCode=${version}`, '-PfathomSigningProperties=', ':app:assembleRelease'], { env: gradleEnv });
      if (!existsSync(input)) throw new Error('Gradle made no unsigned release APK');
      const signer = join(sdk, 'build-tools/36.0.0/apksigner');
      const staging = mkdtempSync(join(dirname(output), '.fathom-trial-'));
      try {
        const staged = join(staging, basename(output));
        // Once signing can emit bytes, this version may never be used again, even after interruption.
        reserveVersion(counter, version);
        run(signer, ['sign', '--ks', key, '--ks-key-alias', 'fathom-trial', '--ks-pass', `file:${password}`, '--out', staged, input]);
        run(signer, ['verify', '--verbose', staged]);
        if (existsSync(`${staged}.idsig`)) renameSync(`${staged}.idsig`, `${output}.idsig`);
        renameSync(staged, output);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
      console.log(`Signed Android trial ${version}: ${output}`);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) buildTrial();
