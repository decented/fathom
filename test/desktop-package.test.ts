import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredVersion, copyrightText, COPYRIGHT_CONFIG_SOURCE, COPYRIGHT_INSTALLED, COPYRIGHT_SOURCE, desktopPackageProblems, FIRST_IDENTIFIER, legacyIdentifiers, macosStoreMigrated, PACKAGE_CATEGORY } from '../scripts/desktop-package.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const json = (file: string) => JSON.parse(readFileSync(join(ROOT, file), 'utf8'));

describe('the desktop package version', () => {
  const app = json('package.json').version as string;
  it('is the version About shows: package.json, named by path in the Tauri configuration, and the same in Cargo.toml and Cargo.lock', () => {
    expect(json('src-tauri/tauri.conf.json').version).toBe('../package.json');
    expect(configuredVersion('../package.json', join(ROOT, 'src-tauri'))).toBe(app);
    expect(/^version\s*=\s*"([^"]+)"/m.exec(readFileSync(join(ROOT, 'src-tauri/Cargo.toml'), 'utf8'))?.[1]).toBe(app);
    expect(/name = "fathom-desktop"\nversion = "([^"]+)"/.exec(readFileSync(join(ROOT, 'src-tauri/Cargo.lock'), 'utf8'))?.[1]).toBe(app);
    expect(readFileSync(join(ROOT, 'vite.config.ts'), 'utf8')).toMatch(/package\.json/);
  });
  it('keeps the bundle identifier, which fixes where the desktop app keeps its data', () => {
    expect(json('src-tauri/tauri.conf.json').identifier).toBe('org.fathom.desktopspike');
  });
});

describe('the desktop package identity', () => {
  const tauriDir = join(ROOT, 'src-tauri');
  it('says what Fathom is: a real description in the package and in Cargo, the Education category, and nothing that reads as a spike', () => {
    const base = json('src-tauri/tauri.conf.json').bundle;
    expect(base.category).toBe('Education');
    expect(PACKAGE_CATEGORY).toBe('Education');
    expect(base.shortDescription).toBe('Project planner, work log and proof of work');
    expect(base.longDescription).toBe('Fathom is a place to plan and document your projects: to-dos and deadlines, a private log for each person, and a signed, dated timeline of the work that you can show to someone else. What you write is kept on your own devices.');
    expect(/^description\s*=\s*"([^"]*)"/m.exec(readFileSync(join(tauriDir, 'Cargo.toml'), 'utf8'))?.[1]).toBe('Fathom desktop app: plan and document projects, with proof of the work');
    expect(JSON.stringify(base).toLowerCase()).not.toMatch(/spike|\(none\)/);
  });
  it('ships the .deb only on Linux', () => {
    expect(json('src-tauri/tauri.linux.conf.json').bundle.targets).toEqual(['deb']);
    expect(json('package.json').scripts['desktop:bundle:linux']).toBe('node scripts/desktop-build.mjs --bundles deb');
  });
  it('lists the first identifier for the first-run migration, so a later identifier carries the data over', () => {
    expect(FIRST_IDENTIFIER).toBe('org.fathom.desktopspike');
    expect(legacyIdentifiers(tauriDir)).toContain(FIRST_IDENTIFIER);
    expect(readFileSync(join(tauriDir, 'src/main.rs'), 'utf8')).toMatch(/migrate::run_at_start\(&context\.config\(\)\.identifier\);\s*\n\s*let mode =/);
    expect(legacyIdentifiers(join(ROOT, 'no-such-folder'))).toEqual([]);
    expect(readFileSync(join(tauriDir, 'src/main.rs'), 'utf8')).toMatch(/migrate::hold_running_lock\(&data_root\(app\)\?\)/);
    expect(macosStoreMigrated(tauriDir)).toBe(false);
    expect(macosStoreMigrated(join(ROOT, 'no-such-folder'))).toBe(false);
  });
});

describe('the .deb copyright file', () => {
  it('is installed from the generated file, as /usr/share/doc/fathom/copyright, by the Linux bundle configuration', () => {
    expect(json('src-tauri/tauri.conf.json').productName.toLowerCase()).toBe('fathom');
    expect(json('src-tauri/tauri.linux.conf.json').bundle.linux.deb.files).toEqual({ [COPYRIGHT_INSTALLED]: COPYRIGHT_CONFIG_SOURCE });
    expect(COPYRIGHT_SOURCE).toBe(`src-tauri/${COPYRIGHT_CONFIG_SOURCE}`);
    expect(COPYRIGHT_INSTALLED).toBe('/usr/share/doc/fathom/copyright');
  });
  it('is the notices text under a short header, so it carries the MIT licence and every component entry', () => {
    const notices = 'Fathom is released under the MIT licence:\n\nMIT License\n\nCopyright (c) 2026 The Fathom contributors\n\n=== cargo: a 1.0.0 (MIT) ===\ntext\n';
    const text = copyrightText(notices);
    expect(text.endsWith(notices)).toBe(true);
    expect(text).toMatch(/^Upstream-Name: Fathom\nCopyright: 2026 The Fathom contributors\nLicense: MIT\n/);
  });
  it('is checked against the notices of the build: a missing or drifted file fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'fathom-desktop-package-'));
    try {
      const dir = join(root, 'build');
      mkdirSync(dir);
      mkdirSync(join(root, 'src-tauri/gen'), { recursive: true });
      mkdirSync(join(root, 'src-tauri/src'), { recursive: true });
      for (const file of ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/tauri.linux.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/src/migrate.rs']) writeFileSync(join(root, file), readFileSync(join(ROOT, file)));
      writeFileSync(join(dir, '.fathom-build.json'), '{"target":"desktop"}');
      writeFileSync(join(dir, 'third-party-notices.txt'), 'notices\n');
      expect(desktopPackageProblems(dir, root).join('\n')).toMatch(/gen\/copyright does not exist/);
      writeFileSync(join(root, COPYRIGHT_SOURCE), copyrightText('older notices\n'));
      expect(desktopPackageProblems(dir, root).join('\n')).toMatch(/differs from the notices/);
      writeFileSync(join(root, COPYRIGHT_SOURCE), copyrightText('notices\n'));
      expect(desktopPackageProblems(dir, root)).toEqual([]);
      // The version drifts from the app's.
      writeFileSync(join(root, 'src-tauri/Cargo.toml'), readFileSync(join(ROOT, 'src-tauri/Cargo.toml'), 'utf8').replace(/^version = "[^"]+"/m, 'version = "9.9.9"'));
      expect(desktopPackageProblems(dir, root).join('\n')).toMatch(/Cargo\.toml has version 9\.9\.9/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('check:desktop-package fails when the identity or the migration list drifts', () => {
  const files = ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/tauri.linux.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/src/migrate.rs'];
  const copy = () => {
    const root = mkdtempSync(join(tmpdir(), 'fathom-desktop-identity-'));
    mkdirSync(join(root, 'src-tauri/src'), { recursive: true });
    mkdirSync(join(root, 'build'));
    for (const file of files) writeFileSync(join(root, file), readFileSync(join(ROOT, file)));
    return root;
  };
  const edit = (root: string, file: string, change: (text: string) => string) => writeFileSync(join(root, file), change(readFileSync(join(root, file), 'utf8')));
  const problems = (root: string) => desktopPackageProblems(join(root, 'build'), root).join('\n');
  it('passes on the repository files and names each way it can fail', () => {
    const root = copy();
    try {
      expect(problems(root)).toBe('');
      edit(root, 'src-tauri/tauri.linux.conf.json', (t) => t.replace('["deb"]', '["deb", "appimage"]'));
      expect(problems(root)).toMatch(/Linux ships the \.deb only/);
      expect(problems(root)).toMatch(/still names the AppImage/);
      edit(root, 'src-tauri/tauri.linux.conf.json', (t) => t.replace('["deb", "appimage"]', '["deb"]'));
      edit(root, 'src-tauri/tauri.conf.json', (t) => t.replace('"category": "Education"', '"category": "Office"'));
      expect(problems(root)).toMatch(/bundle\.category is Office, not Education/);
      edit(root, 'src-tauri/tauri.conf.json', (t) => t.replace('"category": "Office"', '"category": "Education"').replace(/"longDescription": "[^"]*",\n\s*/, ''));
      expect(problems(root)).toMatch(/longDescription is empty/);
      edit(root, 'src-tauri/Cargo.toml', (t) => t.replace(/^description = .*$/m, 'description = "Fathom desktop shell (webview spike)"'));
      expect(problems(root)).toMatch(/description is "Fathom desktop shell \(webview spike\)"/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('fails if the identifier changes while the migration list lacks the first one', () => {
    const root = copy();
    try {
      edit(root, 'src-tauri/tauri.conf.json', (t) => t.replace('org.fathom.desktopspike', 'org.example.fathom'));
      edit(root, 'src-tauri/src/migrate.rs', (t) => t.replace('MACOS_WEBVIEW_STORE_MIGRATED: bool = false', 'MACOS_WEBVIEW_STORE_MIGRATED: bool = true'));
      expect(problems(root)).toBe('');
      edit(root, 'src-tauri/src/migrate.rs', (t) => t.replace('&["org.fathom.desktopspike"]', '&[]'));
      expect(problems(root)).toMatch(/org\.fathom\.desktopspike must be in LEGACY_IDENTIFIERS/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('fails if the identifier changes while the macOS web view store is not migrated, and says why', () => {
    const root = copy();
    try {
      expect(problems(root)).toBe('');
      edit(root, 'src-tauri/tauri.conf.json', (t) => t.replace('org.fathom.desktopspike', 'org.example.fathom'));
      expect(problems(root)).toMatch(/macOS web view store is not migrated: WKWebView keeps its storage .* under the bundle identifier outside Application Support/);
      expect(problems(root)).toMatch(/set MACOS_WEBVIEW_STORE_MIGRATED to true/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
