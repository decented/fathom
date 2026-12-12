import type { Held, Locks } from '../../core/ports';
import type { Store } from '../../core/store/store';
import type { createPhysicalRetirement } from './physical-retirement';

type Physical = ReturnType<typeof createPhysicalRetirement>;

/** Observation only. Never gate native dispatch here: an admitted old cleanup
 * must be able to finish while target admission waits for its actual resources.
 * The composition root separately fences NEW conflicting ordinary entry. */
export function observeRetiringLocks(actual: Locks, physical: Physical): Locks {
  function observed(owned: Held, complete: ReturnType<Physical['reserve']>): Held {
    let retirement: Promise<void> | null = null;
    return Object.freeze({
      release(): Promise<void> {
        if (retirement) return retirement;
        let yes!: () => void, no!: (error: unknown) => void;
        // Publish before a release getter/body can reenter this same owner.
        retirement = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; });
        void retirement.catch(() => {});
        try {
          const release = owned.release;
          // Dispatch synchronously so the real adapter's releasing-name map
          // is installed before an immediate same-adapter promotion probe.
          const actual = release.call(owned);
          void Promise.resolve(actual).then(() => { complete(); yes(); }, error => { complete(true, error); no(error); });
        } catch (error) { complete(true, error); no(error); }
        return retirement;
      },
    });
  }
  return Object.freeze({
    withLock<T>(name: string, work: () => Promise<T>): Promise<T> {
      return physical.run(() => {
        let entered = false, settled = false, callbackFailed = false, callbackFailure: unknown;
        const callback = (): Promise<T> => physical.run(async () => {
          entered = true;
          try { return await work(); }
          catch (error) { callbackFailed = true; callbackFailure = error; throw error; }
          finally { settled = true; }
        });
        const hold = (error: unknown): void => { const complete = physical.reserve(); complete(true, error); };
        try {
          const lock = actual.withLock;
          return Promise.resolve(lock.call(actual, name, callback) as Promise<T>).then(value => {
            if (!entered || !settled) hold(new Error('native writer returned before its callback retired'));
            return value;
          }, error => {
            // A callback's own rejection is a handled work error. A native
            // request failing after that callback succeeded (or replacing its
            // cause) cannot prove actual release, even if its effect occurred.
            if (entered && (!settled || !callbackFailed || !Object.is(error, callbackFailure))) hold(error);
            throw error;
          });
        } catch (error) { if (entered) hold(error); throw error; }
      });
    },
    async tryHold(name: string): Promise<Held | null> {
      const complete = physical.reserve(); let held: Held | null;
      try { const acquire = actual.tryHold; held = await acquire.call(actual, name); }
      catch (error) { complete(); throw error; }
      if (!held) { complete(); return null; }
      return observed(held, complete);
    },
    ...(actual.hold ? { async hold(name: string, signal: AbortSignal): Promise<Held> {
      // A queued request is physical work from the request on: it ends with the abort or with the granted hold's release.
      const complete = physical.reserve(); let held: Held;
      try { const acquire = actual.hold!; held = await acquire.call(actual, name, signal); }
      catch (error) { complete(); throw error; }
      return observed(held, complete);
    } } : {}),
  });
}

/** Retain the whole acquisition from BEFORE its factory/import and through the
 * actual handle close, including a handle returned after logical cancellation.
 * Use OpeningScope.acquire at the caller for late cleanup. This adds no Store
 * opening, migration, repair or marked-target access permission. */
export async function observeRetiringStore(start: () => Promise<Store>, physical: Physical): Promise<Store> {
  const complete = physical.reserve(); let store: Store;
  try { store = await start(); } catch (error) { complete(); throw error; }
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {});
    try {
      const method = store.close, actual = method.call(store);
      void Promise.resolve(actual).then(() => { complete(); yes(); }, error => { complete(true, error); no(error); });
    } catch (error) { complete(true, error); no(error); }
    return closing;
  };
  return new Proxy(store, { get(target, key) {
    if (key === 'close') return close;
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}
