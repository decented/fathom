import { describe, expect, it } from 'vitest';
import { buildId, sourceCommit } from '../scripts/build-identity.mjs';
import { buildMarker } from '../scripts/build-marker.mjs';
import { shownCommit } from '../src/lib/ui/settings/about';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

describe('build identity (reproducible builds)', () => {
  it('takes the commit from FATHOM_SOURCE_COMMIT when it is named, and refuses a malformed one', () => {
    expect(sourceCommit({ FATHOM_SOURCE_COMMIT: COMMIT })).toBe(COMMIT);
    expect(sourceCommit({ FATHOM_SOURCE_COMMIT: `${COMMIT}-dirty` })).toBe(`${COMMIT}-dirty`);
    for (const bad of ['abc', COMMIT.toUpperCase(), `${COMMIT}x`, 'HEAD']) expect(() => sourceCommit({ FATHOM_SOURCE_COMMIT: bad })).toThrow(/40-hex/);
  });
  it('derives the same id for the same commit and settings, whatever the time', () => {
    const marker = buildMarker({ VITE_FATHOM_TARGET: 'android' });
    expect(buildId(marker, COMMIT, () => 1)).toBe(buildId(marker, COMMIT, () => 2));
    expect(buildId(marker, COMMIT)).toMatch(/^[0-9a-f]{20}$/);
  });
  it('gives differently configured builds of one commit different ids', () => {
    const android = buildMarker({ VITE_FATHOM_TARGET: 'android' });
    expect(buildId(android, COMMIT)).not.toBe(buildId(buildMarker({ VITE_FATHOM_TARGET: 'web' }), COMMIT));
    expect(buildId(android, COMMIT)).not.toBe(buildId(buildMarker({ VITE_FATHOM_TARGET: 'android', VITE_FATHOM_SIGNER_RELAYS: 'wss://one.example' }), COMMIT));
    expect(buildId(android, COMMIT)).not.toBe(buildId(android, '1'.repeat(40)));
  });
  it('falls back to the build time for uncommitted work and for no commit, which are never reproducible', () => {
    const marker = buildMarker({});
    expect(buildId(marker, `${COMMIT}-dirty`, () => 1234)).toBe('1234');
    expect(buildId(marker, '', () => 5678)).toBe('5678');
  });
  it('shows twelve characters of the commit in About, and nothing for an unknown one', () => {
    expect(shownCommit(COMMIT)).toBe('0123456789ab');
    expect(shownCommit(`${COMMIT}-dirty`)).toBe('0123456789ab-dirty');
    expect(shownCommit('')).toBeNull();
    expect(shownCommit('not-a-commit')).toBeNull();
  });
});
