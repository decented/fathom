import { dbName } from '../../core/store/store';
import { createV1 } from './idb-store';
import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, isSealedMetaName } from '../../core/keys/meta-seal';
import { DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS } from '../../core/sync/device-setup-metadata';
import { wireBytes } from '../../core/sync/record-wrap';

/** Opaque initial target image only. Its owner validates complete decrypted linkage before claim. */
export type DeviceSetupStoreSeed = Readonly<Record<string, string>>;
function captureSeed(input: DeviceSetupStoreSeed | undefined): Readonly<Record<string, string>> | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || Object.getOwnPropertySymbols(input).length) throw new TypeError('Invalid device setup seed');
  const seed: Record<string, string> = Object.create(null); let count = 0, bytes = 0;
  for (const name in input) {
    if (!Object.hasOwn(input, name)) continue;
    if (++count > 32 || name.length > 256) throw new TypeError('Device setup seed too large');
    const property = Object.getOwnPropertyDescriptor(input, name);
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string' || property.value.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS
      || !name.startsWith(DEVICE_SETUP_META_PREFIX) || !isSealedMetaName(name) || !property.value.startsWith('m1:')) throw new TypeError('Invalid device setup seed');
    bytes += wireBytes(name) + wireBytes(property.value);
    if (bytes > 2 * 1024 * 1024) throw new TypeError('Device setup seed too large');
    seed[name] = property.value;
  }
  if (!Object.hasOwn(seed, DEVICE_SETUP_INDEX_META_NAME)) throw new TypeError('Device setup seed has no index');
  return Object.freeze(seed);
}

export class DeviceSetupStoreCollision extends Error {
  constructor() { super('Device setup store namespace already exists'); this.name = 'DeviceSetupStoreCollision'; }
}
function nameOf(device: string): string {
  if (typeof device !== 'string' || !/^[0-9a-f]{64}$/.test(device)) throw new TypeError('Device setup requires a full device key');
  return dbName(device);
}
/** Point-in-time absence only. No schema migration, deletion, key creation or ownership grant.
 * The caller must await this actual native request inside its physical attempt scope. */
export function probeDeviceSetupStore(factory: IDBFactory, device: string): Promise<'absent' | 'present'> {
  const name = nameOf(device);
  return new Promise((resolve, reject) => {
    // Omitting version avoids versionchange notifications to any collided older/newer DB.
    const request = factory.open(name); let abortedNew = false, temporary: IDBDatabase | null = null, failed = false, failure: unknown;
    request.onupgradeneeded = event => {
      temporary = request.result;
      try {
        if (event.oldVersion !== 0 || !request.transaction) throw new Error('Invalid namespace probe');
        request.transaction.abort(); abortedNew = true;
      } catch (error) { failed = true; failure = error; try { request.transaction?.abort(); } catch { /* await actual request settlement */ } }
    };
    request.onerror = () => {
      temporary?.close();
      if (failed) reject(failure);
      else if (abortedNew && request.error?.name === 'AbortError') resolve('absent');
      else reject(request.error ?? new Error('Device setup namespace probe failed'));
    };
    request.onsuccess = () => { request.result.close(); if (failed) reject(failure); else resolve('present'); };
    // A blocked request is still physically pending, never proof of absence.
  });
}
/** Atomically claim only a wholly absent native namespace, retaining the actual connection.
 * This returns canonical v1, not an ordinary Store. The owner must latch creation, then close
 * and migrate ONLY this owned database through openIdbStore under its retained writer lease.
 * A supplied bounded setup-only image is seeded in that SAME upgrade transaction.
 * Existing databases (any version) are opened without upgrade, closed and refused untouched. */
export function claimDeviceSetupStore(factory: IDBFactory, device: string, initial?: DeviceSetupStoreSeed): Promise<IDBDatabase> {
  const name = nameOf(device), seed = captureSeed(initial);
  return new Promise((resolve, reject) => {
    const request = factory.open(name); let created = false, failed = false, failure: unknown;
    request.onupgradeneeded = event => {
      const tx = request.transaction;
      try {
        if (event.oldVersion !== 0 || !tx) throw new DeviceSetupStoreCollision();
        createV1(request.result);
        if (seed) { const meta = tx.objectStore('meta'); for (const [key, value] of Object.entries(seed)) meta.add(value, key); }
        created = true;
      } catch (error) { failed = true; failure = error; try { tx?.abort(); } catch { /* actual request still owns settlement */ } }
    };
    request.onerror = () => reject(failed ? failure : request.error ?? new Error('Device setup namespace claim failed'));
    request.onsuccess = () => {
      if (failed || !created) { request.result.close(); reject(failed ? failure : new DeviceSetupStoreCollision()); return; }
      // Native success follows durable upgrade completion. Expose the actual owned handle
      // before any caller cancellation/current check; only this owner may later clean it up.
      resolve(request.result);
    };
  });
}
