import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkNotices, CLOSURE_FILE, NOTICES_FILE, OWN_LICENCE_FILE } from '../../scripts/notices.mjs';
import { addNativeNotices, cargoComponents } from '../../scripts/notices-collect.mjs';
import { DEPENDENCY_LICENCES } from '../../src/lib/ui/settings/licences';
import { shippedLicences } from '../../src/lib/ui/settings/notices';

// The notices on the built output (spec 14 §10, 16 §27 "Notices"): a package's notices cover the closure the bundler really put in it, not the direct dependencies; the MIT text is in the package; and the check fails
// a closure it cannot cover. Real builds, each in its own directory. The Gradle closure of the Android package needs the Android toolchain and the Maven repositories: it is run by `npm run build:android` and
// `npm run check:build:android` (the unit tests in test/notices-collect.test.ts read a fixture of what it prints), and is not run here.
const ROOT = resolve(import.meta.dirname, '../..');
const dirs = { web: 'build-notices-web', desktop: 'build-notices-desktop' };

function build(dir: string, target: 'web' | 'android' | 'desktop'): string {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), FATHOM_BUILD_DIR: dir, VITE_FATHOM_TARGET: target, NODE_ENV: 'production' };
  delete env['VITE_FATHOM_SIGNER_RELAYS'];
  delete env['VITE_FATHOM_TEST_SIGNER'];
  rmSync(join(ROOT, dir), { recursive: true, force: true });
  execFileSync('node', ['node_modules/vite/bin/vite.js', 'build'], { cwd: ROOT, env, stdio: 'pipe' });
  return join(ROOT, dir);
}
const closureOf = (dir: string): { ecosystem: string; name: string; version: string; licence: string | null }[] => (JSON.parse(readFileSync(join(dir, CLOSURE_FILE), 'utf8')) as { components: never[] }).components;
/** The direct dependencies of the app that are in a build's closure, which is what About must list for it (read from the build's own record, not from a list of Android-only names). */
const listedFor = (dir: string): string[] => (shippedLicences(DEPENDENCY_LICENCES, JSON.parse(readFileSync(join(dir, CLOSURE_FILE), 'utf8'))) ?? []).map((d) => d.name);
const own = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };

afterAll(() => { for (const d of Object.values(dirs)) { rmSync(join(ROOT, d), { recursive: true, force: true }); rmSync(join(ROOT, `.svelte-kit-${d}`), { recursive: true, force: true }); } });

describe('the web package', () => {
  const dir = build(dirs.web, 'web');

  it('carries the MIT text, a closure record and notices, and the check passes', () => {
    for (const file of [OWN_LICENCE_FILE, CLOSURE_FILE, NOTICES_FILE]) expect(existsSync(join(dir, file)), file).toBe(true);
    expect(readFileSync(join(dir, OWN_LICENCE_FILE), 'utf8')).toBe(readFileSync(join(ROOT, 'LICENSE'), 'utf8'));
    expect(checkNotices(dir)).toMatchObject({ ok: true });
  });

  it('covers the shipped closure and not only the direct dependencies: a development dependency that is bundled, a package only another package pulls in, and a second copy of a version', () => {
    const names = closureOf(dir).map((c) => c.name);
    // Svelte's runtime and Kit's client are devDependencies and are bundled; nothing says so in `dependencies`.
    for (const bundled of ['svelte', '@sveltejs/kit']) {
      expect(own.devDependencies[bundled], `${bundled} is a development dependency`).toBeDefined();
      expect(own.dependencies[bundled]).toBeUndefined();
      expect(names, bundled).toContain(bundled);
    }
    // Transitive packages in the shipped graph, never named in package.json.
    for (const transitive of ['@scure/base', 'clsx']) {
      expect(own.dependencies[transitive], `${transitive} is not a direct dependency`).toBeUndefined();
      expect(names, transitive).toContain(transitive);
    }
    // The Paraglide runtime is generated into src/lib/paraglide and bundled: its compiler's package is in the notices.
    expect(names).toContain('@inlang/paraglide-js');
    // Two versions of one package are both there (nostr-tools carries its own @noble/ciphers).
    expect(closureOf(dir).filter((c) => c.name === '@noble/ciphers').map((c) => c.version).length).toBeGreaterThan(1);
    // The production QR adapter ships the new library; the old libraries are development oracles.
    expect(names).toContain('@forgesworn/qr');
    // Installed and not bundled: not claimed.
    for (const unused of ['@playwright/test', 'vitest', '@axe-core/playwright', 'typescript', 'qrcode', 'jsqr', 'dijkstrajs']) expect(names, unused).not.toContain(unused);
    expect(names.length).toBeGreaterThan(Object.keys(own.dependencies).length);
  });

  it('About lists the direct dependencies this closure holds and no Capacitor package, which a web build does not ship', () => {
    const names = new Set(closureOf(dir).map((c) => c.name));
    const listed = listedFor(dir);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.filter((n) => n.startsWith('@capacitor/'))).toEqual([]);
    expect(listed).toEqual(DEPENDENCY_LICENCES.map((d) => d.name).filter((n) => names.has(n)));
    expect(listed.sort()).toEqual(Object.keys(own.dependencies).filter((n) => !n.startsWith('@capacitor/')).sort());
  });

  it('puts no Gradle or Cargo component in a web package', () => {
    expect(closureOf(dir).filter((c) => c.ecosystem !== 'npm')).toEqual([]);
  });

  it('fails when a shipped package has no notice, or a licence the check cannot place (the failure path, on the real closure)', () => {
    const notices = readFileSync(join(dir, NOTICES_FILE), 'utf8'), record = readFileSync(join(dir, CLOSURE_FILE), 'utf8');
    try {
      writeFileSync(join(dir, NOTICES_FILE), notices.replace(/^=== npm: svelte [^\n]*===\n[\s\S]*?(?=^=== |(?![\s\S]))/m, ''));
      const missing = checkNotices(dir);
      expect(missing.ok).toBe(false);
      expect(missing.message).toMatch(/npm: svelte \d+\.\d+\.\d+ has no notice/);
      writeFileSync(join(dir, NOTICES_FILE), notices);
      writeFileSync(join(dir, CLOSURE_FILE), record.replace(/("name": "clsx",\n\s+"version": "[^"]+",\n\s+"licence": )"[^"]+"/, '$1"GPL-3.0-only"'));
      const copyleft = checkNotices(dir);
      expect(copyleft.ok).toBe(false);
      expect(copyleft.message).toMatch(/npm: clsx \S+ has a licence this project cannot classify: GPL-3.0-only is not a licence this project has accepted/);
    } finally { writeFileSync(join(dir, NOTICES_FILE), notices); writeFileSync(join(dir, CLOSURE_FILE), record); }
    expect(checkNotices(dir)).toMatchObject({ ok: true });
  });
});

describe('the desktop package', () => {
  const dir = build(dirs.desktop, 'desktop');

  it('About lists the same packages as the web build: the desktop shell adds crates, not npm packages, and no Capacitor package', () => {
    const listed = listedFor(dir);
    expect(listed.filter((n) => n.startsWith('@capacitor/'))).toEqual([]);
    expect(listed.sort()).toEqual(Object.keys(own.dependencies).filter((n) => !n.startsWith('@capacitor/')).sort());
  });

  it('fails the check until the Cargo closure is added (it cannot pass by leaving the step out)', () => {
    expect(checkNotices(dir)).toMatchObject({ ok: false, message: expect.stringContaining('no Cargo components') });
  });

  it('adds the Cargo tree, MPL-2.0 and Unicode-3.0 crates included, and classifies every licence in it', () => {
    addNativeNotices(dir, 'cargo', cargoComponents());
    const cargo = closureOf(dir).filter((c) => c.ecosystem === 'cargo');
    expect(cargo.length).toBeGreaterThan(300);
    expect(cargo.some((c) => c.licence === 'MPL-2.0')).toBe(true);
    expect(cargo.some((c) => c.licence?.includes('Unicode-3.0'))).toBe(true);
    expect(closureOf(dir).some((c) => c.ecosystem === 'npm' && c.name === 'svelte'), 'the JavaScript part is kept').toBe(true);
    // The crates that ship no licence file are in the reviewed exceptions (scripts/licence-exceptions/exceptions.json): the check passes, and their notices carry the standard text with the reason.
    expect(checkNotices(dir)).toMatchObject({ ok: true });
    const notices = readFileSync(join(dir, NOTICES_FILE), 'utf8');
    expect(notices).toMatch(/=== cargo: selectors \S+ \(MPL-2\.0\) ===\n\[This package ships no licence file\./);
  });
});
