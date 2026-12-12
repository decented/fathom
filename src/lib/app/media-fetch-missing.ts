import { mediaRefSizes, type Snapshot } from '../core';

// Spec 05 §6 (M4 task 8): which blobs the accepted entries name that this device does not hold. Newest entries first, so what people look at arrives first.

export interface WantedBlob { sha256: string; size: number }
/** The most blobs one fetch pass takes in turn; a pass that finds more queues another once it ends. */
export const MEDIA_FETCH_PASS = 32;
const CHUNK = 256;
/** The first retry of a blob no server had, and its ceiling (the interval doubles in between). */
export const MEDIA_FETCH_RETRY_SEC = 60;
export const MEDIA_FETCH_RETRY_MAX_SEC = 3600;

const referenced = new WeakMap<Snapshot, WantedBlob[]>();
/** Every blob an accepted entry fact names, with its declared size, newest fact first. Cached per snapshot. */
export function referencedBlobs(snapshot: Snapshot): WantedBlob[] {
  const known = referenced.get(snapshot); if (known) return known;
  const facts = [...snapshot.ledger.facts.values()].filter((fact) => fact.content.type === 'entry').sort((a, b) => (a.l < b.l ? 1 : a.l > b.l ? -1 : 0));
  const seen = new Set<string>(), out: WantedBlob[] = [];
  for (const fact of facts) for (const ref of mediaRefSizes(fact.content)) if (!seen.has(ref.sha256)) { seen.add(ref.sha256); out.push(ref); }
  referenced.set(snapshot, out);
  return out;
}

export interface MediaFetchStore {
  blobsHeld(hashes: readonly string[]): Promise<Set<string>>;
  deletedBlobHashes(hashes: readonly string[]): Promise<Set<string>>;
}
/** Up to `limit` referenced blobs this device lacks and has not erased, `skip` (blobs waiting out a retry) left out. Stops reading once it has enough. */
export async function missingBlobs(snapshot: Snapshot, store: MediaFetchStore, skip: (sha256: string) => boolean, limit = MEDIA_FETCH_PASS): Promise<WantedBlob[]> {
  const all = referencedBlobs(snapshot).filter((blob) => !skip(blob.sha256)), out: WantedBlob[] = [];
  for (let at = 0; at < all.length && out.length < limit; at += CHUNK) {
    const chunk = all.slice(at, at + CHUNK), hashes = chunk.map((blob) => blob.sha256);
    const [held, barred] = await Promise.all([store.blobsHeld(hashes), store.deletedBlobHashes(hashes)]);
    for (const blob of chunk) if (!held.has(blob.sha256) && !barred.has(blob.sha256) && out.length < limit) out.push(blob);
  }
  return out;
}

/** In-memory retry schedule for blobs no configured server could give: the interval doubles from a minute to an hour; a blob that arrives is forgotten. */
export function createMediaFetchLedger(nowSeconds: () => number) {
  const waiting = new Map<string, { until: number; step: number }>();
  return {
    waiting: (sha256: string): boolean => (waiting.get(sha256)?.until ?? 0) > nowSeconds(),
    failed(sha256: string): void {
      const step = Math.min(MEDIA_FETCH_RETRY_MAX_SEC, (waiting.get(sha256)?.step ?? MEDIA_FETCH_RETRY_SEC / 2) * 2);
      waiting.set(sha256, { until: nowSeconds() + step, step });
    },
    done(sha256: string): void { waiting.delete(sha256); },
    /** The network changed (back online, foreground, "Sync now"): every waiting blob is tried again at once. */
    clear(): void { waiting.clear(); },
  };
}
