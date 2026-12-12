import { metaKeyName } from '../../core/keys/meta-key-name';
import { fromBase64 } from '../../core/bytes';
import type { KeyStore } from '../../core/ports';
import { VALUES_STORE, type GraceSlots, type ExistingGraceSlots } from './keystore-storage';

function named(name: string, message: string): Error { return Object.assign(new Error(message), { name }); }
/** Install terminal ownership before dispatch, including synchronous throw-after-dispatch. */
function native<T>(db: IDBDatabase, mode: IDBTransactionMode, dispatch: (store: IDBObjectStore) => IDBRequest<T>, committed?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(VALUES_STORE, mode); let request: IDBRequest<T> | null = null, failed = false, failure: unknown;
    tx.oncomplete = () => { if (failed) reject(failure); else { try { committed?.(); resolve(request!.result); } catch (error) { reject(error); } } };
    tx.onabort = () => reject(failed ? failure : tx.error ?? new Error('Existing key transaction aborted'));
    try {
      request = dispatch(tx.objectStore(VALUES_STORE));
      request.onerror = () => { if (!failed) { failed = true; failure = request!.error ?? new Error('Existing key request failed'); } try { tx.abort(); } catch { /* retain native terminal ownership */ } };
    }
    catch (error) { failed = true; failure = error; try { tx.abort(); } catch { /* await actual terminal notification */ } }
  });
}

/** Lazy strict codec operations tied to a positively admitted existing native handle.
 * No open/create/repair path is reachable from grace or scoped value I/O. */
export function createExistingKeyIo(args: {
  profileId: string; grace: GraceSlots; kit: typeof import('keystore-kit');
  hold(hex: string): Promise<void>; guard(): { key: CryptoKey; epoch: number }; stillUnlocked(epoch: number): void;
  keyName(name: string): string; open(key: CryptoKey, name: string, row: Uint8Array): Promise<Uint8Array>;
  seal(key: CryptoKey, name: string, bytes: Uint8Array): Promise<Uint8Array>;
}): { unlock(db: IDBDatabase, check: () => void): Promise<void>; values(db: IDBDatabase, check: () => void): KeyStore; addMetadataKey(db: IDBDatabase, bytes: Uint8Array, added: () => void, check: () => void): Promise<void> } {
  return {
    async unlock(db: IDBDatabase, admitted: () => void) {
      admitted(); const source = args.grace as GraceSlots & Partial<ExistingGraceSlots>, get = source.getExisting; admitted();
      if (typeof get !== 'function') throw named('KeyLost', 'device setup requires an existing-only grace reader');
      const record = await get.call(source, 'fathom-' + args.profileId, db); admitted();
      if (record === null) throw named('KeyLost', 'device setup grace key is unavailable');
      const encoded = record.wrapped; admitted(); const handle = record.handle; admitted();
      const wrapped = fromBase64(encoded); let iv: Uint8Array | null = null, cipher: Uint8Array | null = null;
      try {
        if (wrapped.length < args.kit.IV_LENGTH + 16) throw named('Corrupt', 'device setup grace wrap is unreadable');
        iv = wrapped.slice(0, args.kit.IV_LENGTH); cipher = wrapped.slice(args.kit.IV_LENGTH);
        const decrypt = args.kit.aesDecrypt; admitted(); const hex = await decrypt(iv, cipher, handle); admitted();
        await args.hold(hex); admitted();
      } finally { wrapped.fill(0); iv?.fill(0); cipher?.fill(0); }
    },
    async addMetadataKey(db: IDBDatabase, bytes: Uint8Array, added: () => void, admitted: () => void) {
      admitted(); const g = args.guard(), rowKey = args.keyName(metaKeyName); admitted(); args.stillUnlocked(g.epoch);
      const row = await args.seal(g.key, metaKeyName, bytes); admitted(); args.stillUnlocked(g.epoch);
      // Native add is the absence decision: even an existing undefined/malformed row conflicts.
      await native(db, 'readwrite', store => { const add = store.add; admitted(); args.stillUnlocked(g.epoch); return add.call(store, row, rowKey); }, added);
      admitted(); args.stillUnlocked(g.epoch);
    },
    values(db: IDBDatabase, admitted: () => void) {
      // This scope never calls ordinary openDb/openKeysDb: deletion/versionchange
      // retires this exact handle instead of quietly creating an empty namespace.
      const live = (e: number): void => { admitted(); args.stillUnlocked(e); };
      return {
        async get(name) {
          admitted(); const g = args.guard(), rowKey = args.keyName(name); live(g.epoch);
          const row = await native(db, 'readonly', store => store.get(rowKey) as IDBRequest<Uint8Array | undefined>);
          live(g.epoch); if (row === undefined) return null;
          const bytes = await args.open(g.key, name, row);
          try { live(g.epoch); return bytes; } catch (error) { bytes.fill(0); throw error; }
        },
        async put(name, bytes) {
          admitted(); const g = args.guard(), rowKey = args.keyName(name); live(g.epoch);
          const row = await args.seal(g.key, name, bytes); live(g.epoch);
          await native(db, 'readwrite', store => store.put(row, rowKey)); live(g.epoch);
        },
        async delete(name) {
          admitted(); const g = args.guard(), rowKey = args.keyName(name); live(g.epoch);
          await native(db, 'readwrite', store => store.delete(rowKey)); live(g.epoch);
        },
      };
    }
  };
}
