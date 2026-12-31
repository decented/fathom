import { toHex } from '../../core/bytes';
import type { openValue } from './keystore';
import { VALUES_STORE } from './keystore-storage';
import type { KeyState } from './keystore';
import type { Keystore } from 'keystore-kit';

interface GivenKeyOwner {
  profileId: string; openDb(): Promise<IDBDatabase>; probe(): Promise<{ state: KeyState; hex: string | null }>;
  openValue: typeof openValue; /** Long enough to hold a nonce and a tag, so the cipher can judge a key by it. */ testable(row: Uint8Array): boolean; keystore: Keystore; check(): void; fresh(): boolean; adopt(sealing: CryptoKey, copy: Uint8Array): void;
}
function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error ?? new Error('IndexedDB key read failed')); });
}
/**
 * What the profile's sealed rows say about a key: one that opens is enough (`opens`), so a damaged value never condemns a right key; `refused` when the cipher turned it down for
 * every row it could judge; `unreadable` when there are rows and all are too short to judge by; `none` with no row. Only `Corrupt` is a verdict: anything else is a passing failure and is thrown.
 */
async function judge(owner: GivenKeyOwner, sealing: CryptoKey): Promise<'opens' | 'refused' | 'unreadable' | 'none'> {
  const rows = (d: IDBDatabase) => d.transaction(VALUES_STORE, 'readonly').objectStore(VALUES_STORE);
  const keys = await req(rows(await owner.openDb()).getAllKeys());
  let said: 'refused' | 'unreadable' | 'none' = 'none';
  for (const rowKey of keys.filter((key): key is string => typeof key === 'string' && key.startsWith(`${owner.profileId}/`)).sort()) {
    const row = await req(rows(await owner.openDb()).get(rowKey) as IDBRequest<Uint8Array | undefined>);
    if (row === undefined) continue;
    if (!owner.testable(row)) { if (said === 'none') said = 'unreadable'; continue; }
    try {
      (await owner.openValue(sealing, owner.profileId, rowKey.slice(owner.profileId.length + 1), row)).fill(0);
      return 'opens';
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name !== 'Corrupt') throw error;
      said = 'refused';
    }
  }
  return said;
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
  const said = await judge(owner, sealing);
  if (said === 'refused') return false;
  if (said !== 'opens') {
    const { state, hex } = await owner.probe();
    // Values that are all cut short say nothing about the key: with no grace key to compare either, they are lost, and that is not a wrong key.
    if (state !== 'grace' && said === 'unreadable') throw Object.assign(new Error('no sealed value of this profile can be read'), { name: 'KeyLost' });
    if (state !== 'grace' || hex === null || hex !== toHex(copy)) return false;
  }
  owner.check(); owner.adopt(sealing, copy); return true;
}
