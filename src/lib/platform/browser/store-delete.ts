import { dbName } from '../../core';

// Deleting a profile's database (spec 01 §4 "Resuming, in detail": Remove deletes the profile's keys, its registry row and its database;
// spec 05 §4: the database is `fathom-<first 16 hex of the device pubkey>`). The composition root passes this to `removeSetup` and `signIn`.

/**
 * Deletes the IndexedDB database of the profile whose device key is `devicePubkey`. Resolves when it is gone (also when it never existed).
 * The caller closes the profile's session first: while a connection is open the browser holds the delete back (it completes once the
 * connection closes), so this waits rather than failing.
 */
export function deleteIdbStore(args: { factory: IDBFactory; devicePubkey: string }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = args.factory.deleteDatabase(dbName(args.devicePubkey));
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('IndexedDB delete failed'));
  });
}
