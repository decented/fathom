import type { DeviceSetupGrace } from './device-setup-wrapping';
import { mutateNativeDeviceSetupKeys, type DeviceSetupNativeKeyExpectation } from './device-setup-native-key-proof';
export { DeviceSetupNativeKeyEraseHeld, type DeviceSetupNativeKeyExpectation } from './device-setup-native-key-proof';

/** Private native boundary only. Caller retains actual profile/Store/state->I/O writers,
 * authenticates bootstrap, complete namespace, protected receipt and permanent Store shell,
 * and owns this existing native handle plus the internally retained raw profile key.
 * check binds the actual retained owner/stamp, not cancellation alone. Retain the native
 * handle and its versionchange guard through transaction AND crypto settlement. The exact
 * current ciphertext set is captured after receipt persistence/readback and includes its
 * ciphertext; the receipt's internal pre-receipt manifest is a different set. Same-raw
 * grace replacement is acceptable only when the authenticated receipt permits that semantic
 * identity rather than binding particular wrapping bytes. This supplies no authentication,
 * wrapping/stamp/registry mutation, ordinary adoption or already-gone recovery authority. */
export async function eraseNativeDeviceSetupKeys(args: {
  db: IDBDatabase; profile: string; rawKey: Uint8Array;
  expectedRows: readonly DeviceSetupNativeKeyExpectation[]; signal?: AbortSignal; grace?: DeviceSetupGrace; check(): void; known(): void;
}): Promise<void> {
  const check = args.check; check.call(args);
  await mutateNativeDeviceSetupKeys(args, () => check.call(args), 'erase'); check.call(args);
}
