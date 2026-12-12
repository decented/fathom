import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCEPTED_LICENCES } from '../../../../scripts/notices.mjs';
import { DEPENDENCY_LICENCES, FATHOM_LICENCE, moreLicencesKey } from './licences';

// The licence list on About is exactly the app's runtime dependencies, each with the licence its own package.json declares. That every package a build really ships, not only these, has an accepted licence and a notice is
// no longer read from the dependencies' own dependency trees here: it is tested against the shipped closure (test/notices.test.ts, test/notices-build/build.spec.ts and `npm run check:notices`; spec 14 §10, 16 §27 "Notices").

const read = (name: string): { license?: string } =>
  JSON.parse(readFileSync(new URL(`../../../../node_modules/${name}/package.json`, import.meta.url), 'utf8'));
const own = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { license: string; dependencies: Record<string, string> };

describe('About licences', () => {
  it("lists Fathom's own licence as package.json declares it", () => {
    expect(FATHOM_LICENCE).toBe(own.license);
  });

  it('lists exactly the runtime dependencies, each with its package licence', () => {
    expect(DEPENDENCY_LICENCES.map((d) => d.name).sort()).toEqual(Object.keys(own.dependencies).sort());
    for (const d of DEPENDENCY_LICENCES) expect(read(d.name).license, d.name).toBe(d.licence);
  });
});

// What About says of the packages beyond the list. It is worded per package, because what each ships differs: the web and Android closures are permissive (MIT, Apache-2.0, Unlicense), and the desktop one also has
// MPL-2.0 crates (weak copyleft), so "all permissive" is untrue there. The accepted set is the evidence: the one accepted licence that is not permissive is MPL-2.0 (scripts/notices.mjs).
const catalogue = JSON.parse(readFileSync(new URL('../../../../messages/en-GB.json', import.meta.url), 'utf8')) as Record<string, string>;

describe('About, the packages beyond the list', () => {
  it('the desktop wording names MPL-2.0 and does not call every package permissive; the others still do', () => {
    expect(ACCEPTED_LICENCES.has('MPL-2.0')).toBe(true);
    const desktop = catalogue[moreLicencesKey('desktop')] ?? '';
    expect(desktop).toContain('MPL-2.0');
    expect(desktop).not.toMatch(/\ball\b[^.]*permissive/i);
    expect(desktop).toMatch(/notices/i);
    for (const target of ['web', 'android'] as const) {
      const text = catalogue[moreLicencesKey(target)] ?? '';
      expect(text, target).toMatch(/permissive/);
      expect(text, target).not.toContain('MPL');
    }
  });

  it('is one message per package kind, each in the catalogue', () => {
    expect(moreLicencesKey('web')).toBe(moreLicencesKey('android'));
    expect(moreLicencesKey('desktop')).not.toBe(moreLicencesKey('web'));
    for (const target of ['web', 'android', 'desktop'] as const) expect(catalogue[moreLicencesKey(target)], target).toMatch(/\S/);
  });
});
