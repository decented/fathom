import { afterEach, expect, it, vi } from 'vitest';
import { createPhysicalRetirement } from './physical-retirement';
import { createSetupLifecycle } from './setup-lifecycle';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
function fixture() {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), stop = vi.fn(async () => {}), signers = vi.fn(async () => {}), renew = vi.fn();
  const root = createSetupLifecycle({ work, resources, stopOrdinary: stop, retireSigners: signers, renewOrdinary: renew });
  return { root, work, resources, stop, signers, renew };
}
it('target entry fences new user callbacks before lookup while allowing old admitted cleanup to drain', async () => {
  const h = fixture(), old = h.root.epoch(), task = deferred<void>(), closing = deferred<void>(); cleanup.push(() => { task.resolve(); closing.resolve(); });
  const admitted = h.root.admit(async () => { await task.promise; h.root.assertCleanup(old); await closing.promise; });
  const create = vi.fn(async () => ({ close: vi.fn(async () => {}) })), entry = h.root.target(create); cleanup.push(() => entry.close().catch(() => {}));
  expect(old.signal.aborted).toBe(true); expect(() => h.root.admit(() => { throw Error('must not run'); })).toThrowError();
  expect(() => h.root.assertLive(old)).toThrowError(); expect(() => h.root.assertCleanup(old)).not.toThrow();
  task.resolve(); await tick(); expect(create).not.toHaveBeenCalled(); closing.resolve(); await admitted; await entry.ready;
  expect(() => h.root.assertCleanup(old)).toThrowError(); await entry.close(); expect(h.root.mode()).toBe('ordinary'); expect(h.renew).toHaveBeenCalledTimes(1); expect(h.root.epoch()).not.toBe(old);
});
it('target entry stops SDK owners again after earlier lazy factory/import work physically drains', async () => {
  const h = fixture(), imported = deferred<void>(), sdkClose = deferred<void>(); cleanup.push(() => { imported.resolve(); sdkClose.resolve(); }); let late = false;
  h.signers.mockImplementation(async () => { if (late) await sdkClose.promise; }); const old = h.root.admit(async () => { await imported.promise; late = true; });
  const create = vi.fn(async () => ({ close: async () => {} })), entry = h.root.target(create); cleanup.push(() => entry.close().catch(() => {}));
  await tick(); expect(h.signers).toHaveBeenCalledTimes(1); imported.resolve(); await old; await tick(); expect(h.signers).toHaveBeenCalledTimes(2); expect(create).not.toHaveBeenCalled();
  sdkClose.resolve(); await entry.ready; await entry.close();
});
it('ordinary close starts synchronously before the external epoch abort listener can run', async () => {
  const h = fixture(), order: string[] = [], epoch = h.root.epoch(); h.stop.mockImplementation(async () => { order.push('draft-start'); });
  epoch.signal.addEventListener('abort', () => { order.push('external-abort'); }); const entry = h.root.target(async () => ({ close: async () => {} })); cleanup.push(() => entry.close().catch(() => {}));
  await entry.ready; expect(order.slice(0, 2)).toEqual(['draft-start', 'external-abort']); await entry.close();
});
it('source entry retains its live core epoch and never drains or closes its persistent resource', async () => {
  const h = fixture(), epoch = h.root.epoch(), releaseCore = h.resources.reserve(); cleanup.push(() => releaseCore()); const close = vi.fn(async () => {});
  const entry = h.root.source(async (_signal, actualEpoch) => { expect(actualEpoch).toBe(epoch); h.root.assertLive(epoch); return { close }; }); cleanup.push(() => entry.close().catch(() => {}));
  await entry.ready; expect(h.stop).not.toHaveBeenCalled(); expect(h.signers).not.toHaveBeenCalled(); expect(epoch.signal.aborted).toBe(false);
  await entry.close(); expect(close).toHaveBeenCalledTimes(1); expect(h.root.epoch()).toBe(epoch); expect(h.renew).not.toHaveBeenCalled();
});
it.each([false, null, 0])('a known actual cleanup failure %s cannot become source readiness', async cause => {
  const h = fixture(), failed = h.resources.reserve(); failed(true, cause); const create = vi.fn(async () => ({ close: async () => {} }));
  const entry = h.root.source(create); cleanup.push(() => entry.close().catch(() => {})); expect(await outcome(entry.ready)).toEqual({ error: cause }); expect(create).not.toHaveBeenCalled(); await outcome(entry.close());
});
it('target cancellation waits actual retirement and never allocates the later private controller', async () => {
  const h = fixture(), close = deferred<void>(); cleanup.push(() => close.resolve()); h.stop.mockImplementation(() => close.promise);
  const create = vi.fn(async () => ({ close: async () => {} })), entry = h.root.target(create); let done = false;
  const closing = outcome(entry.close()).finally(() => { done = true; }); await tick(); expect(done).toBe(false); expect(create).not.toHaveBeenCalled();
  close.resolve(); expect(await closing).toMatchObject({ error: { name: 'AbortError' } }); expect(create).not.toHaveBeenCalled(); expect(h.root.mode()).toBe('ordinary');
});
it('a late acquired controller after cancellation is adopted and actually closed before either public result', async () => {
  const h = fixture(), entered = deferred<void>(), acquired = deferred<{ close(): Promise<void> }>(), close = deferred<void>(); cleanup.push(() => { acquired.resolve({ close: () => close.promise }); close.resolve(); });
  const entry = h.root.target(async () => { entered.resolve(); return acquired.promise; }); await entered.promise; let done = false;
  const closing = outcome(entry.close()).finally(() => { done = true; }); acquired.resolve({ close: () => close.promise }); await tick(); expect(done).toBe(false);
  close.resolve(); expect(await outcome(entry.ready)).toMatchObject({ error: { name: 'AbortError' } }); await closing;
});
it('close publishes its idempotent completion before an abort listener reenters it', async () => {
  const h = fixture(), entry = h.root.source(async () => ({ close: async () => {} })); await entry.ready;
  let nested: Promise<void> | null = null; entry.signal.addEventListener('abort', () => { nested = entry.close(); }); const closing = entry.close(); expect(nested).toBe(closing); expect(entry.close()).toBe(closing); await closing;
});
it('a controller close getter cannot invoke actual close twice through reentrant root retirement', async () => {
  const h = fixture(), actual = vi.fn(async () => {}); let entry!: ReturnType<typeof h.root.source<{ close(): Promise<void> }>>;
  entry = h.root.source(async () => ({ get close() { void entry.close(); return actual; } })); await entry.ready; await entry.close(); expect(actual).toHaveBeenCalledTimes(1);
});
it('a provider callback cannot reenter private target admission before its ordinary dispatch returns', async () => {
  const h = fixture(), create = vi.fn(async () => ({ close: async () => {} }));
  await h.root.admit(async epoch => { expect(() => h.root.target(create)).toThrowError(); h.root.callback(epoch, () => { expect(() => h.root.source(create)).toThrowError(); }); });
  expect(create).not.toHaveBeenCalled(); expect(h.stop).not.toHaveBeenCalled(); expect(h.root.mode()).toBe('ordinary');
});
it('an actual stop failure of zero survives a later SDK cleanup failure of false', async () => {
  const h = fixture(); h.stop.mockRejectedValue(0); h.signers.mockRejectedValue(false); const create = vi.fn(async () => ({ close: async () => {} })), entry = h.root.target(create);
  cleanup.push(() => entry.close().catch(() => {})); expect(await outcome(entry.ready)).toEqual({ error: 0 }); expect(create).not.toHaveBeenCalled(); await outcome(entry.close());
});

it('closing an adopted source clears its visible controller synchronously before native cleanup settles', async () => {
  const h = fixture(), gate = deferred<void>(); cleanup.push(() => gate.resolve()); let visible = true;
  const entry = h.root.source(async () => ({ close() { visible = false; return gate.promise; } })); await entry.ready;
  let done = false; const closed = entry.close().then(() => { done = true; }); expect(visible).toBe(false); await tick(); expect(done).toBe(false); gate.resolve(); await closed;
});
it('a queued root observer cancellation cannot publish a newly closed controller as ready', async () => {
  const h = fixture(), closed = vi.fn(async () => {}); let entry!: ReturnType<typeof h.root.target<{ close(): Promise<void> }>>;
  h.root.subscribe(mode => { if (mode === 'target') void entry.close().catch(() => {}); });
  entry = h.root.target(async () => ({ close: closed })); cleanup.push(() => entry.close().catch(() => {}));
  expect(await outcome(entry.ready)).toMatchObject({ error: { name: 'AbortError' } }); await outcome(entry.close()); expect(closed).toHaveBeenCalledTimes(1);
});

it.each([false, null, 0])('a private controller close failure %s holds subsequent source and target attempts', async cause => {
  const h = fixture(), entry = h.root.source(async () => ({ close: async () => { throw cause; } })); await entry.ready;
  expect(await outcome(entry.close())).toEqual({ error: cause });
  const create = vi.fn(async () => ({ close: async () => {} }));
  const source = h.root.source(create); expect(await outcome(source.ready)).toEqual({ error: cause }); await outcome(source.close());
  const target = h.root.target(create); expect(await outcome(target.ready)).toEqual({ error: cause }); await outcome(target.close()); expect(create).not.toHaveBeenCalled();
});

it('private retirement is checked before controller allocation and after its actual close', async () => {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), gate = deferred<void>(), entered = deferred<void>(); cleanup.push(() => gate.resolve());
  let retired = false; const check = vi.fn(() => { if (retired) throw false; });
  const root = createSetupLifecycle({ work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {}, checkPrivateRetirement: check });
  const entry = root.source(async () => ({ async close() { entered.resolve(); await gate.promise; retired = true; } })); await entry.ready; expect(check).toHaveBeenCalledTimes(1);
  const closing = outcome(entry.close()); await entered.promise; expect(check).toHaveBeenCalledTimes(1); gate.resolve(); expect(await closing).toEqual({ error: false }); expect(check).toHaveBeenCalledTimes(2);
  const create = vi.fn(async () => ({ close: async () => {} })), next = root.target(create); expect(await outcome(next.ready)).toEqual({ error: false }); await outcome(next.close()); expect(create).not.toHaveBeenCalled();
});

it('unsafe source cleanup stops its old core and fences later ordinary work', async () => {
  const h = fixture(), persistent = h.resources.reserve(); cleanup.push(() => persistent()); h.stop.mockImplementation(async () => persistent());
  const entry = h.root.source(async () => ({ close() { const done = h.resources.reserve(); done(true, 0); } })); await entry.ready;
  expect(await outcome(entry.close())).toEqual({ error: 0 }); expect(h.root.mode()).toBe('ordinary'); expect(h.stop).toHaveBeenCalledTimes(1);
  const dispatch = vi.fn(); let held = false; try { h.root.admit(dispatch); } catch (error) { held = error === 0; } expect(held).toBe(true); expect(dispatch).not.toHaveBeenCalled();
});

it('ordinary disposal captures drafts synchronously before the epoch abort and never renews admission', async () => {
  const h = fixture(), order: string[] = [], old = h.root.epoch(); h.stop.mockImplementation(async () => { order.push('drafts'); }); old.signal.addEventListener('abort', () => { order.push('abort'); });
  const disposing = h.root.dispose(); expect(h.root.dispose()).toBe(disposing); expect(order).toEqual(['drafts', 'abort']); expect(h.root.mode()).toBe('retiring');
  expect(() => h.root.admit(() => {})).toThrowError(); expect(() => h.root.source(async () => ({ close() {} }))).toThrowError();
  await disposing; expect(h.root.mode()).toBe('retired'); expect(h.renew).not.toHaveBeenCalled(); expect(() => h.root.assertCleanup(old)).toThrowError();
});
it('disposal clears a private view synchronously and waits actual close before stopping the retained source core', async () => {
  const h = fixture(), gate = deferred<void>(); let visible = true; cleanup.push(() => gate.resolve());
  const entry = h.root.source(async () => ({ close() { visible = false; return gate.promise; } })); await entry.ready;
  const disposing = h.root.dispose(); expect(visible).toBe(false); expect(h.stop).not.toHaveBeenCalled(); expect(h.root.mode()).toBe('retiring');
  gate.resolve(); await disposing; expect(h.stop).toHaveBeenCalledTimes(1); expect(h.renew).not.toHaveBeenCalled(); expect(h.root.mode()).toBe('retired');
});
it('disposing an initial private preparation drains its owned work without allocating or renewing a controller', async () => {
  const h = fixture(), imported = deferred<void>(); cleanup.push(() => imported.resolve()); const ordinary = h.root.admit(async () => { await imported.promise; });
  const create = vi.fn(async () => ({ close() {} })), entry = h.root.target(create), disposing = outcome(h.root.dispose()); imported.resolve(); await ordinary;
  await outcome(entry.ready); expect(await disposing).toMatchObject({ error: { name: 'AbortError' } }); expect(create).not.toHaveBeenCalled(); expect(h.renew).not.toHaveBeenCalled(); expect(h.root.mode()).toBe('retired');
});
it.each([false, null, 0])('disposal preserves private cleanup failure %s while still retiring the ordinary core', async cause => {
  const h = fixture(), entry = h.root.source(async () => ({ async close() { throw cause; } })); await entry.ready;
  expect(await outcome(h.root.dispose())).toEqual({ error: cause }); expect(h.stop).toHaveBeenCalled(); expect(h.root.mode()).toBe('retired'); expect(h.renew).not.toHaveBeenCalled();
});
it('a preparation observer can dispose the published entry before any private factory is dispatched', async () => {
  const h = fixture(), create = vi.fn(async () => ({ close: async () => {} })); let disposing: Promise<void> | null = null;
  h.root.subscribe(mode => { if (mode === 'source-preparing') disposing = h.root.dispose(); });
  const entry = h.root.source(create); await outcome(entry.ready); await outcome(disposing!);
  expect(create).not.toHaveBeenCalled(); expect(h.root.mode()).toBe('retired');
});
