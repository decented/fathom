import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { keyForBridge, keyFromBridge } from './biometric';

// The key's plain form on the bridge. BiometricEngineTest.kt holds the Kotlin half.
const key = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

describe('the key on the biometric bridge', () => {
  it('goes across as lowercase hex and comes back whole', () => {
    const text = keyForBridge(key);
    expect(text).toMatch(/^[0-9a-f]{64}$/);
    expect(keyFromBridge(text)).toEqual(key);
  });
  it.each([['too short', 'ab'], ['too long', 'ab'.repeat(33)], ['upper case', 'AB'.repeat(32)], ['not hex', 'zz'.repeat(32)], ['empty', ''], ['nothing', undefined], ['a number', 7]])('refuses %s, naming no key loss', (_name, text) => {
    expect(() => keyFromBridge(text)).toThrow(expect.objectContaining({ name: 'BiometricFailed' }));
  });
  it('rests on Capacitor logging nothing: the plain path has no sealing to hide a logged call', () => {
    const config = JSON.parse(readFileSync(new URL('../../../../capacitor.config.json', import.meta.url), 'utf8')) as { loggingBehavior: string; android: { loggingBehavior: string } };
    expect(config.loggingBehavior).toBe('none'); expect(config.android.loggingBehavior).toBe('none');
  });
});
