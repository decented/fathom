import { fromHex, toHex } from '../../core/bytes';

/** The Android biometric port (docs/m5-android-biometrics.md, spec 15 §4). A copy of the profile key sealed by a second Keystore key that only a strong biometric
 * can use, kept in the image's `biometric.*` slots. The profile key crosses the bridge as a hex string for one call and only after a finger, the plain form the PIN
 * paths already hold it in. Capacitor's logging is `none`, so no call is logged. A string can't be zeroed; the byte buffers either side of it are. */
export interface BiometricWords { readonly title: string; readonly cancel: string }
/** `invalidated`: the copy named can never be opened again. `none-enrolled`: the hardware is there and nothing is set up on it. `no-hardware` covers Android below 9, which has no system prompt. */
export type BiometricStatus = 'ready' | 'invalidated' | 'none-enrolled' | 'no-hardware' | 'unavailable';
export interface AndroidBiometric {
  /** Prompts for nothing. `credentialId` is the copy to look at, if there is one. */
  status(args: { namespace: string; credentialId: string | null }): Promise<{ status: BiometricStatus }>;
  /** A new key, and the prompt. A resolved call means a finger was given: the native side then waits for `enrolFinish` holding its authorised cipher, and the profile key is not out until then. */
  enrolBegin(args: { namespace: string; words: BiometricWords }): Promise<void>;
  enrolFinish(args: { namespace: string; keyHex: string }): Promise<{ credentialId: string; encryptedKey: string }>;
  unwrap(args: { namespace: string; credentialId: string; encryptedKey: string; words: BiometricWords }): Promise<{ keyHex: string }>;
  /** Ends this namespace's prompt, or the enrolment waiting after one. Nothing to end is not an error. */
  cancel(args: { namespace: string }): Promise<void>;
  /** Deletes this namespace's biometric keys but `keep` and the key of an enrolment under way, whose commit decides for itself. Their copies must already be off the durable image. */
  forget(args: { namespace: string; keep: string | null }): Promise<void>;
}

/** Why an unlock by biometrics did not open: what the lock screen says, once (`takeBiometricStop`). `changed` also says the copy has gone. */
export type BiometricStop = 'cancelled' | 'lockout' | 'changed' | 'failed';

/** The native side's refusals. None of them is `KeyLost` or `Corrupt`, which carry the authority to destroy a profile: a biometric failure never speaks for the PIN or the image. */
export const BIOMETRIC_FAILURES = ['BiometricCancelled', 'BiometricLockout', 'BiometricInvalidated', 'BiometricNoneEnrolled', 'BiometricNoHardware', 'BiometricUnavailable', 'BiometricBusy', 'BiometricFailed'] as const;

export const CREDENTIAL_ID = /^[a-f0-9]{32}$/;
/** base64 of a 12-byte IV, the 32-byte key and a 16-byte tag. */
export const ENCRYPTED_KEY = /^[A-Za-z0-9+/]{80}$/;

const refused = (): Error => Object.assign(new Error('Biometric bridge value could not be read'), { name: 'BiometricFailed' });
/** The key's form on the bridge. The caller zeroes the bytes it passed. */
export const keyForBridge = (key: Uint8Array): string => toHex(key);
/** The key from the bridge, in a buffer that is the caller's to zero. Anything but a whole key is `BiometricFailed`, which speaks for the biometric step alone. */
export function keyFromBridge(text: unknown): Uint8Array {
  if (typeof text !== 'string' || !/^[0-9a-f]{64}$/.test(text)) throw refused();
  return fromHex(text, 32);
}
