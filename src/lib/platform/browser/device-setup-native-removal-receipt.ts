import type { DeviceSetupGrace } from './device-setup-wrapping';
import { mutateNativeDeviceSetupKeys, type DeviceSetupNativeKeyExpectation } from './device-setup-native-key-proof';
export { DeviceSetupNativeKeyEraseHeld as DeviceSetupNativeRemovalReceiptHeld, DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from './device-setup-native-key-proof';
export type DeviceSetupNativeRemovalReceiptStatus = 'receipt-added' | 'receipt-present';

/** Private immutable receipt CAS, not receipt authentication. Caller retains actual
 * authenticated removal ownership, writers and existing native handle; check binds the
 * removing stamp/owner/versionchange through actual transaction AND crypto settlement.
 * expectedRows is the exact pre-receipt set, excluding the reserved receipt name. Supply
 * independently owned/authenticated already-sealed receipt ciphertext. Resume must retain
 * the original bytes; a fresh nonce cannot overwrite a stored receipt. The caller must
 * read back/decrypt/authenticate the actual committed receipt before Store replacement.
 * No stamp/wrapping/Store/registry mutation, ordinary adoption or ready grant. */
export async function addNativeDeviceSetupRemovalReceipt(args: {
  db: IDBDatabase; profile: string; rawKey: Uint8Array;
  expectedRows: readonly DeviceSetupNativeKeyExpectation[]; signal?: AbortSignal; receiptCipher: Uint8Array; grace?: DeviceSetupGrace;
  check(): void; known(status: DeviceSetupNativeRemovalReceiptStatus): void;
}): Promise<DeviceSetupNativeRemovalReceiptStatus> {
  const check = args.check; check.call(args);
  const status = await mutateNativeDeviceSetupKeys(args, () => check.call(args), 'receipt'); check.call(args); return status;
}
