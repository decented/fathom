import { afterEach, expect, it, vi } from 'vitest';
import type { RuntimePorts } from './runtime-ports';
import type { ProfileRow } from './profiles';

const gate = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('./fathom-loader', () => ({ loadFathom: gate.load }));
import { createRuntime, openProfile } from './runtime';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); gate.load.mockReset(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
const row = { id: 'a'.repeat(32), person: 'b'.repeat(64), device: 'c'.repeat(64), role: 'adult', name: 'synthetic', colour: 'blue', lock: 'none', setup: null } as ProfileRow;
function ports() {
  const actual: Promise<void>[] = [], keyStoreFor = vi.fn(), openStore = vi.fn(), bytes = vi.fn();
  const p = { db: { profile: async () => row }, rng: { bytes }, keyStoreFor, openStore, observeOpeningRetirement: (promise: Promise<void>) => { actual.push(promise); } } as unknown as RuntimePorts;
  return { p, actual, keyStoreFor, openStore, bytes };
}
it('ordinary close stays prompt while its actual core chunk remains owned and no key access starts', async () => {
  const h = ports(), entered = deferred<void>(), imported = deferred<void>(), create = vi.fn();
  gate.load.mockImplementation(async (check: () => void) => { entered.resolve(); await imported.promise; check(); return { openFathom: create }; });
  cleanup.push(() => imported.resolve()); const runtime = createRuntime(h.p), opening = outcome(runtime.openProfile(row)); await entered.promise;
  await runtime.closeProfile(); expect(await opening).toMatchObject({ error: { name: 'AbortError' } }); expect(runtime.current()).toBeNull(); expect(h.actual).toHaveLength(1);
  let done = false; const retired = Promise.all(h.actual).then(() => { done = true; }); await new Promise(resolve => setTimeout(resolve, 0)); expect(done).toBe(false);
  expect(h.keyStoreFor).not.toHaveBeenCalled(); expect(h.openStore).not.toHaveBeenCalled(); expect(h.bytes).not.toHaveBeenCalled(); imported.resolve(); await retired; expect(create).not.toHaveBeenCalled();
});
it('a core chunk failure leaves the real profile namespace unopened and its actual observation settled', async () => {
  const h = ports(), cause = new TypeError('controlled engine chunk failure'); gate.load.mockRejectedValue(cause);
  const result = await outcome(openProfile(row, h.p)); expect('error' in result ? result.error : null).toBe(cause);
  expect(h.keyStoreFor).not.toHaveBeenCalled(); expect(h.openStore).not.toHaveBeenCalled(); expect(h.bytes).not.toHaveBeenCalled(); await Promise.all(h.actual);
});
