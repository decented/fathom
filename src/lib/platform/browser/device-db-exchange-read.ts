import { withinBytes, type ExchangeRow } from '../../app/device-db';
/** What the `exchange` store keeps per row: the row without a blob's bytes (those live in `blobBytes` under the same `seq`), plus its weight. */
export type StoredRow = (Omit<Extract<ExchangeRow, { kind: 'blob' }>, 'bytes'> | Extract<ExchangeRow, { kind: 'event' }>) & { size: number };

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error ?? new Error('IndexedDB exchange read failed')); });
}
/** Reads the bytes of the blob rows among `meta` (same `seq`), and returns them as exchange rows without the stored weight. */
async function withBytes(bytes: IDBObjectStore, meta: readonly (StoredRow & { seq: number })[]): Promise<ExchangeRow[]> {
  const out: ExchangeRow[] = [];
  for (const m of meta) {
    const { size: _size, ...row } = m;
    if (row.kind === 'blob') {
      const data = (await req(bytes.get(m.seq) as IDBRequest<Uint8Array | undefined>)) ?? new Uint8Array(0);
      out.push({ ...row, bytes: data } as ExchangeRow);
    } else {
      out.push(row as ExchangeRow);
    }
  }
  return out;
}


export async function after(db: IDBDatabase, range: typeof IDBKeyRange, seq: number, limit: number | undefined, maxBytes: number) {
  const tx = db.transaction(['exchange', 'blobBytes'], 'readonly');
  // The rows without blob bytes, so choosing the chunk reads at most `limit` small records (spec 05 §4).
  const meta = (await req(tx.objectStore('exchange').getAll(range.lowerBound(seq, true), limit) as IDBRequest<(StoredRow & { seq: number })[]>)) as (StoredRow & { seq: number })[];
  return withBytes(tx.objectStore('blobBytes'), meta.slice(0, withinBytes(meta.map((m) => m.size), maxBytes)));
}
export async function rowsAt(db: IDBDatabase, seqs: readonly number[], maxBytes: number) {
  const tx = db.transaction(['exchange', 'blobBytes'], 'readonly');
  const os = tx.objectStore('exchange');
  const picked: (StoredRow & { seq: number })[] = [];
  let bytes = 0;
  let consumed = 0;
  for (const seq of seqs) {
    const m = (await req(os.get(seq) as IDBRequest<(StoredRow & { seq: number }) | undefined>)) ?? null;
    if (m) {
      if (picked.length > 0 && bytes + m.size > maxBytes) break;
      picked.push(m);
      bytes += m.size;
    }
    consumed++;
  }
  return { rows: await withBytes(tx.objectStore('blobBytes'), picked), consumed };
}
export async function exchangeSize(db: IDBDatabase) {
  const rows = await req(db.transaction('exchange', 'readonly').objectStore('exchange').getAll() as IDBRequest<(StoredRow & { seq: number })[]>);
  return { rows: rows.length, bytes: rows.reduce((n, r) => n + r.size, 0), oldest: rows[0]?.seq ?? null };
}

export async function hasBlob(db: IDBDatabase, hash: string, tier: string, to?: string): Promise<boolean> {
  const rows = await req(db.transaction('exchange', 'readonly').objectStore('exchange').index('kindId').getAll(['blob', hash]) as IDBRequest<StoredRow[]>);
  return rows.some((r) => r.tier === tier && r.to === to);
}
