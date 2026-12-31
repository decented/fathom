// The desktop release build: `tauri build --no-bundle` with the build machine's paths remapped, so the binary names no home directory, checkout or cargo registry path (panic messages and
// symbols carry source paths). `trim-paths` is not stable in this toolchain, and a committed `.cargo/config.toml` cannot name a machine's paths, so the flags are made here.
//   node scripts/desktop-build.mjs [tauri build arguments]             the executable only (--no-bundle)
//   node scripts/desktop-build.mjs --bundles deb              the Linux installers (npm run desktop:bundle:linux); the targets of each platform are in src-tauri/tauri.<platform>.conf.json
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * `--remap-path-prefix` flags, most general first (rustc uses the last one that matches).
 * @param {{ home: string; cargoHome: string; rustupHome: string; root: string }} paths
 * @returns {string[]}
 */
export function remapFlags(paths) {
  const pairs = [[paths.home, '/home'], [paths.rustupHome, '/rustup'], [paths.cargoHome, '/cargo'], [paths.root, '/fathom']];
  return pairs.filter(([from]) => from).map(([from, to]) => {
    if (from.includes('=')) throw new Error(`desktop build: cannot remap a path containing "=": ${from}`);
    return `--remap-path-prefix=${from}=${to}`;
  });
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} root the repository root
 * @returns {string} the value for RUSTFLAGS, keeping any the caller already set
 */
export function rustFlags(env, root) {
  const home = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  const flags = remapFlags({ home, cargoHome: env['CARGO_HOME'] || join(home, '.cargo'), rustupHome: env['RUSTUP_HOME'] || join(home, '.rustup'), root });
  return [env['RUSTFLAGS'], ...flags].filter(Boolean).join(' ');
}

/**
 * The arguments for `tauri build`: the executable only unless installers are named. A release takes no debug profile, no extra cargo feature (the shell refuses `probe`
 * in a release anyway) and no configuration override, which could switch on what tauri.conf.json leaves off (an updater, another identifier).
 * @param {string[]} args what the caller passed
 * @returns {string[]}
 */
export function tauriBuildArgs(args) {
  let names = false;
  const refuse = (arg) => { throw new Error(`desktop build: ${arg} is not allowed in a release build`); };
  for (const arg of args) {
    // Long forms (also after `--`, where cargo reads them): a debug profile, a feature set, a configuration override.
    if (/^--(debug|features|config|profile|all-features|no-default-features)(=|$)/.test(arg)) refuse(arg.split('=')[0]);
    // Short flags, alone or clustered (`-dv`, `-vf probe`, `-cx.json`): -d debug, -f features, -c config, and cargo's -F features. Walk the cluster up to a flag that takes a value, whose
    // rest is that value (`-bdeb`).
    if (/^-[^-]/.test(arg)) {
      for (const flag of arg.slice(1)) {
        if ('dfcF'.includes(flag)) refuse(`-${flag}`);
        if (flag === 'b') names = true;
        if ('rtb'.includes(flag)) break;
      }
    }
  }
  if (args.some((arg) => /^(--bundles|--no-bundle)(=|$)/.test(arg))) names = true;
  return ['build', ...(names ? [] : ['--no-bundle']), ...args];
}

/** Release entrypoints refuse environment overrides that could enable probe code or defeat its release compile guard, and the setting that lets a test build past the web build's gates.
 * @param {Record<string, string | undefined>} env
 */
export function assertReleaseEnv(env) {
  for (const name of ['TAURI_CONFIG', 'CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS', 'FATHOM_TEST_BUILD']) {
    if (env[name] !== undefined) throw new Error(`desktop build: ${name} is not allowed in a release build`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assertReleaseEnv(process.env);
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
  const tauri = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
  const run = spawnSync(process.execPath, [tauri, ...tauriBuildArgs(process.argv.slice(2))], { stdio: 'inherit', cwd: root, env: { ...process.env, RUSTFLAGS: rustFlags(process.env, root) } });
  process.exit(run.status ?? 1);
}
