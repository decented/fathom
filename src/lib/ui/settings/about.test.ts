import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SOURCE_LINK } from '../../../../scripts/signer-relays-check.mjs';
import { t } from '../t';
import { SOURCE_REPO } from './about';

// About's source link and package.json name the same address, and it is the one address on its host that the build check allows (scripts/signer-relays-check.mjs).
const pkg = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as {
  homepage?: string; repository?: { type?: string; url?: string }; bugs?: { url?: string };
};

describe('the source address', () => {
  it('is the one address on its host that the build check allows', () => {
    expect(SOURCE_REPO).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
    expect(SOURCE_REPO).toBe(SOURCE_LINK);
  });
  it('is the one package.json names as homepage, repository and issue tracker', () => {
    expect(pkg.homepage).toBe(SOURCE_REPO);
    expect(pkg.repository?.type).toBe('git');
    expect(pkg.repository?.url).toBe(`git+${SOURCE_REPO}.git`);
    expect(pkg.bugs?.url).toBe(`${SOURCE_REPO}/issues`);
  });
  it('does not promise the source later: the line for a build with no address says only that the build names none', () => {
    expect(t('about.source.none')).toBe('This build does not name where its source code is.');
    expect(t('about.source.none')).not.toMatch(/will be|once the project/i);
  });
});
