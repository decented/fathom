import { beforeEach, describe, expect, it, vi } from 'vitest';

// The door to the plugin: names on the bridge, and a refusal's code as an error's name.
const plugin: Record<string, ReturnType<typeof vi.fn>> = {};
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' }, registerPlugin: vi.fn(() => plugin) }));
const words = { title: "Confirm it's you", cancel: 'Cancel' };
const refused = (code: string) => Object.assign(new Error('Native wrapping operation could not complete'), { code });

describe('the FathomVault biometric door', async () => {
  const { androidKeyStoreFactory } = await import('./bridge');
  const { androidProfileKeyStore } = await import('./keystore');
  const { IDBFactory } = await import('fake-indexeddb');
  const { inProcessLocks } = await import('../../core/ports');
  beforeEach(() => {
    for (const name of ['load', 'commit', 'destroy', 'biometricStatus', 'biometricEnrolBegin', 'biometricEnrolFinish', 'biometricUnwrap', 'biometricCancel', 'biometricForget']) plugin[name] = vi.fn();
  });
  const store = () => androidKeyStoreFactory({ biometricWords: () => words })({ profileId: 'parent', idb: new IDBFactory(), locks: inProcessLocks() });
  const withCopy = { revision: 'a'.repeat(32), slots: { 'fathom-parent.method': 'pin', 'fathom-parent.biometric.credentialId': 'b'.repeat(32), 'fathom-parent.biometric.encryptedKey': 'c'.repeat(80) }, grace: null };

  it('a store made here has its biometric door', () => {
    expect(androidProfileKeyStore).toBeDefined();
    expect(store().biometricEnabled()).toBe(false);
  });

  it.each(['BiometricCancelled', 'BiometricLockout', 'BiometricFailed', 'BiometricBusy'])('a refusal coded %s is told as such, with the words on the bridge', async code => {
    plugin.load!.mockResolvedValue(withCopy); plugin.biometricUnwrap!.mockRejectedValue(refused(code));
    const s = store();
    expect(await s.unlockBiometric()).toBe(false);
    const args = plugin.biometricUnwrap!.mock.calls[0]![0];
    expect(args).toMatchObject({ namespace: 'fathom-parent', credentialId: 'b'.repeat(32), encryptedKey: 'c'.repeat(80), title: words.title, cancel: words.cancel });
    expect(s.takeBiometricStop()).toBe(code === 'BiometricCancelled' ? 'cancelled' : code === 'BiometricLockout' ? 'lockout' : 'failed');
  });

  it('an answer that is not a key reaches the PIN with the general words', async () => {
    plugin.load!.mockResolvedValue(withCopy); plugin.biometricUnwrap!.mockResolvedValue({ keyHex: 'not a key' });
    const s = store();
    expect(await s.unlockBiometric()).toBe(false);
    expect(s.takeBiometricStop()).toBe('failed');
    expect(Object.keys(plugin.biometricUnwrap!.mock.calls[0]![0]).sort()).toEqual(['cancel', 'credentialId', 'encryptedKey', 'namespace', 'title']);
  });

  it('a dead copy found by the plugin goes from the image and the key after it', async () => {
    plugin.load!.mockResolvedValue(withCopy); plugin.biometricUnwrap!.mockRejectedValue(refused('BiometricInvalidated'));
    plugin.commit!.mockResolvedValue({ revision: 'd'.repeat(32) }); plugin.biometricForget!.mockResolvedValue(undefined);
    const s = store();
    expect(await s.unlockBiometric()).toBe(false);
    expect(s.takeBiometricStop()).toBe('changed');
    expect(plugin.commit!.mock.calls[0]![0].slots).toEqual({ 'fathom-parent.method': 'pin' });
    expect(plugin.biometricForget!).toHaveBeenCalledWith({ namespace: 'fathom-parent', keep: null });
  });
});
