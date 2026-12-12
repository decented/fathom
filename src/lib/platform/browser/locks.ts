import type { Held, Locks } from '../../core/ports';

// Web Locks adapter for the core Locks port (spec 14 §3; 05 §4 one writer per profile and per origin).

/**
 * `locks` is `navigator.locks`, passed in so tests can supply a fake; the global is never read here.
 * `withLock` queues behind the current holder (05 §4); `tryHold` never waits.
 */
export function webLocks(locks: LockManager): Locks {
  // Locks this adapter has released, until the browser says they are free: `release()` only lets the holding callback finish, and Chromium
  // frees the lock a moment later. A read-only tab that probes the writer lock and reopens at once (05 §4 promotion) would otherwise find it still held.
  const releasing = new Map<string, Promise<void>>();
  function request(name: string, options: LockOptions): Promise<Held | null> {
    return new Promise<Held | null>((resolve, reject) => {
      let release!: () => void;
      const released = new Promise<void>((r) => {
        release = r;
      });
      let retirement: Promise<void> | null = null;
      const pending = locks.request(name, options, async (lock) => {
        if (lock === null) {
          resolve(null);
          return;
        }
        // The callback's promise is the hold: the browser keeps the lock until it settles, i.e. until release().
        resolve({
          release: () => {
            release();
            if (retirement) return retirement;
            retirement = Promise.resolve(pending).then(() => undefined);
            // Ordinary owners may intentionally ignore the returned promise.
            // Keep its actual failure observable to strict awaiting owners.
            void retirement.catch(() => {});
            const free = retirement.then(
              () => undefined,
              () => undefined,
            );
            releasing.set(name, free);
            void free.then(() => {
              if (releasing.get(name) === free) releasing.delete(name);
            });
            return retirement;
          },
        });
        await released;
      });
      // A request that fails before the callback runs (an unsupported context, or an abort while queued) rejects; after resolve this is a no-op.
      pending.catch(reject);
    });
  }
  return {
    // 14 §3: withLock maps to request(name, fn); the lock is held while fn runs and released when its promise settles.
    withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
      return locks.request(name, fn) as Promise<T>;
    },

    // 05 §4 one writer: ifAvailable never queues, so a second tab learns at once (null) that it is read-only.
    async tryHold(name: string): Promise<Held | null> {
      await releasing.get(name);
      return request(name, { ifAvailable: true });
    },

    // 05 §6 origin network lease: one queued request in the browser's own lock queue, kept once granted. Aborting before the grant leaves
    // the queue (AbortError); the browser then grants the next waiter, so two waiting roots never take and drop the lock against each other.
    async hold(name: string, signal: AbortSignal): Promise<Held> {
      const held = await request(name, { signal });
      if (!held) throw Object.assign(new Error('lock request returned no lock'), { name: 'InvalidStateError' });
      return held;
    },
  };
}
