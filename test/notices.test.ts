import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyExceptions, checkNotices, classifyLicence, exceptionProblems, gradleLicenceId, loadExceptions, noticeProblems, renderNotices, type Component, type LicenceException } from '../scripts/notices.mjs';

// The third-party notices (spec 14 §10, 16 §27 "Notices"): each package carries notices for what is really in it. These tests use a fixture closure, so the failure paths are proven without a build, Gradle or Cargo;
// test/notices-build.test.ts reads a real build.
const MIT_TEXT = 'MIT License\n\nCopyright (c) 2026 The Fathom contributors\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software.\n';
const part = (over: Partial<Component> = {}): Component => ({ ecosystem: 'npm', name: 'left-pad', version: '1.3.0', licence: 'MIT', texts: [{ file: 'LICENSE', text: 'MIT License\n\nCopyright (c) Someone\n\nPermission is hereby granted, free of charge.\n' }], ...over });
const fixture = (): Component[] => [
  part(),
  part({ name: 'svelte', version: '5.57.1', licence: 'MIT' }),
  part({ ecosystem: 'cargo', name: 'selectors', version: '0.26.0', licence: 'MPL-2.0', texts: [{ file: 'LICENSE', text: 'Mozilla Public License Version 2.0\n==================================\n1. Definitions\n' }] }),
  part({ ecosystem: 'cargo', name: 'unicode-ident', version: '1.0.27', licence: '(MIT OR Apache-2.0) AND Unicode-3.0', texts: [{ file: 'LICENSE-UNICODE', text: 'UNICODE LICENSE V3\n\nCOPYRIGHT AND PERMISSION NOTICE\n' }] }),
  part({ ecosystem: 'gradle', name: 'androidx.core:core', version: '1.17.0', licence: 'Apache-2.0', texts: [] }),
];

describe('classifyLicence', () => {
  it('accepts the permissive licences, MPL-2.0 and Unicode-3.0, alone or in an expression', () => {
    for (const ok of ['MIT', 'ISC', 'Apache-2.0', 'BSD-3-Clause', 'Unlicense', 'MPL-2.0', 'Unicode-3.0', 'MIT OR Apache-2.0', 'MIT/Apache-2.0', 'Apache-2.0 / MIT', '(MIT OR Apache-2.0) AND Unicode-3.0', 'Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT']) {
      expect(classifyLicence(ok), ok).toMatchObject({ ok: true });
    }
  });
  it('refuses a licence it cannot place, saying which part', () => {
    for (const bad of ['GPL-3.0-only', 'LGPL-2.1', 'AGPL-3.0', 'SEE LICENSE IN LICENSE.md', 'UNLICENSED', 'Proprietary', 'MIT OR GPL-2.0', 'Custom-1.0', '']) {
      const result = classifyLicence(bad);
      expect(result.ok, bad).toBe(false);
      expect(result.ok ? '' : result.reason, bad).toMatch(/\S/);
    }
    expect(classifyLicence('MIT OR GPL-2.0')).toEqual({ ok: false, reason: 'GPL-2.0 is not a licence this project has accepted' });
    expect(classifyLicence(null)).toEqual({ ok: false, reason: 'no licence is declared' });
  });
});

describe('gradleLicenceId', () => {
  it('reads the names Maven POMs use for Apache-2.0, and nothing it does not know', () => {
    expect(gradleLicenceId('The Apache Software License, Version 2.0', 'http://www.apache.org/licenses/LICENSE-2.0.txt')).toBe('Apache-2.0');
    expect(gradleLicenceId('Apache License, Version 2.0', 'https://www.apache.org/licenses/LICENSE-2.0.txt')).toBe('Apache-2.0');
    expect(gradleLicenceId('Apache-2.0', '')).toBe('Apache-2.0');
    expect(gradleLicenceId('Some Custom Licence', 'https://example.org/licence')).toBeNull();
  });
});

describe('the notices a package carries', () => {
  const render = (components = fixture()): string => renderNotices(components, MIT_TEXT, { 'Apache-2.0': 'Apache License\nVersion 2.0, January 2004\n' });
  const problems = (components: Component[], text: string, over: Record<string, string> = { 'Apache-2.0': 'Apache License\nVersion 2.0, January 2004\n' }): string[] => noticeProblems(components, text, MIT_TEXT, over);

  it('renders Fathom\'s own licence first, then one entry for every component, from its own licence file or the canonical text', () => {
    const text = render();
    expect(text.indexOf('Copyright (c) 2026 The Fathom contributors')).toBeGreaterThanOrEqual(0);
    for (const c of fixture()) expect(text, c.name).toContain(`${c.ecosystem}: ${c.name} ${c.version}`);
    expect(text).toContain('Mozilla Public License Version 2.0');
    expect(text).toContain('Version 2.0, January 2004');
    expect(problems(fixture(), text)).toEqual([]);
  });

  it('prints a long licence text shared word for word by many components once, and says where it is in the others', () => {
    const long = `Apache License\nVersion 2.0, January 2004\n${'terms and conditions '.repeat(100)}`;
    const many = ['a', 'b', 'c'].map((name) => part({ ecosystem: 'cargo', name, version: '1.0.0', licence: 'Apache-2.0', texts: [{ file: 'LICENSE-APACHE', text: long }] }));
    const text = render(many);
    expect(text.split('Version 2.0, January 2004').length - 1, 'the text is printed once').toBe(1);
    expect(text).toContain('The licence text is the same as the one printed under cargo: a 1.0.0.');
    expect(problems(many, text)).toEqual([]);
  });

  it('fails when a shipped component has no entry, a transitive one as much as a direct one', () => {
    const text = render(fixture().filter((c) => c.name !== 'selectors'));
    expect(problems(fixture(), text)).toEqual(['cargo: selectors 0.26.0 has no notice']);
  });

  it('fails when a notice is for another version than the one shipped', () => {
    const text = render(fixture().map((c) => (c.name === 'svelte' ? { ...c, version: '5.0.0' } : c)));
    expect(problems(fixture(), text)).toEqual(['npm: svelte 5.57.1 has no notice']);
  });

  it('fails a licence it cannot classify, with a message that names the component and why', () => {
    const odd = [...fixture(), part({ name: 'odd', version: '2.0.0', licence: 'SEE LICENSE IN LICENSE.md' }), part({ name: 'copyleft', version: '1.0.0', licence: 'GPL-3.0-only' }), part({ name: 'bare', version: '1.0.0', licence: null })];
    expect(problems(odd, render(odd))).toEqual([
      'npm: odd 2.0.0 has a licence this project cannot classify: SEE LICENSE IN LICENSE.md is not a licence this project has accepted',
      'npm: copyleft 1.0.0 has a licence this project cannot classify: GPL-3.0-only is not a licence this project has accepted',
      'npm: bare 1.0.0 has a licence this project cannot classify: no licence is declared',
    ]);
  });

  it('fails a component that has no licence text at all, rather than printing an empty entry', () => {
    const bare = [part({ name: 'no-file', version: '1.0.0', texts: [] })];
    expect(problems(bare, render(bare))).toEqual(['npm: no-file 1.0.0 has no licence text (no licence file in the package, no canonical text for MIT, and no entry in scripts/licence-exceptions/exceptions.json)']);
  });

  it('fails when Fathom\'s own MIT text is missing, or the entry for a component is only a header', () => {
    expect(problems(fixture(), render().replace('Copyright (c) 2026 The Fathom contributors', ''))).toEqual(["the notices do not carry Fathom's own licence text"]);
    const hollow = render().replace(/(=== npm: left-pad 1\.3\.0[^\n]*===\n)[\s\S]*?(\n=== )/, '$1$2');
    expect(problems(fixture(), hollow)).toEqual(['npm: left-pad 1.3.0 has an empty notice']);
  });

  it('fails a notice for a licence other than the one declared', () => {
    const text = render().replace('npm: svelte 5.57.1 (MIT)', 'npm: svelte 5.57.1 (ISC)');
    expect(problems(fixture(), text)).toEqual(['npm: svelte 5.57.1 has no notice']);
  });
});

describe('checkNotices on a package directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'notices-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const make = (name: string, target: 'web' | 'android' | 'desktop', components: Component[], notices: string | null, own: string | null = MIT_TEXT): string => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.fathom-build.json'), JSON.stringify({ target, testSigner: false, signerRelays: ['wss://a.example'] }));
    writeFileSync(join(dir, 'third-party-notices.json'), JSON.stringify({ components }));
    if (notices !== null) writeFileSync(join(dir, 'third-party-notices.txt'), notices);
    if (own !== null) writeFileSync(join(dir, 'LICENSE'), own);
    return dir;
  };
  const canon = { 'Apache-2.0': 'Apache License\nVersion 2.0, January 2004\n' };
  const web = [part(), part({ name: 'svelte', version: '5.57.1' })];
  const withNative = (ecosystem: 'cargo' | 'gradle'): Component[] => [...web, part({ ecosystem, name: 'native-thing', version: '1.0.0', licence: 'MIT' })];

  it('passes a web package whose notices cover its closure', () => {
    const dir = make('web-ok', 'web', web, renderNotices(web, MIT_TEXT, canon));
    expect(checkNotices(dir, canon, [])).toEqual({ ok: true, message: expect.stringContaining('2 components') });
  });
  it('fails a package with no notices file, no MIT text, or no closure record', () => {
    expect(checkNotices(make('no-notices', 'web', web, null), canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('third-party-notices.txt') });
    expect(checkNotices(make('no-licence', 'web', web, renderNotices(web, MIT_TEXT, canon), null), canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('LICENSE') });
    const dir = make('no-closure', 'web', web, renderNotices(web, MIT_TEXT, canon));
    rmSync(join(dir, 'third-party-notices.json'));
    expect(checkNotices(dir, canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('third-party-notices.json') });
  });
  it('fails a notices file that leaves out a shipped component (the positive control: the closure is read, not the list of direct dependencies)', () => {
    const dir = make('missing', 'web', web, renderNotices(web.slice(0, 1), MIT_TEXT, canon));
    expect(checkNotices(dir, canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('npm: svelte 5.57.1 has no notice') });
  });
  it('fails a component with a licence it cannot classify, naming it', () => {
    const odd = [...web, part({ name: 'odd', version: '2.0.0', licence: 'GPL-3.0-only' })];
    const result = checkNotices(make('unknown', 'web', odd, renderNotices(odd, MIT_TEXT, canon)), canon, []);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('npm: odd 2.0.0 has a licence this project cannot classify') });
  });
  it('fails a native closure that names a network client or a telemetry SDK (14 §10: none in what ships)', () => {
    const closure = [...web, part({ ecosystem: 'gradle', name: 'com.squareup.okhttp3:okhttp', version: '4.12.0', licence: 'Apache-2.0', texts: [] })];
    expect(checkNotices(make('android-okhttp', 'android', closure, renderNotices(closure, MIT_TEXT, canon)), canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('gradle: com.squareup.okhttp3:okhttp 4.12.0 is a network client') });
  });
  it('requires the Gradle closure in an Android package and the Cargo closure in a desktop one', () => {
    expect(checkNotices(make('android-js-only', 'android', web, renderNotices(web, MIT_TEXT, canon)), canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('no Gradle components') });
    expect(checkNotices(make('desktop-js-only', 'desktop', web, renderNotices(web, MIT_TEXT, canon)), canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('no Cargo components') });
    expect(checkNotices(make('android-ok', 'android', withNative('gradle'), renderNotices(withNative('gradle'), MIT_TEXT, canon)), canon, []).ok).toBe(true);
    expect(checkNotices(make('desktop-ok', 'desktop', withNative('cargo'), renderNotices(withNative('cargo'), MIT_TEXT, canon)), canon, []).ok).toBe(true);
    expect(checkNotices(make('web-with-native', 'web', withNative('cargo'), renderNotices(withNative('cargo'), MIT_TEXT, canon)), canon, [])).toMatchObject({ ok: false, message: expect.stringContaining('Cargo components in a web package') });
  });
});

// A shipped package with no licence file takes the standard text of the licence its metadata names, but only if it is in the reviewed exceptions file (scripts/licence-exceptions/exceptions.json): any other case still fails.
describe('licence exceptions', () => {
  const MIT_BODY = 'MIT License\n\nCopyright (c) A. Author\n\nPermission is hereby granted, free of charge.\n';
  const exc = (over: Partial<LicenceException> = {}): LicenceException => ({ ecosystem: 'cargo', name: 'bare-crate', version: '1.2.3', licence: 'MIT', reason: 'ships no licence file; text with the holder from its authors', text: MIT_BODY, ...over });
  const web = [part(), part({ name: 'svelte', version: '5.57.1' })];
  const bare = (over: Partial<Component> = {}): Component => part({ ecosystem: 'cargo', name: 'bare-crate', version: '1.2.3', licence: 'MIT', texts: [], ...over });
  const canon = { 'Apache-2.0': 'Apache License\nVersion 2.0, January 2004\n' };
  const render = (components: Component[], exceptions: LicenceException[]): string => renderNotices(components, MIT_TEXT, canon, exceptions);
  const problems = (components: Component[], text: string, exceptions: LicenceException[]): string[] => noticeProblems(components, text, MIT_TEXT, canon, exceptions);

  it('still fails a package with no licence file that is not listed, although the repository holds the same licence text for another package', () => {
    const closure = [bare(), bare({ name: 'other-crate' })];
    const listed = [exc()];
    const text = render(closure, listed);
    expect(problems(closure, text, listed)).toEqual(['cargo: other-crate 1.2.3 has no licence text (no licence file in the package, no canonical text for MIT, and no entry in scripts/licence-exceptions/exceptions.json)']);
  });

  it('gives a listed package the standard text, with the reason in its entry, and passes', () => {
    const closure = [part(), bare()];
    const text = render(closure, [exc()]);
    expect(text).toContain('=== cargo: bare-crate 1.2.3 (MIT) ===');
    expect(text).toContain('Copyright (c) A. Author');
    expect(text).toContain('ships no licence file; text with the holder from its authors');
    expect(problems(closure, text, [exc()])).toEqual([]);
  });

  it('takes the licence the exception names for a package that declares none, and for one that declares a choice', () => {
    const none = bare({ ecosystem: 'gradle', name: 'g:lf', version: '1.0', licence: null });
    const choice = bare({ name: 'dual', licence: 'Apache-2.0 OR MIT' });
    const listed = [exc({ ecosystem: 'gradle', name: 'g:lf', version: '1.0', licence: 'Apache-2.0', text: canon['Apache-2.0'] }), exc({ name: 'dual', licence: 'MIT' })];
    const text = render([none, choice], listed);
    expect(text).toContain('=== gradle: g:lf 1.0 (Apache-2.0) ===');
    expect(text).toContain('=== cargo: dual 1.2.3 (MIT) ===');
    expect(problems([none, choice], text, listed)).toEqual([]);
    expect(problems([none], render([none], []), [])).toEqual(['gradle: g:lf 1.0 has a licence this project cannot classify: no licence is declared']);
  });

  it('does not apply to another version of the package, and says the listed version is gone', () => {
    const next = bare({ version: '1.2.4' });
    const text = render([next], [exc()]);
    expect(problems([next], text, [exc()])).toEqual(['cargo: bare-crate 1.2.4 has no licence text (no licence file in the package, no canonical text for MIT, and no entry in scripts/licence-exceptions/exceptions.json)']);
    expect(exceptionProblems([next], [exc()], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 is for a version the closure no longer has (it has 1.2.4): review the new version, then update or remove the exception']);
  });

  it('fails an exception for a package no longer in the closure', () => {
    expect(exceptionProblems([part({ ecosystem: 'cargo', name: 'x', version: '1.0.0' })], [exc()], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 is for a package that is not in the closure: remove it']);
    expect(exceptionProblems([bare()], [exc()], ['cargo'], 'linux')).toEqual([]);
  });

  it('checks only the exceptions of the ecosystems the package ships, and those for other platforms only on them', () => {
    expect(exceptionProblems(web, [exc()], [], 'linux')).toEqual([]);
    expect(exceptionProblems([part()], [exc({ platforms: ['linux'] })], ['cargo'], 'win32')).toEqual([]);
    expect(exceptionProblems([part()], [exc({ platforms: ['linux'] })], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 is for a package that is not in the closure: remove it']);
  });

  it('fails an exception for a package that now ships its own licence text', () => {
    const shipped = bare({ texts: [{ file: 'LICENSE', text: MIT_BODY }] });
    expect(exceptionProblems([shipped], [exc()], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 is no longer needed: the package ships its own licence text (remove the exception)']);
  });

  it('fails an exception whose licence is not among the ones the package declares, or is not accepted, or has no reason or text', () => {
    expect(exceptionProblems([bare({ licence: 'ISC' })], [exc()], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 names MIT, but the package declares ISC']);
    expect(exceptionProblems([bare()], [exc({ licence: 'GPL-3.0-only' })], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 names GPL-3.0-only, which is not a licence this project has accepted']);
    expect(exceptionProblems([bare()], [exc({ reason: ' ' })], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 states no reason']);
    expect(exceptionProblems([bare()], [exc({ text: '' })], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3 has no licence text']);
    expect(exceptionProblems([bare()], [exc({ loadProblem: 'MIT.txt is missing' })], ['cargo'], 'linux')).toEqual(['licence exception for cargo: bare-crate 1.2.3: MIT.txt is missing']);
  });

  it('applies an exception to the shipped component only when the package has no text of its own', () => {
    const shipped = bare({ texts: [{ file: 'LICENSE', text: MIT_BODY }] });
    expect(applyExceptions([shipped], [exc({ text: 'other' })])[0]?.texts).toEqual(shipped.texts);
  });

  it('fails a desktop package build check on an exception for a crate that left the closure, and passes once it is removed', () => {
    const root = mkdtempSync(join(tmpdir(), 'notices-exc-'));
    try {
      const dir = join(root, 'desktop');
      mkdirSync(dir, { recursive: true });
      const closure = [...web, bare()];
      writeFileSync(join(dir, '.fathom-build.json'), JSON.stringify({ target: 'desktop', testSigner: false, signerRelays: ['wss://a.example'] }));
      writeFileSync(join(dir, 'third-party-notices.json'), JSON.stringify({ components: closure }));
      writeFileSync(join(dir, 'third-party-notices.txt'), render(closure, [exc()]));
      writeFileSync(join(dir, 'LICENSE'), MIT_TEXT);
      expect(checkNotices(dir, canon, [exc()], 'linux').ok).toBe(true);
      expect(checkNotices(dir, canon, [exc(), exc({ name: 'gone-crate' })], 'linux')).toMatchObject({ ok: false, message: expect.stringContaining('cargo: gone-crate 1.2.3 is for a package that is not in the closure') });
      // Notices written without the exception (an older run, or the entry was not there then) carry no text for the crate.
      writeFileSync(join(dir, 'third-party-notices.txt'), render(closure, []));
      expect(checkNotices(dir, canon, [exc()], 'linux')).toMatchObject({ ok: false, message: expect.stringContaining('cargo: bare-crate 1.2.3 has no licence text') });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// The review of 4 November: the fallback text is for Gradle POMs only, an npm exception is checked like the others, a NOTICE file is not a licence, and a mistyped entry fails.
describe('licence exceptions, the review findings', () => {
  const APACHE = 'Apache License\nVersion 2.0, January 2004\n';
  const canon = { 'Apache-2.0': APACHE };
  const web = [part()];
  const noFile = (over: Partial<Component> = {}): Component => part({ name: 'bare-pkg', version: '1.0.0', licence: 'Apache-2.0', texts: [], ...over });
  const exc = (over: Partial<LicenceException> = {}): LicenceException => ({ ecosystem: 'npm', name: 'bare-pkg', version: '1.0.0', licence: 'MIT', reason: 'a reviewed reason that is long enough', text: 'MIT License\n\nCopyright (c) A\n\nPermission is hereby granted.\n', ...over });

  it('gives the standard Apache-2.0 text to a Gradle package only, never to an npm or Cargo package with no file', () => {
    for (const ecosystem of ['npm', 'cargo'] as const) {
      const c = [noFile({ ecosystem })];
      expect(noticeProblems(c, renderNotices(c, MIT_TEXT, canon), MIT_TEXT, canon), ecosystem).toEqual([`${ecosystem}: bare-pkg 1.0.0 has no licence text (no licence file in the package, no canonical text for Apache-2.0, and no entry in scripts/licence-exceptions/exceptions.json)`]);
    }
    const g = [noFile({ ecosystem: 'gradle', name: 'g:a' })];
    expect(noticeProblems(g, renderNotices(g, MIT_TEXT, canon), MIT_TEXT, canon)).toEqual([]);
  });

  it('checks an npm exception like any other: a reason, the licence the package declares, being in the closure, and a text', () => {
    const closure = [noFile({ licence: 'GPL-3.0-only' })];
    expect(exceptionProblems(closure, [exc({ reason: '' })], ['npm'], 'linux')).toEqual(['licence exception for npm: bare-pkg 1.0.0 states no reason', 'licence exception for npm: bare-pkg 1.0.0 names MIT, but the package declares GPL-3.0-only']);
    expect(exceptionProblems([part()], [exc()], ['npm'], 'linux')).toEqual(['licence exception for npm: bare-pkg 1.0.0 is for a package that is not in the closure: remove it']);
    expect(exceptionProblems([noFile({ licence: 'MIT' })], [exc()], ['npm'], 'linux')).toEqual([]);
  });

  it('holds an npm exception against a web package\'s closure in the build check', () => {
    const root = mkdtempSync(join(tmpdir(), 'notices-npm-exc-'));
    try {
      const dir = join(root, 'web'); mkdirSync(dir, { recursive: true });
      const closure = [part(), noFile({ licence: 'GPL-3.0-only' })];
      writeFileSync(join(dir, '.fathom-build.json'), JSON.stringify({ target: 'web', testSigner: false, signerRelays: ['wss://a.example'] }));
      writeFileSync(join(dir, 'third-party-notices.json'), JSON.stringify({ components: closure }));
      writeFileSync(join(dir, 'third-party-notices.txt'), renderNotices(closure, MIT_TEXT, canon, [exc({ reason: '' })]));
      writeFileSync(join(dir, 'LICENSE'), MIT_TEXT);
      const result = checkNotices(dir, canon, [exc({ reason: '' })], 'linux');
      expect(result.ok).toBe(false);
      expect(result.message).toContain('licence exception for npm: bare-pkg 1.0.0 states no reason');
      expect(result.message).toContain('names MIT, but the package declares GPL-3.0-only');
      expect(checkNotices(dir, canon, [exc({ ecosystem: 'npm', name: 'gone' })], 'linux').message).toContain('npm: gone 1.0.0 is for a package that is not in the closure');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reads a malformed entry whatever the package, so a mistake cannot hide in an ecosystem that is not checked here', () => {
    expect(exceptionProblems(web, [exc({ ecosystem: 'cargo', reason: '' })], ['npm'], 'linux')).toEqual(['licence exception for cargo: bare-pkg 1.0.0 states no reason']);
  });

  it('fails a mistyped ecosystem or platform, and a field the loader does not know', () => {
    expect(exceptionProblems(web, [exc({ platforms: ['Linux'] })], ['npm'], 'linux')).toEqual(['licence exception for npm: bare-pkg 1.0.0 names the platform "Linux", which is not a Node platform name (linux, darwin, win32, ...)']);
    expect(exceptionProblems(web, [exc({ ecosystem: 'crates' as never })], ['npm'], 'linux')).toEqual(['licence exception for crates: bare-pkg 1.0.0 names an ecosystem that is not npm, cargo or gradle']);
    const root = mkdtempSync(join(tmpdir(), 'exc-load-'));
    try {
      writeFileSync(join(root, 'MIT.txt'), 'MIT License\n\n{{copyright}}\n');
      const file = join(root, 'exceptions.json');
      writeFileSync(file, JSON.stringify({ exceptions: [{ ecosystem: 'npm', name: 'a', version: '1', licence: 'MIT', text: 'MIT.txt', copyright: 'Copyright (c) A', reason: 'a reviewed reason', platfroms: ['linux'] }] }));
      expect(loadExceptions(file)[0]?.loadProblem).toBe('the field "platfroms" is not one this file uses');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('does not take a NOTICE file for a licence text: a package with only a NOTICE fails unless it is an exception', () => {
    const only = [noFile({ licence: 'MIT', texts: [{ file: 'NOTICE', text: 'Some notice\n' }] })];
    expect(noticeProblems(only, renderNotices(only, MIT_TEXT, canon), MIT_TEXT, canon)).toEqual(['npm: bare-pkg 1.0.0 has no licence text (no licence file in the package, no canonical text for MIT, and no entry in scripts/licence-exceptions/exceptions.json)']);
    expect(exceptionProblems(only, [exc()], ['npm'], 'linux')).toEqual([]);
    const text = renderNotices(only, MIT_TEXT, canon, [exc()]);
    expect(text).toContain('Some notice');
    expect(text).toContain('Permission is hereby granted.');
    expect(noticeProblems(only, text, MIT_TEXT, canon, [exc()])).toEqual([]);
  });

  it('says the notices carry the licence text a package ships or, where it ships none, the standard text of its licence', () => {
    expect(renderNotices([part()], MIT_TEXT, canon)).toMatch(/Each entry is the licence text the component carries or, for the few that carry none, the standard text of its licence, marked as such\./);
  });
});
