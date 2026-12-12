import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkNotices } from '../scripts/notices.mjs';
import { addNativeNotices, cargoClosure, gradleClosure, gradleLibsProblems, licenceFilesIn, npmPackageDir, writeJsNotices } from '../scripts/notices-collect.mjs';

// The collectors behind the notices (scripts/notices-collect.mjs), on small fixtures: which module belongs to which package, which crates ship, how a POM's licence is read, and the files a package writes.
const root = mkdtempSync(join(tmpdir(), 'notices-collect-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const put = (path: string, text: string): void => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); };

describe('npmPackageDir', () => {
  it('names the package a bundled module is in, scoped or not, nested or not, and nothing for source or a virtual module', () => {
    expect(npmPackageDir(`${root}/node_modules/svelte/src/internal/client/dom.js`, root)).toBe('node_modules/svelte');
    expect(npmPackageDir(`${root}/node_modules/@noble/hashes/esm/sha2.js?x=1`, root)).toBe('node_modules/@noble/hashes');
    expect(npmPackageDir(`${root}/node_modules/a/node_modules/b/index.js`, root)).toBe('node_modules/a/node_modules/b');
    expect(npmPackageDir(`${root}/src/lib/app/runtime.ts`, root)).toBeNull();
    expect(npmPackageDir('\0virtual:thing', root)).toBeNull();
    // Vite's own helper (the dynamic-import preload) is bundled from a virtual module, and is Vite's code.
    expect(npmPackageDir('\0vite/preload-helper.js', root)).toBe('node_modules/vite');
    expect(npmPackageDir('\0vite/modulepreload-polyfill.js', root)).toBe('node_modules/vite');
  });
});

describe('cargoClosure', () => {
  const pkg = (name: string, license: string | null) => ({ id: name, name, version: '1.0.0', license, manifest_path: `/crates/${name}/Cargo.toml` });
  const node = (id: string, deps: [string, string | null][]) => ({ id, deps: deps.map(([pkgId, kind]) => ({ pkg: pkgId, dep_kinds: [{ kind, target: null }] })) });
  const metadata = {
    packages: [pkg('app', null), pkg('tauri', 'MIT OR Apache-2.0'), pkg('deep', 'MPL-2.0'), pkg('build-only', 'MIT'), pkg('dev-only', 'MIT'), pkg('both', 'ISC')],
    resolve: { root: 'app', nodes: [node('app', [['tauri', null], ['build-only', 'build'], ['dev-only', 'dev'], ['both', 'build'], ['both', null]]), node('tauri', [['deep', null]]), node('deep', []), node('build-only', []), node('dev-only', []), node('both', [])] },
  };
  it('lists what the shell ships: the normal dependencies, transitively, and not the root, build or dev dependencies', () => {
    const closure = cargoClosure(metadata, (manifest) => [{ file: 'LICENSE', text: `text of ${manifest}` }]);
    expect(closure.map((c) => c.name).sort()).toEqual(['both', 'deep', 'tauri']);
    expect(closure.find((c) => c.name === 'deep')).toMatchObject({ ecosystem: 'cargo', licence: 'MPL-2.0', texts: [{ file: 'LICENSE', text: 'text of /crates/deep/Cargo.toml' }] });
  });
  it('keeps a crate with no licence field as an unclassifiable one, for the check to fail', () => {
    const none = { ...metadata, packages: metadata.packages.map((p) => (p.name === 'deep' ? { ...p, license: null } : p)) };
    expect(cargoClosure(none, () => []).find((c) => c.name === 'deep')?.licence).toBeNull();
  });
});

describe('gradleClosure', () => {
  it('reads the licence a POM declares as an SPDX identifier, and leaves an unknown or missing one for the check to fail', () => {
    const closure = gradleClosure({
      modules: [
        { group: 'androidx.core', name: 'core', version: '1.17.0', licences: [{ name: 'The Apache Software License, Version 2.0', url: 'http://www.apache.org/licenses/LICENSE-2.0.txt' }] },
        { group: 'com.google.guava', name: 'listenablefuture', version: '1.0', licences: [] },
        { group: 'x', name: 'y', version: '1', licences: [{ name: 'Some Custom Licence', url: 'https://example.org' }] },
      ],
      projects: [],
    });
    expect(closure.map((c) => [c.name, c.licence])).toEqual([['androidx.core:core', 'Apache-2.0'], ['com.google.guava:listenablefuture', null], ['x:y', 'Some Custom Licence']]);
  });

  it('takes the licence of a project dependency that is an npm package (Capacitor\'s Android library) from the package, and ignores the other projects', () => {
    put('node_modules/@capacitor/android/package.json', JSON.stringify({ name: '@capacitor/android', version: '8.5.3', license: 'MIT' })); put('node_modules/@capacitor/android/LICENSE', 'MIT License');
    const closure = gradleClosure({ modules: [], projects: [join(root, 'node_modules/@capacitor/android/capacitor'), join(root, 'android'), join(root, 'android/app')] }, root);
    expect(closure).toMatchObject([{ ecosystem: 'gradle', name: '@capacitor/android', version: '8.5.3', licence: 'MIT', texts: [{ file: 'LICENSE' }] }]);
  });
});

describe('a package\'s notices files', () => {
  it('finds the licence and notice files of a package and nothing else', () => {
    put('node_modules/p/LICENSE', 'MIT text'); put('node_modules/p/NOTICE.md', 'notice'); put('node_modules/p/index.js', 'x'); put('node_modules/p/licensing-guide.txt', 'no'); put('node_modules/p/LICENSE-MIT', 'MIT again');
    expect(licenceFilesIn(join(root, 'node_modules/p')).map((f) => f.file)).toEqual(['LICENSE', 'LICENSE-MIT', 'NOTICE.md']);
  });

  it('writes the closure record, the notices and the MIT text, adds a native part without losing the JavaScript part, and passes the check', () => {
    put('LICENSE', 'MIT License\n\nCopyright (c) 2026 The Fathom contributors\n\nPermission is hereby granted, free of charge.\n');
    put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '2.0.0', license: 'MIT' })); put('node_modules/dep/LICENSE', 'MIT License\n\nCopyright (c) Dep\n\nPermission is hereby granted, free of charge.\n');
    put('.svelte-kit/fathom-closure.json', JSON.stringify({ packages: ['node_modules/dep'] }));
    const dir = join(root, 'out'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.fathom-build.json'), JSON.stringify({ target: 'desktop', testSigner: false, signerRelays: ['wss://a.example'] }));
    writeJsNotices(dir, join(root, '.svelte-kit/fathom-closure.json'), root);
    expect(checkNotices(dir, {}, [])).toMatchObject({ ok: false, message: expect.stringContaining('no Cargo components') });
    addNativeNotices(dir, 'cargo', [{ ecosystem: 'cargo', name: 'crate', version: '1.0.0', licence: 'MIT', texts: [{ file: 'LICENSE', text: 'MIT License\n\nCopyright (c) Crate\n\nPermission is hereby granted.\n' }] }], root);
    expect(checkNotices(dir, {}, [])).toMatchObject({ ok: true });
    // A second run replaces the native part and keeps the JavaScript part.
    addNativeNotices(dir, 'cargo', [{ ecosystem: 'cargo', name: 'other', version: '1.0.0', licence: 'MIT', texts: [{ file: 'LICENSE', text: 'MIT License\n\nCopyright (c) Other\n\nPermission is hereby granted.\n' }] }], root);
    const record = JSON.parse(readFileSync(join(dir, 'third-party-notices.json'), 'utf8')) as { components: { name: string }[] };
    expect(record.components.map((c) => c.name)).toEqual(['other', 'dep']);
    expect(readFileSync(join(dir, 'third-party-notices.txt'), 'utf8')).toContain('=== npm: dep 2.0.0 (MIT) ===');
    expect(readFileSync(join(dir, 'LICENSE'), 'utf8')).toContain('The Fathom contributors');
  });
});

describe('the service worker and the libs folder', () => {
  it('lists Kit when the build holds a service worker, since its $service-worker module is generated by Kit and the worker is built apart from the client bundle', () => {
    put('LICENSE', 'MIT License\n\nCopyright (c) 2026 The Fathom contributors\n');
    put('node_modules/dep/package.json', JSON.stringify({ name: 'dep', version: '2.0.0', license: 'MIT' })); put('node_modules/dep/LICENSE', 'MIT License\n\nCopyright (c) Dep\n');
    put('node_modules/@sveltejs/kit/package.json', JSON.stringify({ name: '@sveltejs/kit', version: '2.70.3', license: 'MIT' })); put('node_modules/@sveltejs/kit/LICENSE', 'MIT License\n\nCopyright (c) Kit\n');
    put('.svelte-kit/fathom-closure.json', JSON.stringify({ packages: ['node_modules/dep'] }));
    const withWorker = join(root, 'sw-out'); mkdirSync(withWorker, { recursive: true }); writeFileSync(join(withWorker, 'service-worker.js'), 'var x=1');
    writeJsNotices(withWorker, join(root, '.svelte-kit/fathom-closure.json'), root);
    expect((JSON.parse(readFileSync(join(withWorker, 'third-party-notices.json'), 'utf8')) as { components: { name: string }[] }).components.map((c) => c.name).sort()).toEqual(['@sveltejs/kit', 'dep']);
    const without = join(root, 'no-sw-out'); mkdirSync(without, { recursive: true });
    writeJsNotices(without, join(root, '.svelte-kit/fathom-closure.json'), root);
    expect((JSON.parse(readFileSync(join(without, 'third-party-notices.json'), 'utf8')) as { components: { name: string }[] }).components.map((c) => c.name)).toEqual(['dep']);
  });

  it('fails when the Android libs folder holds anything, since fileTree(libs) would ship it with no notice', () => {
    expect(gradleLibsProblems(join(root, 'android-none'))).toEqual([]);
    put('android-empty/app/libs/.gitkeep', '');
    expect(gradleLibsProblems(join(root, 'android-empty'))).toEqual([]);
    put('android-jar/app/libs/thing.jar', 'x');
    expect(gradleLibsProblems(join(root, 'android-jar'))).toEqual(['android/app/libs holds thing.jar, which the app ships through fileTree(libs) and the Gradle closure does not list: add it to the notices by hand or remove it']);
  });
});
