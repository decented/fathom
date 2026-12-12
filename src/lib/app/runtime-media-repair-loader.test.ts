import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runtimeMediaFixture, MEDIA } from '../../../test/fixtures/runtime-media';
import { turn } from '../../../test/fixtures/runtime-outbox';
import { retireRuntimeOutbox } from './runtime';
import { createRuntimeMediaRepair } from './runtime-media-repair';

type Module = typeof import('./runtime-media-repair');
const loader = vi.hoisted(() => vi.fn());
vi.mock('./runtime-media-repair-loader', () => ({ loadRuntimeMediaRepair: (...args: unknown[]) => loader(...args) }));
const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(() => { loader.mockReset(); loader.mockResolvedValue({ createRuntimeMediaRepair }); });
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });
function deferred<T>() { let resolve!: (value: T) => void, reject!: (cause: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), error => ({ error }));
async function fixture() {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom();
  const queue = await core.outbox().read(); const options = { expectedRecord: core.snapshot()!.ledger.record.eventId,
    configurationRevision: queue.configuration.revision, endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true as const };
  return { ...f, core, start: () => f.session.repairMedia(options) };
}

it.each(['cancel', 'Source', 'hidden', 'offline', 'record'] as const)('retains cold module ownership through %s and cannot revive its constructor', async mode => {
  const f = await fixture(), imported = deferred<Module>(), entered = deferred<void>(), create = vi.fn(createRuntimeMediaRepair);
  loader.mockImplementationOnce(() => { entered.resolve(); return imported.promise; });
  const operation = f.start(); let physical = false; const settled = operation.settled.then(() => { physical = true; }); let stopped: Promise<void> | null = null;
  let competing!: ReturnType<typeof f.start>, answered = false;
  try {
    await entered.promise;
    if (mode === 'cancel') operation.cancel();
    else if (mode === 'Source') stopped = retireRuntimeOutbox(f.tab.runtime);
    else if (mode === 'record') await f.h.mode(f.core, 1);
    else f.tab.env.set(mode === 'hidden' ? { visible: false } : { online: false });
    expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    if (mode === 'hidden') f.tab.env.set({ visible: true }); if (mode === 'offline') f.tab.env.set({ online: true });
    await turn(); expect(physical).toBe(false); expect(create).not.toHaveBeenCalled();
    // A competing repair is refused while Source retires the network, and otherwise queues behind the draining one.
    competing = f.start(); void competing.result.then(() => { answered = true; }); await turn();
    if (mode === 'Source') expect(await competing.result).toMatchObject({ kind: 'refused', reason: 'closed' }); else expect(answered).toBe(false);
    expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
  } finally { imported.resolve({ createRuntimeMediaRepair: create }); await settled; await stopped; }
  await competing.settled; expect(create).not.toHaveBeenCalled();
});

it('fences the cold module factory getter before invoking its returned constructor', async () => {
  const f = await fixture(), create = vi.fn(createRuntimeMediaRepair); let stopped: Promise<void> | null = null;
  loader.mockResolvedValueOnce({ get createRuntimeMediaRepair() { stopped = retireRuntimeOutbox(f.tab.runtime); return create; } });
  const operation = f.start(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await operation.settled; await stopped;
  expect(create).not.toHaveBeenCalled(); expect(f.h.attachments).toEqual([]); expect(f.h.sends).toEqual([]);
});

it.each([false, 0, undefined, null, ''])('holds exact cold loader failure %s without reopening admission', async cause => {
  const f = await fixture(); loader.mockRejectedValueOnce(cause);
  const operation = f.start(), settled = outcome(operation.settled);
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'storage-error' }); expect(await settled).toEqual({ error: cause });
  const next = f.start(); expect(await next.result).toMatchObject({ kind: 'refused', reason: 'busy' }); await next.settled;
  expect(loader).toHaveBeenCalledOnce(); expect(f.h.errors[0]).toBe(cause);
  expect(await outcome(retireRuntimeOutbox(f.tab.runtime))).toEqual({ error: cause }); expect(f.h.attachments).toEqual([]);
});

it('keeps a late raw loader rejection distinct from already published cancellation', async () => {
  const f = await fixture(), imported = deferred<Module>(), entered = deferred<void>(); loader.mockImplementationOnce(() => { entered.resolve(); return imported.promise; });
  const operation = f.start(), settled = outcome(operation.settled); await entered.promise; operation.cancel();
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); imported.reject(0);
  expect(await settled).toEqual({ error: 0 }); expect(f.h.errors[0]).toBe(0);
});

it('permits an ordinary same-record save during import and lets the actual child reserve its cut', async () => {
  const f = await fixture(), imported = deferred<Module>(), entered = deferred<void>(); loader.mockImplementationOnce(() => { entered.resolve(); return imported.promise; });
  const operation = f.start(); await entered.promise;
  try { await f.h.save(f.session); } finally { imported.resolve({ createRuntimeMediaRepair }); }
  expect(await operation.result).toMatchObject({ kind: 'finished', remotePossession: 'unverified' }); await operation.settled;
  expect(f.h.sends).toHaveLength(1); expect(f.h.sends[0]!.input.payload.kind).toBe('blob');
});

it.each([false, 0, undefined, null, ''])('holds exact factory getter failure %s before Core or transport preparation', async cause => {
  const f = await fixture(), prepare = vi.spyOn(f.core, 'prepareMediaRepair');
  loader.mockResolvedValueOnce({ get createRuntimeMediaRepair(): typeof createRuntimeMediaRepair { throw cause; } });
  const operation = f.start(), settled = outcome(operation.settled);
  expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'storage-error' }); expect(await settled).toEqual({ error: cause });
  expect(prepare).not.toHaveBeenCalled(); expect(f.h.attachments).toEqual([]); expect(f.h.errors[0]).toBe(cause);
  const next = f.start(); expect(await next.result).toMatchObject({ kind: 'refused', reason: 'busy' }); await next.settled;
});
