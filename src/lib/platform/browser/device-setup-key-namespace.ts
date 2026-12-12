import { GRACE_STORE, KEYS_DB, VALUES_STORE } from './keystore-storage';

export interface NamespaceStringKeys { readonly length: number; key(index: number): string | null }
export class DeviceSetupNamespaceUnreadable extends Error {
  constructor() { super('Device setup namespace cannot be inspected'); this.name = 'DeviceSetupNamespaceUnreadable'; }
}
function unreadable(): never { throw new DeviceSetupNamespaceUnreadable(); }
/** Names only, never values. Any old/unknown string slot is a footprint, including stale flags. */
function stringsPresent(strings: NamespaceStringKeys, prefix: string): boolean {
  const count = strings.length;
  if (!Number.isSafeInteger(count) || count < 0 || count > 8192) unreadable();
  let units = 0;
  for (let index = 0; index < count; index++) {
    const key = strings.key(index);
    if (typeof key !== 'string' || key.length > 1024 || (units += key.length) > 4 * 1024 * 1024) unreadable();
    if (key.startsWith(prefix)) return true;
  }
  if (strings.length !== count) unreadable(); return false;
}
/** Strict raw footprint check only: no repair, decryption, key creation or ownership grant.
 * Future fresh creation must repeat this under its actual keystore lock before mutation. */
export async function probeDeviceSetupKeyNamespace(args: { factory: IDBFactory; keyRange: typeof IDBKeyRange; profile: string; strings: NamespaceStringKeys }): Promise<'absent' | 'present'> {
  const { factory, keyRange, profile, strings } = args;
  if (typeof profile !== 'string' || !/^[0-9a-f]{32}$/.test(profile)) throw new TypeError('Device setup requires a full profile ID');
  const namespace = 'fathom-' + profile, prefix = namespace + '.';
  if (stringsPresent(strings, prefix)) return 'present';
  const present = await new Promise<boolean>((resolve, reject) => {
    const request = factory.open(KEYS_DB); let abortedNew = false, failed = false, failure: unknown, temporary: IDBDatabase | null = null;
    request.onupgradeneeded = event => {
      temporary = request.result;
      const transaction = request.transaction;
      try {
        if (event.oldVersion !== 0 || !transaction) unreadable();
        transaction.abort(); abortedNew = true;
      } catch (error) { failed = true; failure = error; try { request.transaction?.abort(); } catch { /* await physical settlement */ } }
    };
    request.onerror = () => {
      temporary?.close();
      if (!failed && abortedNew && request.error?.name === 'AbortError') resolve(false);
      else reject(failed ? failure : request.error ?? new DeviceSetupNamespaceUnreadable());
    };
    request.onsuccess = () => {
      const db = request.result;
      if (failed || db.version !== 1 || db.objectStoreNames.length !== 2 || !db.objectStoreNames.contains(VALUES_STORE) || !db.objectStoreNames.contains(GRACE_STORE)) {
        db.close(); reject(failed ? failure : new DeviceSetupNamespaceUnreadable()); return;
      }
      let tx: IDBTransaction;
      try { tx = db.transaction([VALUES_STORE, GRACE_STORE], 'readonly'); }
      catch (error) { db.close(); reject(error); return; }
      let values = false, grace = false;
      tx.oncomplete = () => { db.close(); if (failed) reject(failure); else resolve(values || grace); };
      tx.onabort = () => { db.close(); reject(failed ? failure : tx.error ?? new DeviceSetupNamespaceUnreadable()); };
      try {
        const valueStore = tx.objectStore(VALUES_STORE), graceStore = tx.objectStore(GRACE_STORE);
        for (const store of [valueStore, graceStore]) {
          if (store.keyPath !== null || store.autoIncrement || store.indexNames.length !== 0) unreadable();
        }
        // Count raw presence: even an undefined/malformed grace value belongs to this namespace.
        const count = graceStore.count(namespace);
        count.onsuccess = () => { grace = count.result > 0; };
        const valuePrefix = profile + '/', cursor = valueStore.openKeyCursor(keyRange.lowerBound(valuePrefix));
        cursor.onsuccess = () => { values = typeof cursor.result?.key === 'string' && cursor.result.key.startsWith(valuePrefix); };
      } catch (error) { failed = true; failure = error; try { tx.abort(); } catch { /* await actual completion */ } }
    };
  });
  return present || stringsPresent(strings, prefix) ? 'present' : 'absent';
}
