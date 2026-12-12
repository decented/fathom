type Waiter = { resolve(): void; reject(error: unknown): void };

/** Private physical observation only; not admission or a profile/writer grant.
 * The root must FIRST fence new conflicting entry and own surrounding actual
 * operations. Never make admitted cleanup wait for the gate that drains it. */
export function createPhysicalRetirement() {
  const active = new Set<object>(), waiters = new Set<Waiter>();
  let failed = false, failure: unknown;
  const settle = (): void => {
    if (active.size) return;
    for (const waiter of waiters) { if (failed) waiter.reject(failure); else waiter.resolve(); }
    waiters.clear();
  };
  const reserve = (): ((failed?: boolean, cause?: unknown) => void) => {
    const token = {}; active.add(token); let completed = false;
    return (cleanupFailed = false, cause?: unknown): void => {
      if (completed) return; completed = true;
      if (cleanupFailed && !failed) { failed = true; failure = cause; }
      active.delete(token); settle();
    };
  };
  const run = <T>(start: () => T | PromiseLike<T>, holdFailure = false): Promise<T> => {
    // Reserve BEFORE provider getters/body, including reentrant drain().
    const complete = reserve();
    const result = new Promise<T>((resolve, reject) => {
      let actual: T | PromiseLike<T>;
      try { actual = start(); }
      catch (error) { complete(holdFailure, error); reject(error); return; }
      Promise.resolve(actual).then(value => { complete(); resolve(value); }, error => { complete(holdFailure, error); reject(error); });
    });
    void result.catch(() => {}); return result;
  };
  return Object.freeze({
    /** Resource owners finish only after actual close/release, including late handles. */
    reserve,
    /** Actual work errors may be logically handled; actual cleanup errors remain holds. */
    run,
    /** Already-started promises require an enclosing admitted owner. */
    watch(actual: PromiseLike<unknown>, holdFailure = false): void { void run(() => actual, holdFailure); },
    /** Known cleanup failure is a hold even where persistent source resources
     * intentionally remain live. This does not prove quiescence. */
    check(): void { if (failed) throw failure; },
    /** Drains actual owners; does not stop or prohibit new work by itself. */
    drain(): Promise<void> {
      const result = new Promise<void>((resolve, reject) => { waiters.add({ resolve, reject }); settle(); });
      void result.catch(() => {}); return result;
    },
  });
}
