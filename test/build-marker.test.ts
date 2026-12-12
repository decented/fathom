import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildMarker, joinTraceOn, MARKER_FILE, testSignerOn, writeBuildMarker } from '../scripts/build-marker.mjs';
import { SHIPPED_SIGNER_RELAYS } from '../scripts/signer-relays.mjs';

const COMMIT = 'ab'.repeat(20);

describe('build marker', () => {
  it('names the target, and the test signer only for exactly 1', () => {
    expect(buildMarker({})).toEqual({ target: 'web', testSigner: false, joinTrace: false, signerRelays: SHIPPED_SIGNER_RELAYS });
    expect(buildMarker({ VITE_FATHOM_TARGET: 'desktop' })).toEqual({ target: 'desktop', testSigner: false, joinTrace: false, signerRelays: SHIPPED_SIGNER_RELAYS });
    expect(buildMarker({ VITE_FATHOM_TARGET: 'android', VITE_FATHOM_TEST_SIGNER: '1' })).toEqual({ target: 'android', testSigner: true, joinTrace: false, signerRelays: SHIPPED_SIGNER_RELAYS });
    for (const v of ['0', 'false', '', 'true', '2']) expect(testSignerOn({ VITE_FATHOM_TEST_SIGNER: v })).toBe(false);
  });
  it('records the Join diagnostics, on only for exactly 1 (review R10-05)', () => {
    expect(buildMarker({ VITE_FATHOM_JOIN_TRACE: '1' }).joinTrace).toBe(true);
    for (const v of ['0', 'false', '', 'true', '2', undefined]) expect(joinTraceOn({ VITE_FATHOM_JOIN_TRACE: v })).toBe(false);
  });
  it('records the signer relays the build was made with, so a later check does not depend on the shell it runs in', () => {
    expect(buildMarker({ VITE_FATHOM_SIGNER_RELAYS: 'wss://One.example, wss://two.example:8443' }).signerRelays).toEqual(['wss://one.example', 'wss://two.example:8443']);
    expect(() => buildMarker({ VITE_FATHOM_SIGNER_RELAYS: ',' })).toThrow(/names no relay/);
  });
  it('refuses a misspelt target instead of writing a marker for it', () => {
    expect(() => buildMarker({ VITE_FATHOM_TARGET: 'Desktop' })).toThrow(/web, android, desktop/);
  });
  it('writes one JSON line to the marker file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fathom-marker-'));
    try {
      writeBuildMarker(dir, { VITE_FATHOM_TARGET: 'desktop', FATHOM_SOURCE_COMMIT: COMMIT });
      expect(JSON.parse(readFileSync(join(dir, MARKER_FILE), 'utf8'))).toEqual({ target: 'desktop', testSigner: false, joinTrace: false, signerRelays: SHIPPED_SIGNER_RELAYS, commit: COMMIT });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
