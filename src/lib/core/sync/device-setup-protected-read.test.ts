import { afterEach, expect, it, vi } from 'vitest';
import { metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { inProcessLocks, memoryKeyStore, type KeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { DeviceSetupReads } from './device-setup-store';
import { DeviceSetupProtectedRead } from './device-setup-protected-read';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
function harness(source: KeyStore = memoryKeyStore()) {
  const scope = new OpeningScope(), store = memoryStore(), reads = new DeviceSetupReads(store, scope, () => {});
  const reader = new DeviceSetupProtectedRead({ source, reads, scope, check() {} });
  cleanup.push(async () => { await reader.close(); scope.cancel(); await store.close(); }); return { reader, source, scope, reads };
}
it('owns exact provider bytes, clears the raw result, and retains returned bytes until physical retirement', async () => {
  const raw = new Uint8Array(32).fill(7), h = harness({ get: async () => raw, put: async () => {}, delete: async () => {} });
  const value = (await h.reader.get(metaKeyName))!; expect(value).toEqual(new Uint8Array(32).fill(7)); expect(value).not.toBe(raw); expect(raw).toEqual(new Uint8Array(32));
  h.scope.cancel(); expect(value).toEqual(new Uint8Array(32).fill(7)); await h.reader.close(); expect(value).toEqual(new Uint8Array(32));
});
it('uses intrinsic array dimensions and copies without invoking provider length, slice, fill or iterator overrides', async () => {
  const raw = new Uint8Array(32).fill(9), callback = vi.fn(() => { throw Error('provider override ran'); });
  Object.defineProperties(raw, { length: { get: callback }, slice: { value: callback }, fill: { value: callback }, [Symbol.iterator]: { value: callback } });
  const h = harness({ get: async () => raw, put: async () => {}, delete: async () => {} }), owned = (await h.reader.get('root:owned'))!;
  expect(owned).toEqual(new Uint8Array(32).fill(9)); expect(callback).not.toHaveBeenCalled(); expect(Uint8Array.prototype.every.call(raw, value => value === 0)).toBe(true);
  await h.reader.close(); expect(owned).toEqual(new Uint8Array(32));
});
it('bounds intrinsic bytes before allocating and retains the first scope failure before the shared failed-meter diagnostic', async () => {
  const raw = new Uint8Array(8 * 1024 * 1024 + 1).fill(1), get = vi.fn(async () => raw);
  Object.defineProperties(raw, { length: { value: 2 }, slice: { value: () => new Uint8Array(2) } });
  const h = harness({ get, put: async () => {}, delete: async () => {} });
  await expect(h.reader.get('roots:owned')).rejects.toMatchObject({ reason: 'scope-too-large' });
  await expect(h.reader.get('roots:later')).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(get).toHaveBeenCalledTimes(1);
  expect(Uint8Array.prototype.every.call(raw, value => value === 0)).toBe(true);
});
for (const name of [metaKeyName, 'root:owned', 'epoch:owned']) it(`refuses malformed actual ${name} dimensions despite a forged 32-byte length`, async () => {
  const raw = new Uint8Array(64).fill(3), get = vi.fn(async () => raw); Object.defineProperty(raw, 'length', { value: 32 });
  const h = harness({ get, put: async () => {}, delete: async () => {} }); await expect(h.reader.get(name)).rejects.toMatchObject({ reason: 'invalid-local-state' });
  expect(Uint8Array.prototype.every.call(raw, value => value === 0)).toBe(true); await expect(h.reader.get(name)).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(get).toHaveBeenCalledTimes(1);
});
it('keeps the caller writer held through a late actual provider result after cancellation and close', async () => {
  const entered = deferred<void>(), physical = deferred<Uint8Array | null>(), get = vi.fn(() => { entered.resolve(); return physical.promise; });
  const h = harness({ get, put: async () => {}, delete: async () => {} }), locks = inProcessLocks();
  let settled = false, read!: Promise<Uint8Array | null>;
  const running = locks.withLock('actual-target-writer', async () => { read = h.reader.get('root:owned'); void read.catch(() => {}); await entered.promise; await h.reader.close(); });
  await entered.promise; h.scope.cancel(); void running.then(() => { settled = true; });
  expect(await locks.tryHold('actual-target-writer')).toBeNull(); await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false);
  const raw = new Uint8Array(32).fill(7); physical.resolve(raw); await expect(read).rejects.toMatchObject({ name: 'AbortError' }); await running;
  expect(raw).toEqual(new Uint8Array(32)); const hold = await locks.tryHold('actual-target-writer'); expect(hold).not.toBeNull(); hold!.release();
});
it('retires synchronously and shares one actual drain when close is called repeatedly before a provider settles', async () => {
  const entered = deferred<void>(), physical = deferred<Uint8Array | null>(), h = harness({ get: () => { entered.resolve(); return physical.promise; }, put: async () => {}, delete: async () => {} });
  const read = h.reader.get('root:owned'); void read.catch(() => {}); await entered.promise;
  const closing = h.reader.close(); expect(h.reader.close()).toBe(closing); await expect(h.reader.get('root:later')).rejects.toMatchObject({ reason: 'invalid-local-state' });
  const raw = new Uint8Array(32).fill(1); physical.resolve(raw); await expect(read).rejects.toMatchObject({ reason: 'invalid-local-state' }); await closing; expect(raw).toEqual(new Uint8Array(32));
});
it('refuses a fulfilled physical acquire when close falls between its final copy check and buffer adoption', async () => {
  const source = memoryKeyStore(), h = harness(source), raw = new Uint8Array(32).fill(7);
  vi.spyOn(source, 'get').mockImplementation(async () => { queueMicrotask(() => queueMicrotask(() => { void h.reader.close(); })); return raw; });
  await expect(h.reader.get('root:owned')).rejects.toMatchObject({ reason: 'invalid-local-state' });
  await h.reader.close(); expect(raw).toEqual(new Uint8Array(32));
});
for (const failure of [undefined, null, false, 0, '']) it(`retains a falsy first actual provider error (${String(failure)}) before later dispatch`, async () => {
  const get = vi.fn(async () => { throw failure; }), h = harness({ get, put: async () => {}, delete: async () => {} });
  const outcome = (promise: Promise<unknown>) => promise.then(() => ({ ok: true }), error => ({ ok: false, error }));
  expect(await outcome(h.reader.get('root:owned'))).toEqual({ ok: false, error: failure });
  expect(await outcome(h.reader.get('root:later'))).toEqual({ ok: false, error: failure }); expect(get).toHaveBeenCalledTimes(1);
});
it('fences an actual protected get getter that cancels the logical scope before dispatch', async () => {
  const source = memoryKeyStore(), h = harness(source), dispatch = vi.fn(async () => new Uint8Array(32));
  Object.defineProperty(source, 'get', { get() { h.scope.cancel(); return dispatch; } });
  await expect(h.reader.get('root:owned')).rejects.toMatchObject({ name: 'AbortError' }); expect(dispatch).not.toHaveBeenCalled();
});
it('rejects write/delete before any provider dispatch and latches the refusal synchronously', async () => {
  const source = memoryKeyStore(), get = vi.spyOn(source, 'get'), put = vi.spyOn(source, 'put'), remove = vi.spyOn(source, 'delete'), h = harness(source);
  const write = h.reader.put(), read = h.reader.get('root:later'); await expect(write).rejects.toMatchObject({ reason: 'invalid-local-state' }); await expect(read).rejects.toMatchObject({ reason: 'invalid-local-state' });
  await expect(h.reader.delete()).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(get).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
});
