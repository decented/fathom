import { assertNoDeviceSetupRemoval } from '../../app/device-db-profile-policy';
import type { ProfileRow } from '../../app/profiles';
import { rowBytes, type ExchangeRow, type NewExchangeRow, type ErasedRowIds } from '../../app/device-db';

// Erasure is loaded before opening the actual atomic transaction. The adapter captures
// caller ids/retained sequences before this load; no import runs inside a transaction.
function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB exchange erasure failed'));
  });
}
function committed(tx: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB exchange erasure aborted'));
  });
  done.catch(() => {}); return done;
}

type StoredRow = (Omit<Extract<ExchangeRow, { kind: 'blob' }>, 'bytes'> | Extract<ExchangeRow, { kind: 'event' }>) & { size: number };
/** A blob's bytes are stored as an exact-length copy: structured clone of a Uint8Array keeps its whole backing buffer. */
const exactBytes = (b: Uint8Array): Uint8Array => b.slice();

/** The row as the exchange stores it: a blob without its bytes, everything with its weight. */
function toStored(r: NewExchangeRow): StoredRow {
  if (r.kind === 'blob') {
    const { bytes, ...meta } = r;
    return { ...meta, size: bytes.length } as StoredRow;
  }
  return { ...r, size: rowBytes(r) } as StoredRow;
}


export async function append(db: IDBDatabase, rows: readonly NewExchangeRow[], published: { profile: string; from: number; to: number } | undefined, notify: (head: number) => void): Promise<ExchangeRow[] | null> {
  const tx = db.transaction(['profiles', 'exchange', 'blobBytes', 'meta'], 'readwrite');
  const done = committed(tx);
  try {
    for (const profile of new Set(rows.map(row => row.by))) {
      assertNoDeviceSetupRemoval(await req(tx.objectStore('profiles').get(profile) as IDBRequest<ProfileRow | undefined>));
    }
    if (published) {
      const profiles = tx.objectStore('profiles');
      const cur = await req(profiles.get(published.profile) as IDBRequest<ProfileRow | undefined>);
      assertNoDeviceSetupRemoval(cur);
      // spec 05 §4: published is compared and advanced with the rows; a stale `from` appends nothing.
      if (!cur || cur.published !== published.from) {
        await done;
        return null;
      }
      await req(profiles.put({ ...cur, published: Math.max(cur.published, published.to) }));
    }
    const os = tx.objectStore('exchange');
    const bytes = tx.objectStore('blobBytes');
    const out: ExchangeRow[] = [];
    for (const r of rows) {
      const seq = (await req(os.add(toStored(r)))) as number;
      if (r.kind === 'blob') {
        const copy = exactBytes(r.bytes);
        await req(bytes.put(copy, seq));
        out.push({ ...r, bytes: copy.slice(), seq });
      } else {
        out.push({ ...r, seq });
      }
    }
    if (out.length > 0) await req(tx.objectStore('meta').put(out[out.length - 1]!.seq, 'head'));
    await done;
    if (out.length > 0) notify(out[out.length - 1]!.seq);
    return out;
  } catch (e) {
    try {
      tx.abort();
    } catch {
      // Already finished.
    }
    try { await done; } catch { /* preserve first error */ }
    throw e;
  }
}
