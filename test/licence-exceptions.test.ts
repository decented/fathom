import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCEPTED_LICENCES, applyExceptions, classifyLicence, exceptionProblems, loadExceptions, renderNotices } from '../scripts/notices.mjs';

// The reviewed exceptions file (scripts/licence-exceptions/exceptions.json): the packages that ship no licence file and take the standard text of the licence their metadata names. The owner's ruling, 4 November: these
// six, pinned to the version; and on 17 December the three Windows-only webview2-com crates, which declare MIT and name no authors. This reads the real file and the real texts, so a changed list or a mangled text fails here as well as at build time.
const RULED = [
  'cargo: alloc-stdlib 0.3.0 BSD-3-Clause',
  'cargo: dlopen2 0.8.2 MIT',
  'cargo: dlopen2_derive 0.4.3 MIT',
  'cargo: libappindicator-sys 0.9.0 Apache-2.0',
  'cargo: selectors 0.38.0 MPL-2.0',
  'gradle: com.google.guava:listenablefuture 1.0 Apache-2.0',
  'cargo: webview2-com 0.39.1 MIT',
  'cargo: webview2-com-macros 0.8.1 MIT',
  'cargo: webview2-com-sys 0.39.1 MIT',
];
const PHRASE: Record<string, string> = {
  'Apache-2.0': 'Apache License\n                        Version 2.0, January 2004',
  'BSD-3-Clause': 'Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:',
  MIT: 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software")',
  'MPL-2.0': 'Mozilla Public License Version 2.0\n==================================',
};
const exceptions = loadExceptions();

describe('the reviewed licence exceptions', () => {
  it('are exactly the nine the owner ruled on, each pinned to a version', () => {
    expect(exceptions.map((e) => `${e.ecosystem}: ${e.name} ${e.version} ${e.licence}`).sort()).toEqual([...RULED].sort());
  });

  it('each name an accepted licence, give a reason, and load a real standard text', () => {
    for (const e of exceptions) {
      const id = `${e.name} ${e.version}`;
      expect(e.loadProblem, id).toBeUndefined();
      expect(ACCEPTED_LICENCES.has(e.licence), id).toBe(true);
      expect(e.reason.trim().length, id).toBeGreaterThan(20);
      expect(e.text.replace(/\s+/g, ' '), id).toContain((PHRASE[e.licence] ?? '#').replace(/\s+/g, ' '));
      expect(e.text, id).not.toContain('{{');
    }
  });

  it('put a copyright line from the package metadata in the MIT and BSD-3-Clause texts, and none in the others', () => {
    for (const e of exceptions) {
      const line = /^Copyright \(c\) .+$/m.exec(e.text)?.[0];
      if (e.licence === 'MIT' || e.licence === 'BSD-3-Clause') expect(line, e.name).toMatch(/\S/);
      else expect(line, e.name).toBeUndefined();
    }
    const by = (name: string) => exceptions.find((e) => e.name === name)?.text ?? '';
    expect(by('alloc-stdlib')).toContain('Copyright (c) Daniel Reiter Horn');
    expect(by('dlopen2')).toContain('Copyright (c) Szymon Wieloch, Ahmed Masud, OpenByte');
    expect(by('dlopen2_derive')).toContain('Copyright (c) Szymon Wieloch, OpenByte');
    expect(by('dlopen2')).not.toMatch(/@|\b(19|20)\d\d\b/);
  });

  it('name the choice for the dual-licensed crate and why', () => {
    const e = exceptions.find((x) => x.name === 'libappindicator-sys');
    expect(e?.licence).toBe('Apache-2.0');
    expect(e?.reason).toMatch(/Apache-2\.0 OR MIT/);
  });

  it('pin the Cargo crates to the versions in src-tauri/Cargo.lock, so the list cannot rot', () => {
    const lock = readFileSync(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');
    for (const e of exceptions.filter((x) => x.ecosystem === 'cargo')) expect(lock, e.name).toContain(`name = "${e.name}"\nversion = "${e.version}"\n`);
  });

  it('the three crates only the Linux closure has say so, and the check accepts their absence elsewhere', () => {
    const linuxOnly = exceptions.filter((e) => e.platforms?.includes('linux')).map((e) => e.name).sort();
    expect(linuxOnly).toEqual(['dlopen2', 'dlopen2_derive', 'libappindicator-sys']);
    const closure = [{ ecosystem: 'cargo' as const, name: 'selectors', version: '0.38.0', licence: 'MPL-2.0', texts: [] }, { ecosystem: 'cargo' as const, name: 'alloc-stdlib', version: '0.3.0', licence: 'BSD-3-Clause', texts: [] }];
    expect(exceptionProblems(closure, exceptions, ['cargo'], 'darwin')).toEqual([]);
    expect(exceptionProblems(closure, exceptions, ['cargo'], 'linux').length).toBe(3);
  });

  it('render into the notices with the licence its metadata names', () => {
    const closure = [{ ecosystem: 'gradle' as const, name: 'com.google.guava:listenablefuture', version: '1.0', licence: null, texts: [] }];
    expect(applyExceptions(closure, exceptions)[0]).toMatchObject({ licence: 'Apache-2.0' });
    expect(classifyLicence('Apache-2.0').ok).toBe(true);
    const text = renderNotices(closure, 'MIT', {}, exceptions);
    expect(text).toContain('=== gradle: com.google.guava:listenablefuture 1.0 (Apache-2.0) ===');
    expect(text).toContain('Version 2.0, January 2004');
  });
});
