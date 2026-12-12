import { afterEach, expect, it, vi } from 'vitest';
import { OpeningScope } from '../core/opening';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.doUnmock('../core/session'); vi.resetModules(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
it('an already cancelled opening does not even load its session engine', async () => {
  vi.resetModules(); const loaded = vi.fn(); vi.doMock('../core/session', () => { loaded(); return { openFathom: vi.fn() }; });
  const { loadFathom } = await import('./fathom-loader'), scope = new OpeningScope(); scope.cancel();
  expect(await outcome(loadFathom(() => scope.check()))).toMatchObject({ error: { name: 'AbortError' } }); expect(loaded).not.toHaveBeenCalled();
});
it('actual engine import remains owned after prompt cancellation and never publishes a late factory', async () => {
  vi.resetModules(); const entered = deferred<void>(), imported = deferred<void>(), create = vi.fn();
  vi.doMock('../core/session', async () => { entered.resolve(); await imported.promise; return { openFathom: create }; });
  const { loadFathom } = await import('./fathom-loader'), scope = new OpeningScope(); cleanup.push(() => imported.resolve());
  const opening = outcome(scope.wait(() => loadFathom(() => scope.check()))); await entered.promise; scope.cancel();
  expect(await opening).toMatchObject({ error: { name: 'AbortError' } }); let done = false; const retired = scope.retired().then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 0)); expect(done).toBe(false); imported.resolve(); await retired; expect(create).not.toHaveBeenCalled();
});
it('a failed actual engine import preserves its load cause without starting a session', async () => {
  vi.resetModules(); const cause = new TypeError('controlled engine chunk failure'); vi.doMock('../core/session', () => { throw cause; });
  const { loadFathom } = await import('./fathom-loader'), scope = new OpeningScope();
  const observed = await outcome(loadFathom(() => scope.check())); expect(observed).toHaveProperty('error');
  const error = 'error' in observed ? observed.error : null;
  // Vitest wraps an actual mock-module evaluation failure once; the loader
  // must preserve that actual rejection and its original evaluation cause.
  expect(error).toBeInstanceOf(Error); expect((error as Error).cause).toBe(cause);
});
