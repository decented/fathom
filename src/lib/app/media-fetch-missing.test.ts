import { describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../core';
import { createMediaFetchLedger, MEDIA_FETCH_PASS, MEDIA_FETCH_RETRY_MAX_SEC, MEDIA_FETCH_RETRY_SEC, missingBlobs, referencedBlobs } from './media-fetch-missing';

const hash = (n: number) => n.toString(16).padStart(64, '0');
function snapshot(facts: { id: string; l: string; type?: string; media: { sha256: string; size?: number }[] }[]): Snapshot {
  return { ledger: { facts: new Map(facts.map((fact) => [fact.id, { id: fact.id, l: fact.l, content: { type: fact.type ?? 'entry', set: { media: fact.media } } }])) } } as unknown as Snapshot;
}
const store = (held: string[] = [], barred: string[] = []) => ({ blobsHeld: vi.fn(async (hs: readonly string[]) => new Set(hs.filter((h) => held.includes(h)))), deletedBlobHashes: vi.fn(async (hs: readonly string[]) => new Set(hs.filter((h) => barred.includes(h)))) });

describe('which blobs a device is missing (spec 05 §6)', () => {
  it('lists blobs the accepted entries name, newest first, once each, with their declared size', () => {
    const s = snapshot([{ id: 'a', l: '01', media: [{ sha256: hash(1), size: 10 }] }, { id: 'b', l: '03', media: [{ sha256: hash(2), size: 20 }, { sha256: hash(1), size: 10 }] },
      { id: 'c', l: '02', media: [{ sha256: hash(3), size: 30 }] }, { id: 'd', l: '09', type: 'note', media: [{ sha256: hash(9), size: 9 }] }, { id: 'e', l: '08', media: [{ sha256: hash(8) }] }]);
    expect(referencedBlobs(s)).toEqual([{ sha256: hash(2), size: 20 }, { sha256: hash(1), size: 10 }, { sha256: hash(3), size: 30 }]);
    expect(referencedBlobs(s)).toBe(referencedBlobs(s));
  });
  it('leaves out blobs held, erased by the barrier or waiting out a retry', async () => {
    const s = snapshot([{ id: 'a', l: '01', media: [1, 2, 3, 4].map((n) => ({ sha256: hash(n), size: 5 })) }]);
    const missing = await missingBlobs(s, store([hash(1)], [hash(2)]), (h) => h === hash(3));
    expect(missing).toEqual([{ sha256: hash(4), size: 5 }]);
  });
  it('stops reading once it has enough, in bounded chunks', async () => {
    const s = snapshot(Array.from({ length: 600 }, (_, i) => ({ id: `f${i}`, l: String(1000 + i), media: [{ sha256: hash(i + 1), size: 5 }] })));
    const st = store();
    const first = await missingBlobs(s, st, () => false, 2);
    expect(first).toHaveLength(2); expect(st.blobsHeld).toHaveBeenCalledTimes(1);
    expect(await missingBlobs(s, store(), () => false)).toHaveLength(MEDIA_FETCH_PASS);
  });
});

describe('retry schedule for blobs no server had', () => {
  it('waits a minute, then doubles to an hour, and forgets a blob that arrived', () => {
    let now = 1000; const ledger = createMediaFetchLedger(() => now);
    expect(ledger.waiting('x')).toBe(false);
    ledger.failed('x'); expect(ledger.waiting('x')).toBe(true);
    now += MEDIA_FETCH_RETRY_SEC; expect(ledger.waiting('x')).toBe(false);
    ledger.failed('x'); now += MEDIA_FETCH_RETRY_SEC * 2 - 1; expect(ledger.waiting('x')).toBe(true); now += 1; expect(ledger.waiting('x')).toBe(false);
    for (let i = 0; i < 12; i++) { ledger.failed('x'); now += MEDIA_FETCH_RETRY_MAX_SEC; }
    expect(ledger.waiting('x')).toBe(false);
    ledger.failed('x'); ledger.done('x'); expect(ledger.waiting('x')).toBe(false);
    ledger.failed('x'); ledger.failed('y'); ledger.clear(); expect(ledger.waiting('x') || ledger.waiting('y')).toBe(false);
  });
});
