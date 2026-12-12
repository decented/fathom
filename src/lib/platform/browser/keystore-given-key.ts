import { toHex } from '../../core/bytes';
import type { openValue } from './keystore';
import { VALUES_STORE } from './keystore-storage';
import type { KeyState } from './keystore';
import type { Keystore } from 'keystore-kit';

interface GivenKeyOwner {
  profileId: string; openDb(): Promise<IDBDatabase>; probe(): Promise<{ state: KeyState; hex: string | null }>;
  openValue: typeof openValue; keystore: Keystore; check(): void; fresh(): boolean; adopt(sealing: CryptoKey, copy: Uint8Array): void;
}
function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('IndexedDB key read failed')); });
}
async function firstRow(owner: GivenKeyOwner): Promise<{ name: string; row: Uint8Array } | null> {
  const d = await owner.openDb(), store = d.transaction(VALUES_STORE, 'readonly').objectStore(VALUES_STORE);
  const keys = await req(store.getAllKeys());
  const mine = keys.filter((key): key is string => typeof key === 'string' && key.startsWith(`${owner.profileId}/`)).sort();
  if (!mine.length) return null;
  const rowKey = mine[0]!, row = (await req(d.transaction(VALUES_STORE, 'readonly').objectStore(VALUES_STORE).get(rowKey) as IDBRequest<Uint8Array | undefined>)) ?? null;
  return row === null ? null : { name: rowKey.slice(owner.profileId.length + 1), row };
}
/** Existing guardian-key creation/unlock semantics; only loading moves under the actual key-state lock. */
export async function givenKey(copy: Uint8Array, create: boolean, owner: GivenKeyOwner): Promise<boolean> {
  owner.check();
  if (create) {
    const { state } = await owner.probe();
    if (state !== 'new' || !owner.fresh()) return false;
    const sealing = await crypto.subtle.importKey('raw', copy as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    if (owner.keystore.isSetUp()) await owner.keystore.burn();
    await owner.keystore.setupGrace(toHex(copy)); owner.check(); owner.adopt(sealing, copy); return true;
  }
  const sealing = await crypto.subtle.importKey('raw', copy as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const sample = await firstRow(owner);
  if (sample !== null) {
    try { (await owner.openValue(sealing, owner.profileId, sample.name, sample.row)).fill(0); } catch { return false; }
  } else {
    const { state, hex } = await owner.probe();
    if (state !== 'grace' || hex === null || hex !== toHex(copy)) return false;
  }
  owner.check(); owner.adopt(sealing, copy); return true;
}
