import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createPhysicalRetirement } from './physical-retirement';
import { createSetupLifecycle } from './setup-lifecycle';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));

it('retires ordinary network permission after reserving Source intent and before observers or old work drain', async () => {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), raw = deferred(), oldWork = deferred(), observed: boolean[] = [];
  let revoked = false, nestedRefused = false, root!: ReturnType<typeof createSetupLifecycle>;
  const retire = vi.fn(() => { revoked = true; try { root.source(async () => ({ close() {} })); } catch { nestedRefused = true; } return raw.promise; });
  const deps = { work, resources, stopOrdinary: vi.fn(), retireSigners: async () => {}, renewOrdinary() {}, retireOrdinaryNetwork: retire };
  root = createSetupLifecycle(deps); root.subscribe(() => observed.push(revoked));
  const epoch = root.epoch(), persistent = resources.reserve(), admitted = root.admit(() => oldWork.promise), create = vi.fn(async () => ({ close() {} }));
  const entry = root.source(create);
  try {
    expect(retire).toHaveBeenCalledTimes(1); expect(nestedRefused).toBe(true); expect(observed[0]).toBe(true);
    await setImmediate(); expect(create).not.toHaveBeenCalled(); raw.resolve(); await setImmediate(); expect(create).not.toHaveBeenCalled();
    oldWork.resolve(); await admitted; await entry.ready; expect(epoch.signal.aborted).toBe(false); expect(deps.stopOrdinary).not.toHaveBeenCalled();
  } finally { raw.resolve(); oldWork.resolve(); await admitted; await outcome(entry.ready); await outcome(entry.close()); persistent(); }
});

it.each([false, 0, null, undefined, ''])('retains exact intent-retirement failure %s and never allocates Source', async cause => {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), retire = vi.fn(() => { throw cause; });
  const deps = { work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {}, retireOrdinaryNetwork: retire };
  const root = createSetupLifecycle(deps), create = vi.fn(async () => ({ close() {} })), entry = root.source(create);
  try { expect(await outcome(entry.ready)).toEqual({ error: cause }); expect(create).not.toHaveBeenCalled(); }
  finally { await outcome(entry.close()); }
  expect(() => root.admit(() => {})).toThrow();
});

it('waits the actual retirement return after prompt Source cancellation', async () => {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), raw = deferred();
  const deps = { work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {}, retireOrdinaryNetwork: () => raw.promise };
  const root = createSetupLifecycle(deps), create = vi.fn(async () => ({ close() {} })), entry = root.source(create); let finished = false;
  const closing = outcome(entry.close()).then(value => { finished = true; return value; });
  try { await setImmediate(); expect(finished).toBe(false); expect(create).not.toHaveBeenCalled(); }
  finally { raw.resolve(); await closing; }
  expect(create).not.toHaveBeenCalled();
});

it('starts ordinary draft close synchronously while the separate intent retirement is still pending', async () => {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), raw = deferred(), order: string[] = [];
  const deps = { work, resources, stopOrdinary() { order.push('draft-close'); }, retireSigners: async () => {}, renewOrdinary() {}, retireOrdinaryNetwork() { order.push('retire-network'); return raw.promise; } };
  const root = createSetupLifecycle(deps), epoch = root.epoch(); epoch.signal.addEventListener('abort', () => order.push('epoch-abort'));
  const entry = root.target(async () => ({ close() {} }));
  try { expect(order).toEqual(['retire-network', 'draft-close', 'epoch-abort']); }
  finally { raw.resolve(); await outcome(entry.ready); await outcome(entry.close()); }
});

it('retires ordinary permission before disposal observers and retains the raw retirement', async () => {
  const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), raw = deferred(); let revoked = false, completed = false;
  const deps = { work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary() {}, retireOrdinaryNetwork() { revoked = true; return raw.promise; } };
  const root = createSetupLifecycle(deps), observed: boolean[] = []; root.subscribe(() => observed.push(revoked)); const closing = root.dispose().then(() => { completed = true; });
  try { expect(observed[0]).toBe(true); await setImmediate(); expect(completed).toBe(false); }
  finally { raw.resolve(); await closing; }
});

it('a Source ceremony that keeps the Runtime resumes ordinary network on close; a Target renews it instead', async () => {
  for (const kind of ['source', 'target'] as const) {
    const work = createPhysicalRetirement(), resources = createPhysicalRetirement(), resume = vi.fn(), renew = vi.fn();
    const deps = { work, resources, stopOrdinary() {}, retireSigners: async () => {}, renewOrdinary: renew, retireOrdinaryNetwork: async () => {}, resumeOrdinaryNetwork: resume };
    const root = createSetupLifecycle(deps), entry = root[kind](async () => ({ close() {} }));
    await outcome(entry.ready); expect(resume).not.toHaveBeenCalled();
    await outcome(entry.close());
    if (kind === 'source') { expect(resume).toHaveBeenCalledTimes(1); expect(renew).not.toHaveBeenCalled(); }
    else { expect(resume).not.toHaveBeenCalled(); expect(renew).toHaveBeenCalledTimes(1); }
  }
});
