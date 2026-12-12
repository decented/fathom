import { describe, expect, it } from 'vitest';
import { webLocks } from './locks';

/** A minimal exclusive LockManager: queued requests, `ifAvailable`, and a lock held until the callback's promise settles. */
function fakeLockManager(): LockManager {
  const held = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();
  const wake = (name: string): void => {
    const next = waiters.get(name)?.shift();
    if (next) next();
  };
  const manager = {
    async request(name: string, a: unknown, b?: unknown): Promise<unknown> {
      const options = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean; signal?: AbortSignal };
      const callback = (typeof a === 'function' ? a : b) as (lock: { name: string; mode: string } | null) => Promise<unknown>;
      if (options.ifAvailable === true) {
        if (held.has(name)) return callback(null);
      } else {
        const signal = options.signal;
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        while (held.has(name)) {
          let wakeUp!: () => void;
          const woken = new Promise<void>((resolve) => { wakeUp = resolve; waiters.set(name, [...(waiters.get(name) ?? []), resolve]); });
          const abort = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => {
            waiters.set(name, (waiters.get(name) ?? []).filter((value) => value !== wakeUp));
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true }));
          await (signal ? Promise.race([woken, abort]) : woken);
        }
      }
      held.add(name);
      try {
        return await callback({ name, mode: 'exclusive' });
      } finally {
        held.delete(name);
        wake(name);
      }
    },
  };
  return manager as unknown as LockManager;
}

describe('webLocks (spec 14 §3, 05 §4)', () => {
  it('withLock runs the callback under request(name, fn) and returns its result', async () => {
    const locks = webLocks(fakeLockManager());
    expect(await locks.withLock('a', async () => 42)).toBe(42);
  });

  it('withLock serialises callers on one name, and a rejection releases the lock', async () => {
    const locks = webLocks(fakeLockManager());
    const order: string[] = [];
    const first = locks.withLock('a', async () => {
      order.push('first start');
      await new Promise((r) => setTimeout(r, 10));
      order.push('first end');
      throw new Error('boom');
    });
    const second = locks.withLock('a', async () => {
      order.push('second');
    });
    await expect(first).rejects.toThrow('boom');
    await second;
    expect(order).toEqual(['first start', 'first end', 'second']);
  });

  it('tryHold is non-blocking: null at once while the name is held, a Held again once released', async () => {
    const locks = webLocks(fakeLockManager());
    const held = await locks.tryHold('writer');
    expect(held).not.toBeNull();
    // Resolves (to null) without waiting for the holder; a blocking call would hang here.
    expect(await locks.tryHold('writer')).toBeNull();
    expect(await locks.tryHold('other')).not.toBeNull();
    held!.release();
    await new Promise((r) => setTimeout(r, 0));
    const again = await locks.tryHold('writer');
    expect(again).not.toBeNull();
    again!.release();
  });

  it('release twice is harmless', async () => {
    const locks = webLocks(fakeLockManager());
    const held = await locks.tryHold('writer');
    held!.release();
    held!.release();
    await new Promise((r) => setTimeout(r, 0));
    const again = await locks.tryHold('writer');
    expect(again).not.toBeNull();
    again!.release();
  });

  it('a held tryHold lock blocks withLock until released', async () => {
    const locks = webLocks(fakeLockManager());
    const held = await locks.tryHold('x');
    let ran = false;
    const waiting = locks.withLock('x', async () => {
      ran = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(ran).toBe(false);
    held!.release();
    await waiting;
    expect(ran).toBe(true);
  });

  it('tryHold after a release waits for the browser to free the lock (a promotion probes, releases and reopens at once)', async () => {
    // Chromium frees the lock a moment after the holding callback settles; the fake models that with a delay.
    const held = new Set<string>();
    const slow = {
      async request(name: string, _o: unknown, callback: (lock: { name: string; mode: string } | null) => Promise<unknown>): Promise<unknown> {
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          return await callback({ name, mode: 'exclusive' });
        } finally {
          await new Promise((r) => setTimeout(r, 20));
          held.delete(name);
        }
      },
    } as unknown as LockManager;
    const locks = webLocks(slow);
    const probe = await locks.tryHold('writer');
    expect(probe).not.toBeNull();
    probe!.release();
    const again = await locks.tryHold('writer');
    expect(again, 'the lock is free by the time the second request is made').not.toBeNull();
    again!.release();
  });

  it('tryHold rejects when the request itself fails before the callback runs', async () => {
    const broken = { request: () => Promise.reject(new Error('insecure context')) } as unknown as LockManager;
    await expect(webLocks(broken).tryHold('x')).rejects.toThrow('insecure context');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('queued origin network hold (spec 05 §6)', () => {
  it('queues once, keeps the lock once granted, and frees it only on release', async () => {
    const locks = webLocks(fakeLockManager());
    const other = (await locks.tryHold('net'))!;
    let granted = false;
    const holding = locks.hold!('net', new AbortController().signal).then((value) => { granted = true; return value; });
    await new Promise((resolve) => setTimeout(resolve, 0)); expect(granted).toBe(false);
    await other.release();
    const held = await holding; expect(await locks.tryHold('net')).toBeNull();
    await held.release(); const free = await locks.tryHold('net'); expect(free).not.toBeNull(); await free!.release();
  });
  it('an abort before the grant rejects with AbortError and leaves the queue', async () => {
    const locks = webLocks(fakeLockManager()), other = (await locks.tryHold('net'))!, abort = new AbortController();
    const holding = locks.hold!('net', abort.signal); abort.abort();
    await expect(holding).rejects.toMatchObject({ name: 'AbortError' });
    await other.release(); const free = await locks.tryHold('net'); expect(free).not.toBeNull(); await free!.release();
  });
});

describe('actual native release retirement', () => {
  it('returns one retirement promise which stays pending until the real browser request retires', async () => {
    const native = deferred<void>(); let physicallyHeld = false;
    const manager = { async request(_name: string, _options: unknown, callback: (lock: object) => Promise<void>) {
      physicallyHeld = true; await callback({}); await native.promise; physicallyHeld = false;
    } } as unknown as LockManager;
    const held = (await webLocks(manager).tryHold('profile'))!;
    const retirement = held.release(); expect(retirement).toBeInstanceOf(Promise);
    expect(held.release()).toBe(retirement);
    let retired = false; const completed = Promise.resolve(retirement).then(() => { retired = true; });
    await tick(); expect(retired).toBe(false); expect(physicallyHeld).toBe(true);
    native.resolve(); await completed; expect(physicallyHeld).toBe(false);
  });

  it.each([false, null])('an awaiting strict owner receives the actual falsy native failure %s', async cause => {
    const native = deferred<void>();
    const manager = { async request(_name: string, _options: unknown, callback: (lock: object) => Promise<void>) {
      await callback({}); await native.promise;
    } } as unknown as LockManager;
    const held = (await webLocks(manager).tryHold('profile'))!;
    const retirement = held.release(), outcome = Promise.resolve(retirement).then(value => ({ value }), error => ({ error }));
    native.reject(cause); expect(await outcome).toEqual({ error: cause });
    expect(held.release()).toBe(retirement);
  });

  it('an ordinary owner may ignore release without leaving an unhandled native retirement failure', async () => {
    const native = deferred<void>();
    const manager = { async request(_name: string, _options: unknown, callback: (lock: object) => Promise<void>) {
      await callback({}); await native.promise;
    } } as unknown as LockManager;
    const held = (await webLocks(manager).tryHold('profile'))!;
    held.release(); native.reject(false); await tick();
    // Vitest fails the file on any unhandled rejection; no waiting is imposed on
    // ordinary session close, and strict owners still get the real result above.
  });
});
