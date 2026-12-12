import { Capacitor, registerPlugin } from '@capacitor/core';
import { BIOMETRIC_FAILURES, type AndroidBiometric, type BiometricStatus, type BiometricWords } from './biometric';
import type { AndroidVault } from './vault';
import { androidProfileKeyStore } from './keystore';
import { androidDeviceSetupStrings } from './device-setup-wrapping';
import type { Locks } from '../../core/ports';

/** The plugin's biometric calls, as they are named on the bridge. */
interface BiometricCalls {
  biometricStatus(args: { namespace: string; credentialId: string | null }): Promise<{ status: BiometricStatus }>;
  biometricEnrolBegin(args: { namespace: string; title: string; cancel: string }): Promise<void>;
  biometricEnrolFinish(args: { namespace: string; keyHex: string }): Promise<{ credentialId: string; encryptedKey: string }>;
  biometricUnwrap(args: { namespace: string; credentialId: string; encryptedKey: string; title: string; cancel: string }): Promise<{ keyHex: string }>;
  biometricCancel(args: { namespace: string }): Promise<void>;
  biometricForget(args: { namespace: string; keep: string | null }): Promise<void>;
}

export function androidKeyStoreFactory(options: { biometricWords: () => BiometricWords }) {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') throw Object.assign(new Error('Android runtime required'), { name: 'NotSupported' });
  const native = registerPlugin<AndroidVault & BiometricCalls>('FathomVault');
  const invoke = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && ['Busy', 'Destroyed', 'Corrupt', 'KeyLost', 'StorageUncertain', 'NotSupported', 'InvalidInput', 'NativeFailure', ...BIOMETRIC_FAILURES].includes(error.code)) error.name = error.code;
      throw error;
    }
  };
  const vault: AndroidVault = {
    load: args => invoke(() => native.load(args)),
    commit: args => invoke(() => native.commit(args)),
    destroy: args => invoke(() => native.destroy(args)),
  };
  const biometric: AndroidBiometric = {
    status: args => invoke(() => native.biometricStatus(args)),
    enrolBegin: ({ namespace, words }) => invoke(() => native.biometricEnrolBegin({ namespace, title: words.title, cancel: words.cancel })),
    enrolFinish: args => invoke(() => native.biometricEnrolFinish(args)),
    unwrap: ({ words, ...args }) => invoke(() => native.biometricUnwrap({ ...args, title: words.title, cancel: words.cancel })),
    cancel: args => invoke(() => native.biometricCancel(args)),
    forget: args => invoke(() => native.biometricForget(args)),
  };
  const factory = (args: Omit<Parameters<typeof androidProfileKeyStore>[0], 'vault' | 'biometric' | 'biometricWords'>) => androidProfileKeyStore({ ...args, vault, biometric, biometricWords: options.biometricWords });
  // The strict device set-up proofs' `strings` port over the same vault (device-setup-wrapping.ts).
  return Object.assign(factory, { deviceSetupStrings: (locks: Locks) => androidDeviceSetupStrings({ vault, locks }) });
}
