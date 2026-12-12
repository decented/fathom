import type { Store } from '../../core/store/store';
import { claimDeviceSetupStore, type DeviceSetupStoreSeed } from './device-setup-fresh-store';
import { openIdbStore } from './idb-store';

/** Called under the target owner's actual native writer. No ordinary open fallback on collision. */
export async function claimDeviceSetupTargetStore(args: {
  factory: IDBFactory; device: string; meta: DeviceSetupStoreSeed; claimed(): void; check(): void;
}): Promise<Store> {
  const owned = await claimDeviceSetupStore(args.factory, args.device, args.meta);
  try {
    // Actual native success already made schema+seed durable. Latch before any guard.
    args.claimed(); args.check();
  } finally { owned.close(); }
  // No asynchronous import or caller callback between closing the positively owned v1
  // handle and dispatching ordinary migration of that namespace under the retained writer.
  return openIdbStore({ factory: args.factory, devicePubkey: args.device });
}
