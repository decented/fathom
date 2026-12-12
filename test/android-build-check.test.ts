import { describe, expect, it } from 'vitest';
import { androidBuildChecks } from '../scripts/android-build-check.mjs';
import { assertReleasable, releaseBlockers } from '../scripts/build-marker.mjs';

// Review R10-01: `npm run build:android` runs the same gates as the other targets on the build it made, and refuses a test-signer build unless the caller says it is a test build.
describe('android build check', () => {
  const normal = { target: 'android', testSigner: false, joinTrace: false, signerRelays: ['wss://a.example'] };
  it('runs the bundle check, the size budget, the page policy and the signer relays on a build that may be released', () => {
    expect(androidBuildChecks(normal, {})).toEqual([['scripts/check-bundle.mjs'], ['scripts/size.mjs'], ['scripts/csp.mjs'], ['scripts/signer-relays-check.mjs']]);
    // A stray FATHOM_TEST_BUILD changes nothing for a build without the test signer.
    expect(androidBuildChecks(normal, { FATHOM_TEST_BUILD: '1' })).toEqual(androidBuildChecks(normal, {}));
  });
  it('refuses a test-signer build unless FATHOM_TEST_BUILD is exactly 1, and then expects the fake signer to be there', () => {
    const fixture = { ...normal, testSigner: true };
    for (const env of [{}, { FATHOM_TEST_BUILD: '' }, { FATHOM_TEST_BUILD: 'true' }, { FATHOM_TEST_BUILD: '0' }]) expect(() => androidBuildChecks(fixture, env)).toThrow(/test signer.*FATHOM_TEST_BUILD=1/);
    expect(androidBuildChecks(fixture, { FATHOM_TEST_BUILD: '1' })).toEqual([['scripts/check-bundle.mjs', '--expect']]);
  });
  it('refuses a Join diagnostics build unless FATHOM_TEST_BUILD is exactly 1, and then runs the ordinary gates (review R10-05)', () => {
    const traced = { ...normal, joinTrace: true };
    expect(() => androidBuildChecks(traced, {})).toThrow(/Join diagnostics.*FATHOM_TEST_BUILD=1/);
    expect(androidBuildChecks(traced, { FATHOM_TEST_BUILD: '1' })).toEqual(androidBuildChecks(normal, {}));
  });
  it('refuses a missing marker, another target and a marker without a boolean testSigner and joinTrace', () => {
    expect(() => androidBuildChecks(null, {})).toThrow(/does not exist/);
    for (const target of ['web', 'desktop', undefined]) expect(() => androidBuildChecks({ ...normal, target }, { FATHOM_TEST_BUILD: '1' })).toThrow(/not android/);
    for (const testSigner of [undefined, 'false', 0]) expect(() => androidBuildChecks({ target: 'android', testSigner, joinTrace: false }, { FATHOM_TEST_BUILD: '1' })).toThrow(/boolean testSigner/);
    expect(() => androidBuildChecks({ target: 'android', testSigner: false }, { FATHOM_TEST_BUILD: '1' })).toThrow(/joinTrace/);
  });
});

describe('what no release may carry', () => {
  it('counts the test signer and the Join diagnostics unless the marker says exactly false', () => {
    expect(releaseBlockers({ testSigner: false, joinTrace: false })).toEqual([]);
    for (const marker of [{ testSigner: true, joinTrace: false }, { joinTrace: false }, { testSigner: 'false', joinTrace: false }]) expect(releaseBlockers(marker)).toEqual(['the test signer']);
    expect(releaseBlockers({ testSigner: false, joinTrace: true })).toEqual(['the Join diagnostics']);
    expect(releaseBlockers({ testSigner: false })).toEqual(['the Join diagnostics']);
    for (const marker of [{}, null]) expect(releaseBlockers(marker)).toEqual(['the test signer', 'the Join diagnostics']);
    expect(() => assertReleasable({ testSigner: false, joinTrace: false }, {})).not.toThrow();
    expect(() => assertReleasable({ testSigner: true }, {})).toThrow(/the test signer/);
    expect(() => assertReleasable({ testSigner: true }, { FATHOM_TEST_BUILD: '1' })).not.toThrow();
  });
});
