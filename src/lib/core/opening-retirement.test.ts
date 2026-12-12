import { afterEach, expect, it } from 'vitest';
import { OpeningScope } from './opening';

// Source-only proposal: actual scope observation is one prerequisite, not root
// admission or ownership of resources already transferred to a live session.
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const observe = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));

it('logical opening cancellation stays prompt while actual late acquisition and cleanup remain owned', async () => {
  const scope = new OpeningScope(), acquired = deferred<Uint8Array>(), closed = deferred<void>(), bytes = new Uint8Array(32).fill(17);
  cleanup.push(() => { acquired.resolve(bytes); closed.resolve(); });
  let disposed = false, done = false;
  const opening = observe(scope.acquire(() => acquired.promise, value => { value.fill(0); disposed = true; return closed.promise; }));
  scope.cancel(); expect(await opening).toMatchObject({ error: { name: 'AbortError' } });
  const retired = scope.retired().then(() => { done = true; }); await tick(); expect(done).toBe(false); expect(disposed).toBe(false);
  acquired.resolve(bytes); await tick(); expect(disposed).toBe(true); expect(bytes).toEqual(new Uint8Array(32)); expect(done).toBe(false);
  closed.resolve(); await retired; expect(done).toBe(true);
});
it('cancel clears known memory immediately but actual asynchronous cleanup still fences retirement', async () => {
  const scope = new OpeningScope(), close = deferred<void>(), bytes = new Uint8Array(32).fill(17); cleanup.push(() => close.resolve());
  scope.defer(() => close.promise); scope.defer(() => { bytes.fill(0); }); scope.cancel(); expect(bytes).toEqual(new Uint8Array(32));
  let done = false; const retired = scope.retired().then(() => { done = true; }); await tick(); expect(done).toBe(false); close.resolve(); await retired;
});
it.each([false, null, 0])('an actual cleanup rejection %s survives all other cleanup and stays observable', async cause => {
  const scope = new OpeningScope(), close = deferred<void>(), bytes = new Uint8Array(32).fill(17); cleanup.push(() => close.resolve());
  scope.defer(() => { throw cause; }); scope.defer(() => close.promise); scope.defer(() => { bytes.fill(0); });
  scope.cancel(); expect(bytes).toEqual(new Uint8Array(32)); let done = false;
  const retired = observe(scope.retired()).finally(() => { done = true; }); await tick(); expect(done).toBe(false); close.resolve();
  expect(await retired).toEqual({ error: cause }); expect(await observe(scope.retired())).toEqual({ error: cause });
});
it('finish hands off known resources without disposing them and closes actual admission', async () => {
  const abort = new AbortController(), scope = new OpeningScope(abort.signal), bytes = new Uint8Array(32).fill(17);
  await scope.acquire(() => bytes, value => { value.fill(0); }); scope.finish(); await scope.retired(); abort.abort();
  expect(scope.signal.aborted).toBe(false); expect(bytes.some(Boolean)).toBe(true); expect(() => scope.check()).not.toThrow();
  let dispatched = false; expect(() => scope.wait(() => { dispatched = true; })).toThrowError(); expect(dispatched).toBe(false);
});
it('a rejected actual provider after logical cancellation settles physically without inventing cleanup failure', async () => {
  const scope = new OpeningScope(), read = deferred<Uint8Array>(); cleanup.push(() => read.reject(false));
  const opening = observe(scope.wait(() => read.promise)); scope.cancel(); expect(await opening).toMatchObject({ error: { name: 'AbortError' } });
  let done = false; const retired = scope.retired().then(() => { done = true; }); await tick(); expect(done).toBe(false); read.reject(false); await retired;
});
it('abort listener cleanup reentrancy cannot publish retirement before existing cleanup dispatch', async () => {
  const scope = new OpeningScope(), close = deferred<void>(); cleanup.push(() => close.resolve()); scope.defer(() => close.promise);
  scope.signal.addEventListener('abort', () => { scope.defer(() => {}); }); scope.cancel();
  let done = false; const retired = scope.retired().then(() => { done = true; }); await tick(); expect(done).toBe(false); close.resolve(); await retired;
});
it('a synchronous failed provider does not leave a phantom physical owner', async () => {
  const scope = new OpeningScope(); expect(await observe(scope.wait(() => { throw 0; }))).toEqual({ error: 0 }); scope.cancel(); await scope.retired();
});
it('an externally cancelled initial scope has no work to abandon and refuses actual dispatch', async () => {
  const abort = new AbortController(); abort.abort(); const scope = new OpeningScope(abort.signal); await scope.retired();
  let dispatched = false; expect(() => scope.wait(() => { dispatched = true; })).toThrowError(); expect(dispatched).toBe(false);
});
