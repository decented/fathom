import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpeningScope } from '../opening';
import { inProcessLocks } from '../ports';
import { memoryStore } from '../store/memory';
import { EPOCH_RETRY_MAX_SEALED_CHARS } from './epoch-fanout-evidence';
import { EPOCH_FANOUT_MAX_STORE_READS, EpochFanoutStoreReads } from './epoch-fanout-store';

afterEach(() => vi.restoreAllMocks());
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function harness() {
  const scope = new OpeningScope(), store = memoryStore(), current = vi.fn(() => scope.check()), reads = new EpochFanoutStoreReads(store, scope, current);
  return { scope, store, current, reads };
}
const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };

describe('bounded physically owned epoch producer Store reads', () => {
  it('caches exact protected metadata names while dispatching fresh rows and final barriers', async () => {
    const h = harness(), meta = vi.spyOn(h.store, 'meta'), rows = vi.spyOn(h.store, 'readAll'), barriers = vi.spyOn(h.store, 'deletedRows');
    await h.store.commit({ meta: { proof: 'sealed' } });
    expect(await h.reads.meta('proof')).toBe('sealed'); expect(await h.reads.meta('proof')).toBe('sealed'); expect(meta).toHaveBeenCalledTimes(1);
    await h.reads.rows(); await h.reads.rows(); await h.reads.barriers();
    await h.store.commit({ deleted: { put: [{ id: 'ab'.repeat(32), type: 'event', author: null, c: null, at: 1 }] } });
    expect(await h.reads.barriers()).toHaveLength(1); expect(rows).toHaveBeenCalledTimes(2); expect(barriers).toHaveBeenCalledTimes(2);
    h.scope.cancel(); await h.reads.drain();
  });

  it('bounds all actual read dispatches together, including concurrent distinct metadata and repeated barriers', async () => {
    const h = harness(), meta = vi.spyOn(h.store, 'meta'), barriers = vi.spyOn(h.store, 'deletedRows');
    const pending = [h.reads.rows(), h.reads.barriers(), ...Array.from({ length: EPOCH_FANOUT_MAX_STORE_READS - 2 }, (_, index) => h.reads.meta(`proof-${index}`))];
    expect(() => h.reads.meta('one-too-many')).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
    await Promise.all(pending);
    expect(meta).toHaveBeenCalledTimes(EPOCH_FANOUT_MAX_STORE_READS - 2); expect(barriers).toHaveBeenCalledTimes(1);
    expect(() => h.reads.barriers()).toThrowError(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(await h.reads.meta('proof-0')).toBeNull(); h.scope.cancel(); await h.reads.drain();
  });

  it('keeps a cancelled physical writer callback and a same-name next facade queued until a late Store read settles', async () => {
    const h = harness(), late = gate<string | null>(), entered = gate<void>(), locks = inProcessLocks();
    vi.spyOn(h.store, 'meta').mockImplementation(() => { entered.resolve(); return late.promise; });
    let firstSettled = false, nextEntered = false;
    const first = locks.withLock('shared-writer', async () => {
      try { await h.reads.meta('proof'); } catch { /* logical cancellation is expected */ }
      finally { h.scope.cancel(); await h.reads.drain(); }
    }).then(() => { firstSettled = true; });
    await entered.promise; h.scope.cancel();
    const next = locks.withLock('shared-writer', async () => { nextEntered = true; });
    await flush(); expect(firstSettled).toBe(false); expect(nextEntered).toBe(false);
    late.resolve(null); await first; await next; expect(firstSettled).toBe(true); expect(nextEntered).toBe(true);
  });

  it('registers and retires provider work before a reentrant metadata method getter can cancel', async () => {
    const h = harness(), method = vi.fn(async () => null);
    Object.defineProperty(h.store, 'meta', { get() { h.scope.cancel(); return method; } });
    await expect(h.reads.meta('proof')).rejects.toThrow(); await h.reads.drain(); expect(method).not.toHaveBeenCalled();
  });

  it('prevents dispatch when the owner revision changes between admission and provider lookup', async () => {
    const h = harness(), method = vi.spyOn(h.store, 'meta'), pending = h.reads.meta('proof');
    h.current.mockImplementation(() => { throw Error('retired revision'); });
    await expect(pending).rejects.toThrow('retired revision'); expect(method).not.toHaveBeenCalled(); await h.reads.drain();
  });

  it('latches a provider rejection so later cached success cannot permit a favorable prefix', async () => {
    const h = harness(), method = vi.spyOn(h.store, 'meta'); method.mockResolvedValueOnce('prior').mockRejectedValueOnce(Error('provider failed'));
    await h.reads.meta('prior'); await expect(h.reads.meta('failed')).rejects.toThrow('provider failed');
    expect(() => h.reads.meta('prior')).toThrowError(expect.objectContaining({ reason: 'storage-error' }));
    expect(() => h.reads.rows()).toThrowError(expect.objectContaining({ reason: 'storage-error' })); expect(method).toHaveBeenCalledTimes(2);
    h.scope.cancel(); await h.reads.drain();
  });

  it.each([undefined, 1, {}, new Uint8Array(1), 'a'.repeat(EPOCH_RETRY_MAX_SEALED_CHARS + 1)])('rejects malformed or oversized returned sealed metadata: case %#', async value => {
    const h = harness(); vi.spyOn(h.store, 'meta').mockResolvedValue(value as string);
    await expect(h.reads.meta('proof')).rejects.toMatchObject({ reason: 'invalid-local-state' }); h.scope.cancel(); await h.reads.drain();
  });

  it('drains late rejection without releasing the physical owner early or reviving reads', async () => {
    const h = harness(); let reject!: (error: Error) => void;
    vi.spyOn(h.store, 'readAll').mockImplementation(() => new Promise((_, no) => { reject = no; }));
    const result = h.reads.rows(); await flush(); h.scope.cancel(); await expect(result).rejects.toThrow();
    let drained = false; const drain = h.reads.drain().then(() => { drained = true; }); await flush(); expect(drained).toBe(false);
    reject(Error('late failure')); await drain; expect(drained).toBe(true); expect(() => h.reads.rows()).toThrow();
  });
});
