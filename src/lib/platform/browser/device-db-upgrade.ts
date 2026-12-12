import type { ExchangeRow } from '../../app/device-db';

// Loaded before opening the actual native connection; upgrades remain synchronous.
export function upgrade(db: IDBDatabase, oldVersion: number, tx: IDBTransaction | null): void {
  if (oldVersion < 1) {
    // spec 05 §4 `fathom-device`: the registry (one row per person), device settings, and the exchange. The exchange's `seq`
    // is the store's own key generator: assigned inside the append transaction, increasing, never reused after a delete.
    db.createObjectStore('profiles', { keyPath: 'id' });
    db.createObjectStore('settings');
    const exchange = db.createObjectStore('exchange', { keyPath: 'seq', autoIncrement: true });
    // spec 05 §7: event ids and blob hashes are separate key spaces, so erasure looks rows up by kind and id together.
    exchange.createIndex('kindId', ['kind', 'id']);
    // The exchange head outlives the rows (the generator's own counter can't be read back).
    db.createObjectStore('meta');
  }
  if (oldVersion < 2) {
    // spec 05 §4 byte-bounded chunks: a blob's bytes live in their own store, keyed by the row's `seq`, so reading rows to
    // choose a chunk never loads the bytes of rows left for the next one.
    const bytes = db.createObjectStore('blobBytes');
    // spec 05 §4 held rows: one record per (profile, seq); the `seq` index lets erasing a row end its holds.
    db.createObjectStore('held', { keyPath: ['profile', 'seq'] }).createIndex('seq', 'seq');
    if (oldVersion === 1 && tx) {
      // A version 1 database kept the bytes in the row: move them, and give every row its weight.
      const cursor = tx.objectStore('exchange').openCursor();
      cursor.onsuccess = () => {
        const cur = cursor.result;
        if (!cur) return;
        const row = cur.value as ExchangeRow;
        if (row.kind === 'blob') {
          const { bytes: data, ...meta } = row;
          bytes.put(data, cur.key);
          cur.update({ ...meta, size: data.length });
        } else {
          cur.update({ ...row, size: row.wire.length });
        }
        cur.continue();
      };
    }
  }
}
