import { afterEach, expect, it, vi } from 'vitest';
import { createPhysicalRetirement } from './physical-retirement';
import { createSetupLifecycle } from './setup-lifecycle';

const cleanup: (() => void | Promise<void>)[] = [], unblock: (() => void)[] = [];
afterEach(async () => { for (const finish of unblock.splice(0)) finish(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
function fixture() {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement();
  const stop = vi.fn(async () => {}), signers = vi.fn(async () => {}), renew = vi.fn();
  const root = createSetupLifecycle({ work, resources, stopOrdinary: stop, retireSigners: signers, renewOrdinary: renew });
  return { root, work, resources, stop, signers, renew };
}

it('source transfer admission drains actual ordinary resources before creating a separate private controller', async () => {
  const h = fixture(), old = h.root.epoch(), core = deferred(), lateImport = deferred(), lease = deferred();
  unblock.push(() => { core.resolve(); lateImport.resolve(); lease.resolve(); });
  const releaseCore = h.resources.reserve(), releaseLease = h.resources.reserve();
  h.stop.mockImplementation(async () => { await core.promise; releaseCore(); });
  void lease.promise.then(() => releaseLease());
  let late = false;
  const ordinary = h.root.admit(async () => { await lateImport.promise; late = true; });
  const factory = vi.fn(async function (this: void, ...args: unknown[]) {
    return { close: async () => {}, args, receiver: this };
  });
  expect(h.stop).not.toHaveBeenCalled(); expect(h.signers).not.toHaveBeenCalled();
  const entry = h.root.sourceTransfer(factory); cleanup.push(() => entry.close().catch(() => {}));
  expect(h.root.mode()).toBe('source-preparing'); expect(old.signal.aborted).toBe(true);
  expect(() => h.root.admit(() => {})).toThrowError(); expect(() => h.root.assertLive(old)).toThrowError();
  expect(() => h.root.assertCleanup(old)).not.toThrow();
  await tick(); expect(factory).not.toHaveBeenCalled(); core.resolve(); await tick(); expect(factory).not.toHaveBeenCalled();
  lateImport.resolve(); await ordinary; await tick(); expect(factory).not.toHaveBeenCalled();
  expect(late).toBe(true); lease.resolve();
  const actual = await entry.ready;
  expect(actual.args).toEqual([entry.signal]); expect(actual.receiver).toBeUndefined();
  expect(h.signers).toHaveBeenCalledTimes(2); expect(h.root.mode()).toBe('source');
  expect(() => h.root.assertCleanup(old)).toThrowError();
  await entry.close(); expect(h.renew).toHaveBeenCalledTimes(1); expect(h.root.epoch()).not.toBe(old);
});

it('source transfer cannot enter until the retained source ceremony has physically closed', async () => {
  const h = fixture(), gate = deferred(); unblock.push(() => gate.resolve());
  const ceremony = h.root.source(async () => ({ close: () => gate.promise })); await ceremony.ready;
  const factory = vi.fn(async () => ({ close: async () => {} }));
  expect(() => h.root.sourceTransfer(factory)).toThrowError();
  const closing = ceremony.close(); await tick(); expect(() => h.root.sourceTransfer(factory)).toThrowError();
  expect(h.stop).not.toHaveBeenCalled(); expect(factory).not.toHaveBeenCalled();
  gate.resolve(); await closing;
  const entry = h.root.sourceTransfer(factory); cleanup.push(() => entry.close().catch(() => {}));
  await entry.ready; expect(h.stop).toHaveBeenCalledTimes(1); await entry.close();
});

it('source transfer starts ordinary draft cleanup before epoch abort and repeats SDK retirement after late imports', async () => {
  const h = fixture(), old = h.root.epoch(), imported = deferred(), sdkClose = deferred(), order: string[] = [];
  unblock.push(() => { imported.resolve(); sdkClose.resolve(); });
  h.stop.mockImplementation(async () => { order.push('draft-start'); });
  old.signal.addEventListener('abort', () => { order.push('epoch-abort'); });
  let acquired = false;
  h.signers.mockImplementation(async () => { if (acquired) await sdkClose.promise; });
  const ordinary = h.root.admit(async () => { await imported.promise; acquired = true; });
  const factory = vi.fn(async () => ({ close: async () => {} }));
  const entry = h.root.sourceTransfer(factory); cleanup.push(() => entry.close().catch(() => {}));
  expect(order).toEqual(['draft-start', 'epoch-abort']);
  imported.resolve(); await ordinary; await tick();
  expect(h.signers).toHaveBeenCalledTimes(2); expect(factory).not.toHaveBeenCalled();
  sdkClose.resolve(); await entry.ready; await entry.close();
});

it('source transfer close owns one actual child cleanup before ordinary renewal and reentrant callers share completion', async () => {
  const h = fixture(), gate = deferred(); unblock.push(() => gate.resolve()); let visible = true;
  const entry = h.root.sourceTransfer(async () => ({ close() { visible = false; return gate.promise; } }));
  await entry.ready; let nested: Promise<void> | undefined;
  entry.signal.addEventListener('abort', () => { nested = entry.close(); });
  const closing = entry.close(); let done = false; void closing.then(() => { done = true; });
  expect(nested).toBe(closing); expect(entry.close()).toBe(closing); expect(visible).toBe(false);
  await tick(); expect(done).toBe(false); expect(h.renew).not.toHaveBeenCalled();
  expect(() => h.root.admit(() => {})).toThrowError();
  gate.resolve(); await closing; expect(h.renew).toHaveBeenCalledTimes(1); expect(h.root.mode()).toBe('ordinary');
});

it('source transfer cancellation retains actual ordinary retirement without dispatching its new factory', async () => {
  const h = fixture(), gate = deferred(); unblock.push(() => gate.resolve()); h.stop.mockImplementation(() => gate.promise);
  const factory = vi.fn(async () => ({ close: async () => {} })), entry = h.root.sourceTransfer(factory);
  const closing = outcome(entry.close()); let done = false; void closing.then(() => { done = true; });
  await tick(); expect(done).toBe(false); expect(factory).not.toHaveBeenCalled(); expect(h.renew).not.toHaveBeenCalled();
  gate.resolve(); expect(await outcome(entry.ready)).toMatchObject({ error: { name: 'AbortError' } });
  await closing; expect(factory).not.toHaveBeenCalled(); expect(h.renew).toHaveBeenCalledTimes(1);
});

it('source transfer owns a late acquired child through actual close after cancellation', async () => {
  const h = fixture(), entered = deferred(), acquired = deferred<{ close(): Promise<void> }>(), gate = deferred();
  const close = vi.fn(() => gate.promise);
  unblock.push(() => { acquired.resolve({ close }); gate.resolve(); });
  const entry = h.root.sourceTransfer(async () => { entered.resolve(); return acquired.promise; });
  await entered.promise; const closing = outcome(entry.close()); let done = false; void closing.then(() => { done = true; });
  acquired.resolve({ close }); await tick();
  expect(close).toHaveBeenCalledTimes(1); expect(done).toBe(false); expect(h.renew).not.toHaveBeenCalled();
  gate.resolve(); expect(await outcome(entry.ready)).toMatchObject({ error: { name: 'AbortError' } });
  await closing; expect(close).toHaveBeenCalledTimes(1); expect(h.renew).toHaveBeenCalledTimes(1);
});

it.each([false, null, 0, undefined])('source transfer preserves first ordinary retirement failure %s through later SDK failure', async cause => {
  const h = fixture(); h.stop.mockRejectedValue(cause); h.signers.mockRejectedValue('later-sdk');
  const factory = vi.fn(async () => ({ close: async () => {} })), entry = h.root.sourceTransfer(factory);
  expect(await outcome(entry.ready)).toEqual({ error: cause }); expect(factory).not.toHaveBeenCalled();
  expect(await outcome(entry.close())).toEqual({ error: cause });
});

it.each([false, null, 0, undefined])('source transfer retains actual child cleanup failure %s as a hold on later ordinary entry', async cause => {
  const h = fixture(), entry = h.root.sourceTransfer(async () => ({ close: async () => { throw cause; } })); await entry.ready;
  expect(await outcome(entry.close())).toEqual({ error: cause });
  const ordinary = vi.fn(); let rejected = false;
  try { h.root.admit(ordinary); } catch (error) { rejected = Object.is(error, cause); }
  expect(rejected).toBe(true); expect(ordinary).not.toHaveBeenCalled();
  const factory = vi.fn(async () => ({ close: async () => {} })), next = h.root.sourceTransfer(factory);
  expect(await outcome(next.ready)).toEqual({ error: cause }); await outcome(next.close()); expect(factory).not.toHaveBeenCalled();
});

it('source transfer disposal owns physical preparation without allocating a child or renewing ordinary entry', async () => {
  const h = fixture(), gate = deferred(); unblock.push(() => gate.resolve()); h.stop.mockImplementation(() => gate.promise);
  const factory = vi.fn(async () => ({ close: async () => {} })), entry = h.root.sourceTransfer(factory);
  const disposing = outcome(h.root.dispose()); let done = false; void disposing.then(() => { done = true; });
  await tick(); expect(done).toBe(false); expect(factory).not.toHaveBeenCalled();
  gate.resolve(); await outcome(entry.ready); expect(await disposing).toMatchObject({ error: { name: 'AbortError' } });
  expect(h.root.mode()).toBe('retired'); expect(h.renew).not.toHaveBeenCalled();
});

it('source transfer readiness observer cancellation cannot disclose a closed child', async () => {
  const h = fixture(), close = vi.fn(async () => {}); let entry!: ReturnType<typeof h.root.sourceTransfer<{ close(): Promise<void> }>>;
  h.root.subscribe(mode => { if (mode === 'source') void entry.close().catch(() => {}); });
  entry = h.root.sourceTransfer(async () => ({ close }));
  expect(await outcome(entry.ready)).toMatchObject({ error: { name: 'AbortError' } });
  await outcome(entry.close()); expect(close).toHaveBeenCalledTimes(1); expect(h.renew).toHaveBeenCalledTimes(1);
});
