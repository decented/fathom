// Release build configuration (M5 task 10). The Gradle and Tauri files are read as text or JSON; nothing here runs Gradle, Cargo or Tauri, so
// a pass says what the files contain, not that a build, a signature or an installer works (docs/m5-release.md says what has been run).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };
const root = new URL('..', import.meta.url);
const text = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const json = (path: string): Obj => JSON.parse(text(path)) as Obj;
const isObj = (value: Json | undefined): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

/** RFC 7396 merge, the way Tauri lays `tauri.<platform>.conf.json` over `tauri.conf.json`. */
function merge(base: Json, patch: Json): Json {
  if (!isObj(patch)) return patch;
  const out: Obj = isObj(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = merge(out[key] ?? null, value);
  }
  return out;
}

const schema = JSON.parse(readFileSync(new URL('node_modules/@tauri-apps/cli/config.schema.json', root), 'utf8')) as Obj;
function resolve(node: Obj): Obj[] {
  const ref = node['$ref'];
  if (typeof ref === 'string') return resolve((schema['definitions'] as Obj)[ref.replace('#/definitions/', '')] as Obj);
  const parts = [...((node['allOf'] ?? []) as Obj[]), ...((node['anyOf'] ?? []) as Obj[]), ...((node['oneOf'] ?? []) as Obj[])];
  return parts.length ? [node, ...parts.flatMap(resolve)] : [node];
}
/** Keys the CLI's own schema does not know, which its parser would refuse (deny_unknown_fields). Only property names are checked. */
function unknownKeys(value: Json, node: Obj, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => unknownKeys(item, ((node['items'] as Obj | undefined) ?? {}), `${path}[${i}]`));
  if (!isObj(value)) return [];
  const variants = resolve(node);
  const objectVariants = variants.filter((v) => isObj(v['properties' as never] as Json));
  if (objectVariants.length === 0) return [];
  const known = new Map<string, Obj>();
  for (const v of objectVariants) for (const [k, sub] of Object.entries(v['properties'] as Obj)) known.set(k, sub as Obj);
  const closed = objectVariants.every((v) => v['additionalProperties'] === false);
  const out: string[] = [];
  for (const [key, sub] of Object.entries(value)) {
    const child = known.get(key);
    if (!child) { if (closed) out.push(`${path}.${key}`); continue; }
    out.push(...unknownKeys(sub, child, `${path}.${key}`));
  }
  return out;
}

const base = json('src-tauri/tauri.conf.json');
const platforms = { linux: json('src-tauri/tauri.linux.conf.json'), windows: json('src-tauri/tauri.windows.conf.json'), macos: json('src-tauri/tauri.macos.conf.json') };
const merged = Object.fromEntries(Object.entries(platforms).map(([name, patch]) => [name, merge(base, patch) as Obj])) as Record<keyof typeof platforms, Obj>;
const bundle = (config: Obj): Obj => config['bundle'] as Obj;

describe('Tauri bundling', () => {
  it('bundles, with the targets each platform builds', () => {
    expect(bundle(base)['active']).toBe(true);
    expect(bundle(merged.linux)['targets']).toEqual(['deb']);
    expect(bundle(merged.windows)['targets']).toEqual(['nsis']);
    expect(bundle(merged.macos)['targets']).toEqual(['app', 'dmg']);
  });
  it('uses only keys the CLI knows, in the base file and as merged for each platform', () => {
    expect(unknownKeys(base, schema, 'base')).toEqual([]);
    for (const [name, config] of Object.entries(merged)) expect(unknownKeys(config, schema, name)).toEqual([]);
    // The checker finds a typo, so an empty list above means something.
    expect(unknownKeys({ bundle: { targtes: [] } }, schema, 'x')).toEqual(['x.bundle.targtes']);
  });
  it('has no updater: no artifacts, no plugin section, no key or endpoint, no crate or package', () => {
    for (const config of [base, ...Object.values(merged)]) {
      expect(bundle(config)['createUpdaterArtifacts'] ?? false).toBe(false);
      expect(config['plugins'] ?? {}).toEqual({});
      const { createUpdaterArtifacts: _off, ...rest } = bundle(config);
      expect(JSON.stringify({ ...config, bundle: rest }).toLowerCase()).not.toMatch(/updater|endpoints|pubkey/);
    }
    for (const file of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'package.json', 'package-lock.json']) expect(text(file)).not.toMatch(/updater/i);
    expect(readFileSync(new URL('src-tauri/capabilities/main.json', root), 'utf8')).not.toMatch(/updater/i);
  });
  it('names no signing identity, certificate, timestamp server or signing command', () => {
    const all = JSON.stringify([base, platforms.linux, platforms.windows, platforms.macos]);
    for (const key of ['signingIdentity', 'certificateThumbprint', 'timestampUrl', 'signCommand', 'providerShortName', 'entitlements']) expect(all).not.toContain(`"${key}"`);
  });
  it('lets the Windows installer contact nothing: WebView2 is not downloaded', () => {
    const mode = ((bundle(merged.windows)['windows'] as Obj)['webviewInstallMode'] as Obj)['type'];
    expect(mode).toBe('skip');
  });
  it('ships no AppImage on Linux (it bundles system libraries outside the notices) and keeps the Windows installer free of an admin prompt', () => {
    expect(JSON.stringify(platforms.linux).toLowerCase()).not.toContain('appimage');
    expect((bundle(merged.linux)['linux'] as Obj)['appimage']).toBeUndefined();
    expect((((bundle(merged.windows)['windows'] as Obj)['nsis']) as Obj)['installMode']).toBe('currentUser');
  });
  it('keeps the identifier and the product name the code relies on', () => {
    // The autostart entry is <identifier>.desktop and the data folder follows the identifier; changing either is an owner decision (question 8 of the build plan (not published)), and the shell's first-run migration (src-tauri/src/migrate.rs) carries the old ones over.
    expect(base['identifier']).toBe('org.fathom.desktopspike');
    expect(base['productName']).toBe('Fathom');
    for (const config of Object.values(merged)) expect(config['identifier']).toBe(base['identifier']);
  });
});

describe('the Android package leaves out the Cordova allowlist test pages', () => {
  it('excludes exactly org/apache/cordova/allowlist from the packaged resources, and nothing else', () => {
    const gradle = text('android/app/build.gradle').replace(/\/\/[^\n]*/g, '');
    const excludes = [...gradle.matchAll(/excludes\s*\+?=\s*\[([^\]]*)\]/g)].flatMap((m) => [...(m[1] ?? '').matchAll(/'([^']+)'/g)].map((x) => x[1]));
    expect(excludes).toEqual(['org/apache/cordova/allowlist/**']);
  });
});

describe('app identifiers per target', () => {
  const capacitor = json('capacitor.config.json');
  const gradle = text('android/app/build.gradle');
  it('keeps the ordinary Android id and exact debug suffix, with separately explicit local fixture and recovery variants', () => {
    expect(capacitor['appId']).toBe('org.fathom.trial');
    expect(gradle).toContain('namespace = "org.fathom.trial"');
    expect(gradle).toContain('applicationId "org.fathom.trial"');
    // Preserve the original debug-only suffix clause, rather than accepting an arbitrary second suffix.
    expect(gradle).toMatch(/debug \{\s*applicationIdSuffix "\.debug"\s*\}/);
    const debug = block(gradle, /\n\s*debug \{/);
    const fixture = block(gradle, /\n\s*fathomFixture \{/);
    const recovery = block(gradle, /\n\s*fathomRecovery \{/);
    expect(debug.trim()).toBe('debug {\n            applicationIdSuffix ".debug"\n        }');
    expect(fixture.trim()).toBe('fathomFixture {\n            initWith debug\n            applicationIdSuffix ".fathomfixture"\n            matchingFallbacks = [\'debug\']\n        }');
    expect(recovery.trim()).toBe('fathomRecovery {\n            initWith debug\n            applicationIdSuffix ".recoveryfixture"\n            matchingFallbacks = [\'debug\']\n        }');
    // Only these three complete, named blocks may add an application-id suffix.
    const uncommented = gradle.replace(/\/\/[^\n]*/g, '');
    expect(uncommented.replace(debug, '').replace(fixture, '').replace(recovery, '')).not.toMatch(/\bapplicationIdSuffix\b/);
    expect(block(gradle, /\n\s*release \{/)).not.toMatch(/applicationIdSuffix|fathomFixture|fathomRecovery|initWith/);
  });
  it('keeps fixture visibility and labels in its own source set without inheriting the debug CA overlay', () => {
    for (const [variant, label] of [['fathomFixture', 'Fathom (Signet fixture)'], ['fathomRecovery', 'Fathom (Recovery TEST)']] as const) {
      const fixture = block(gradle, new RegExp(`\\n\\s*${variant} \\{`));
      expect(fixture).not.toMatch(/sourceSets|fathomDebugCa|FATHOM_DEBUG_CA|signingConfig|buildConfigField/);
      expect(gradle).not.toContain(`sourceSets.${variant}`);
      expect(gradle).not.toContain(`sourceSets['${variant}']`);
      expect(gradle).not.toContain(`sourceSets["${variant}"]`);
      const manifest = text(`android/app/src/${variant}/AndroidManifest.xml`);
      expect(manifest).toContain('<package android:name="app.mysignet.debug" />');
      expect(manifest).toContain('<package android:name="app.mysignet.fathomfixture" />');
      expect(manifest).not.toMatch(/<application|networkSecurityConfig|uses-permission|usesCleartextTraffic/);
      expect(text(`android/app/src/${variant}/res/values/strings.xml`)).toContain(`<string name="app_name">${label}</string>`);
      expect(text(`android/app/src/${variant}/res/values/strings.xml`)).toContain(`<string name="title_activity_main">${label}</string>`);
    }
    expect(text('android/app/src/main/res/values/strings.xml')).toContain('<string name="app_name">Fathom Trial</string>');
    expect(text('android/app/src/main/res/values/strings.xml')).toContain('<string name="title_activity_main">Fathom Trial</string>');
  });
  it('differs between Android and the desktop apps', () => {
    expect(capacitor['appId']).not.toBe(base['identifier']);
  });
});

/** The text of a `name { ... }` block (brace-balanced), comments removed. */
function block(source: string, header: RegExp): string {
  const stripped = source.replace(/\/\/[^\n]*/g, '');
  const start = stripped.search(header);
  if (start < 0) throw new Error(`no block ${header}`);
  let depth = 0;
  for (let i = stripped.indexOf('{', start); i < stripped.length; i++) {
    if (stripped[i] === '{') depth++;
    else if (stripped[i] === '}' && --depth === 0) return stripped.slice(start, i + 1);
  }
  throw new Error('unbalanced block');
}

describe('Android release signing', () => {
  const gradle = text('android/app/build.gradle');
  const code = gradle.replace(/\/\/[^\n]*/g, '');
  it('takes signing material from a file outside the repository, named by a property or an environment variable', () => {
    expect(code).toContain("project.findProperty('fathomSigningProperties')");
    expect(code).toContain('System.getenv(\'FATHOM_SIGNING_PROPERTIES\')');
    expect(code).toMatch(/isAbsolute\(\)/);
    expect(code).toMatch(/startsWith\(fathomRepoRoot/);
  });
  it('fails clearly for a file that is missing, inside the repository, or lacks a field, and never prints a password', () => {
    for (const phrase of ['is not a file', 'inside the repository', 'must be an absolute path', 'is missing']) expect(code).toContain(phrase);
    for (const field of ['storeFile', 'storePassword', 'keyAlias', 'keyPassword']) expect(code).toContain(`'${field}'`);
    const messages = code.split('\n').filter((line) => /GradleException|logger\.|\bprintln\b|\bprint\b|System\.(out|err)|\bexec\b/.test(line));
    expect(messages.length).toBeGreaterThan(3);
    for (const line of messages) {
      expect(line).not.toMatch(/[pP]assword/);
      // The Properties object holds every secret: it may be read with getProperty, but never interpolated or concatenated into text.
      expect(line).not.toMatch(/\$\{?signing\b(?!\.getProperty\('(storeFile|keyAlias)'\))/);
    }
    // Nothing prints outside those messages either.
    expect(code).not.toMatch(/\bprintln\b|System\.(out|err)/);
    // The checker finds what it should.
    expect('throw new GradleException("bad ${signing}")').toMatch(/\$\{?signing\b(?!\.getProperty)/);
  });
  it('signs release with the one named config and nothing else; with none named the release stays unsigned and says so', () => {
    expect(code.match(/signingConfig\s*=/g)).toHaveLength(1);
    expect(code).toMatch(/android\.buildTypes\.release\.signingConfig = android\.signingConfigs\.release/);
    expect(code).toMatch(/if \(fathomSigningPath\) \{[\s\S]*signingConfig = android\.signingConfigs\.release[\s\S]*\}/);
    expect(code).toMatch(/release will be UNSIGNED/);
  });
  it('never gives a release build the debug key or a debug setting', () => {
    const release = block(gradle, /\n\s*release \{/);
    expect(release).not.toMatch(/signingConfig/);
    expect(release).not.toMatch(/debuggable|fathomDebugCa|FATHOM_DEBUG_CA|getByName\(['"]debug|signingConfigs\.debug/);
    expect(code).not.toMatch(/signingConfigs\.(debug|getByName\(['"]debug)|signingConfigs\s*\{\s*debug|debuggable\s*(=\s*)?true/);
    expect(code).toContain("fathomReleaseSigning.name != 'release'");
  });
  it('leaves the dependency-metadata blob out of the APK and bundle, which is signed content F-Droid cannot reproduce', () => {
    expect(code).toMatch(/dependenciesInfo \{\s*includeInApk = false\s*includeInBundle = false\s*\}/);
  });
  it('leaves the version-control record out of the APK, so the package does not depend on the checkout\'s remote', () => {
    expect(code).toMatch(/buildTypes\.configureEach \{ buildType ->\s*buildType\.vcsInfo\.include = false\s*\}/);
  });
  it('carries no Google services plugin: not on the classpath, not applied (an F-Droid scanner flags it)', () => {
    expect(text('android/build.gradle')).not.toMatch(/gms|google-services|firebase/i);
    expect(code).not.toMatch(/gms|google-services|firebase|servicesJSON/i);
  });
  it('names the source commit in BuildConfig, from the packaged build marker, and a release checks the marker against git', () => {
    expect(code).toMatch(/buildConfigField 'String', 'FATHOM_SOURCE_COMMIT'/);
    expect(code).toMatch(/\.fathom-build\.json/);
    expect(code).toMatch(/rev-parse', 'HEAD'/);
    expect(code).toMatch(/built\.commit\.replace\('-dirty', ''\) != head/);
  });
  it('keeps the trial builder out of this signing: it removes any stale unsigned APK, runs Gradle with no signing file named, and signs the fresh unsigned release itself', () => {
    const trial = text('scripts/android-trial.mjs');
    expect(trial).toContain('app-release-unsigned.apk');
    // A stale unsigned APK is removed before Gradle runs, so one from an earlier build cannot be signed as this build's.
    const removed = trial.indexOf('rmSync(input');
    const gradleRun = trial.indexOf("':app:assembleRelease'");
    expect(removed).toBeGreaterThan(0);
    expect(gradleRun).toBeGreaterThan(removed);
    expect(trial.indexOf('existsSync(input)')).toBeGreaterThan(gradleRun);
    // Gradle runs with the release signing file switched off, in the environment and on the command line (a gradle.properties could name one).
    expect(trial).toMatch(/delete gradleEnv\.FATHOM_SIGNING_PROPERTIES|FATHOM_SIGNING_PROPERTIES.*undefined/);
    expect(trial).toContain('-PfathomSigningProperties=');
    expect(trial).toMatch(/env: gradleEnv/);
  });
  it('commits no keystore, certificate or signing properties', () => {
    let tracked: string[];
    try { tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n'); } catch { return; }
    if (!existsSync(new URL('.git', root))) return;
    expect(tracked.filter((file) => /\.(jks|keystore|p12|pfx|pem|key|p8|mobileprovision)$|signing\.properties$|keystore\.properties$/i.test(file))).toEqual([]);
  });
});

// Review R10-01: the Android path had no test-signer gate while the desktop shell refuses one (src-tauri/build.rs). build:android runs the gates on the build before Capacitor copies it, and
// Gradle refuses a release whose packaged marker is not a releasable Android build. The Gradle block is read as text; it has not been run through Gradle.
describe('Android release refuses a test-signer build', () => {
  it('build:android runs the build check straight after the web build, before Capacitor copies anything', () => {
    const steps = String((json('package.json').scripts as Obj)['build:android']).split(' && ');
    expect(steps.slice(0, 2)).toEqual(['VITE_FATHOM_TARGET=android vite build', 'node scripts/android-build-check.mjs']);
    expect(steps.findIndex((step) => step.includes('capacitor'))).toBeGreaterThan(1);
  });
  it('Gradle fails a release whose packaged marker is not exactly an Android build without the test signer, and checks no other build type', () => {
    const gradle = text('android/app/build.gradle');
    const guard = gradle.slice(gradle.lastIndexOf('gradle.taskGraph.whenReady'));
    expect(guard).toContain("it.name in ['packageRelease', 'packageReleaseBundle']");
    expect(guard).toContain("file('src/main/assets/public/.fathom-build.json')");
    expect(guard).toMatch(/if \(!marker\.isFile\(\)\) throw new GradleException/);
    expect(guard).toMatch(/if \(built\.target != 'android' \|\| built\.testSigner != false \|\| built\.joinTrace != false\) throw new GradleException/);
    expect(guard).not.toMatch(/Debug|fathomFixture/);
  });
});

// `capacitor update` writes capacitor.plugins.json into the assets folder and does not make the folder. The folder is git-ignored, so a clean checkout has none and an F-Droid or fresh build stops there.
describe('Android build from a clean checkout', () => {
  it('build:android makes the assets folder (copy, inside sync) before Capacitor writes into it, and copies again once the notices are in the build', () => {
    const scripts = json('package.json').scripts as Obj;
    const steps = [...String(scripts['build:android']).matchAll(/bin\/capacitor (\w+) android/g)].map((match) => match[1]);
    expect(steps).toEqual(['sync', 'copy']);
  });
  it('the notices script makes the assets folder before the update it runs for a missing Cordova project', () => {
    const script = text('scripts/notices-native.mjs');
    const made = script.indexOf("mkdirSync(join(ROOT, 'android/app/src/main/assets'), { recursive: true })");
    expect(made).toBeGreaterThan(-1);
    expect(made).toBeLessThan(script.indexOf("'update', 'android'"));
  });
});
