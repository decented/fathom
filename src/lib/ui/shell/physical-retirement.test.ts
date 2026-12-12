import { afterEach, expect, it } from 'vitest';
import { createPhysicalRetirement } from './physical-retirement';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const observe = <T>(job: Promise<T>) => job.then(value => ({ value }), error => ({ error }));

it('reserves actual dispatch before a reentrant provider getter can observe quiescence', async () => {
  const owner = createPhysicalRetirement(), gate = deferred<number>(); cleanup.push(() => gate.resolve(42));
  let done = false, drained: Promise<void> | null = null;
  const work = owner.run(() => { drained = owner.drain().then(() => { done = true; }); return gate.promise; });
  await tick(); expect(done).toBe(false); gate.resolve(42); expect(await work).toBe(42); await drained; expect(done).toBe(true);
});
it('a late resource remains owned until its actual close, independently of the logical caller', async () => {
  const owner = createPhysicalRetirement(), acquired = deferred<{ close(): Promise<void> }>(), close = deferred<void>(); cleanup.push(() => { acquired.resolve({ close: () => close.promise }); close.resolve(); });
  const complete = owner.reserve(); let done = false;
  const actual = acquired.promise.then(async handle => { try { await handle.close(); complete(); } catch (error) { complete(true, error); } });
  const drained = owner.drain().then(() => { done = true; }); acquired.resolve({ close: () => close.promise }); await tick(); expect(done).toBe(false);
  close.resolve(); await actual; await drained;
});
it('private handoff waits for every independent actual cleanup owner', async () => {
  const owner = createPhysicalRetirement(), first = deferred<void>(), second = deferred<void>(); cleanup.push(() => { first.resolve(); second.resolve(); });
  owner.watch(first.promise, true); owner.watch(second.promise, true); let done = false; const drained = owner.drain().then(() => { done = true; });
  first.resolve(); await tick(); expect(done).toBe(false); second.resolve(); await drained;
});
it('a handled work failure of zero is still physically settled and creates no permanent cleanup hold', async () => {
  const owner = createPhysicalRetirement(), work = deferred<void>(); cleanup.push(() => work.reject(0));
  const result = observe(owner.run(() => work.promise)); work.reject(0); expect(await result).toEqual({ error: 0 }); await owner.drain();
});
it.each([false, null, 0])('an actual cleanup failure %s remains observable through later private attempts', async cause => {
  const owner = createPhysicalRetirement(), close = deferred<void>(); cleanup.push(() => close.reject(cause)); owner.watch(close.promise, true);
  const result = observe(owner.drain()); close.reject(cause); expect(await result).toEqual({ error: cause }); expect(await observe(owner.drain())).toEqual({ error: cause });
});
it('a first false cleanup failure survives a later zero failure without releasing another active owner', async () => {
  const owner = createPhysicalRetirement(), first = owner.reserve(), second = owner.reserve(); cleanup.push(() => { first(); second(); });
  let done = false; const result = observe(owner.drain()).finally(() => { done = true; }); first(true, false); await tick(); expect(done).toBe(false);
  second(true, 0); expect(await result).toEqual({ error: false });
});
it('a synchronous provider failure leaves no phantom owner and preserves its logical cause', async () => {
  const owner = createPhysicalRetirement(); expect(await observe(owner.run(() => { throw 0; }))).toEqual({ error: 0 }); await owner.drain();
});
it('an abandoned actual cleanup rejection remains observed and cannot become private success', async () => {
  const owner = createPhysicalRetirement(), close = deferred<void>(); cleanup.push(() => close.reject(false)); void owner.run(() => close.promise, true);
  close.reject(false); await tick(); expect(await observe(owner.drain())).toEqual({ error: false });
});
