import { afterEach, expect, it, vi } from 'vitest';
import { runtimeMediaFixture, MEDIA } from '../../../test/fixtures/runtime-media';
import { turn } from '../../../test/fixtures/runtime-outbox';
import { createRuntimeOutboxCoordinator, type RuntimeOutboxLeasePorts } from './runtime-outbox';
import type { BlobUploadAuthOperation } from '../core/sync/blob-upload-auth-types';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

/** Actual Runtime choice/Core/crypto; controlled transport and origin facilities
 * are negative adapter witnesses, with no native-origin or server ACK claim. */
async function harness() {
  const f = await runtimeMediaFixture(cleanup), core = f.session.fathom();
  const configuration = (await core.outbox().read()).configuration;
  const options = Object.freeze({ expectedRecord: core.snapshot()!.ledger.record.eventId, configurationRevision: configuration.revision,
    endpoint: MEDIA, sha256: f.media.sha256Hex, publishHeldMediaCiphertext: true as const });
  const release = vi.fn(async () => {}), errors: unknown[] = [], observed: Promise<void>[] = [];
  const coordinator = createRuntimeOutboxCoordinator();
  const ports: RuntimeOutboxLeasePorts = { current: () => core, mediaChoice: value => value === core && f.session.mediaConsentState() === 'record',
    clock: f.h.clock, timers: f.h.clock, env: f.tab.env,
    async acquireNetwork() { return { release }; },
    async load(attachment) { f.h.attachments.push(attachment); return f.h.transport(); },
    observe(actual) { observed.push(actual); }, onError(cause) { errors.push(cause); } };
  const lease = coordinator.lease(ports); coordinator.select(lease); cleanup.push(() => lease.close().catch(() => {}));
  return { ...f, core, options, release, errors, observed, coordinator, lease, ports, start: () => lease.repairMedia(options) };
}

it('adopts both actual Core authentication promises before cancellation callbacks run', async () => {
  const h = await harness(), begin = h.core.beginBlobUploadAuthentication, fields: string[] = [], abortedAfter: string[][] = [];
  let operation!: ReturnType<typeof h.start>;
  vi.spyOn(h.core, 'beginBlobUploadAuthentication').mockImplementation((token, signal) => {
    const actual = begin.call(h.core, token, signal);
    signal!.addEventListener('abort', () => { abortedAfter.push([...fields]); }, { once: true });
    return Object.defineProperties({}, {
      result: { get() { fields.push('result'); operation.cancel(); return actual.result; } },
      settled: { get() { fields.push('settled'); return actual.settled; } },
    }) as BlobUploadAuthOperation;
  });
  h.h.setSend(async (input, signal) => {
    if (!input.authorizeUpload) throw Error('actual prepared blob has no upload capability');
    const credential = await input.authorizeUpload(signal);
    return credential.kind === 'signed' ? { kind: 'accepted' } : { kind: 'unavailable', reason: 'authorization-unavailable' };
  });
  operation = h.start();
  try {
    expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await turn();
    expect(fields).toEqual(['result', 'settled']); expect(abortedAfter).toEqual([['result', 'settled']]);
  } finally { operation.cancel(); await operation.settled; }
  expect(h.release).toHaveBeenCalledOnce(); expect(h.errors).toEqual([]);
});

function deferred<T>() { let resolve!: (value: T) => void, reject!: (cause: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const outcome = <T>(value: Promise<T>) => value.then(value => ({ value }), error => ({ error }));

it.each(['readAll', 'blob'] as const)('retains actual Core %s work and origin admission after cancellation', async name => {
  const h = await harness(), entered = deferred<void>(), gate = deferred<void>(), store = h.h.stores.mum, actual = store[name].bind(store);
  let preparing = false; const prepare = h.core.prepareMediaRepair;
  vi.spyOn(h.core, 'prepareMediaRepair').mockImplementation(async options => { preparing = true; try { return await prepare.call(h.core, options); } finally { preparing = false; } });
  const read = vi.spyOn(store, name).mockImplementation((async (...args: unknown[]) => {
    const value = await Reflect.apply(actual, undefined, args); if (preparing) { entered.resolve(); await gate.promise; } return value;
  }) as never);
  const operation = h.start(); let physical = false; const settled = operation.settled.then(() => { physical = true; });
  const keys = vi.fn(() => { throw Error('competing input stays inert while queued'); }); let competing!: ReturnType<typeof h.start>;
  try {
    await entered.promise; operation.cancel(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await turn();
    expect(physical).toBe(false); expect(h.release).not.toHaveBeenCalled(); expect(h.h.attachments).toEqual([]); expect(h.h.sends).toEqual([]);
    // The media lane queues the next repair behind the draining one; its input is not even inspected yet.
    competing = h.lease.repairMedia(new Proxy({}, { ownKeys: keys }) as never); let answered = false; void competing.result.then(() => { answered = true; });
    await turn(); expect(answered).toBe(false); expect(keys).not.toHaveBeenCalled();
  } finally { gate.resolve(); await settled; read.mockRestore(); }
  expect(await competing.result).toMatchObject({ kind: 'refused', reason: 'permission-required' }); await competing.settled;
  expect(h.release).toHaveBeenCalledOnce(); const next = h.start(); expect((await next.result).kind).toBe('finished'); await next.settled;
});

it('joins actual AUTH physical settlement and transport close before releasing origin', async () => {
  const h = await harness(), begin = h.core.beginBlobUploadAuthentication, entered = deferred<void>(), auth = deferred<void>(), closing = deferred<void>();
  vi.spyOn(h.core, 'beginBlobUploadAuthentication').mockImplementation((token, signal) => {
    const actual = begin.call(h.core, token, signal); entered.resolve();
    return { result: actual.result, settled: actual.settled.then(() => auth.promise) };
  });
  h.h.setRetire(() => closing.promise);
  h.h.setSend(async (input, signal) => { await input.authorizeUpload!(signal); return { kind: 'accepted' }; });
  const operation = h.start(); let physical = false; const settled = operation.settled.then(() => { physical = true; });
  try {
    await entered.promise; operation.cancel(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await turn();
    expect(physical).toBe(false); expect(h.release).not.toHaveBeenCalled(); closing.resolve(); await turn();
    expect(physical).toBe(false); expect(h.release).not.toHaveBeenCalled();
  } finally { auth.resolve(); closing.resolve(); await settled; }
  expect(h.release).toHaveBeenCalledOnce(); expect(h.errors).toEqual([]);
});

it.each([false, 0, undefined, null, ''])('retains exact AUTH getter failure %s and owns its other physical promise', async cause => {
  const h = await harness(), begin = h.core.beginBlobUploadAuthentication, entered = deferred<void>(), gate = deferred<void>();
  let captures = 0;
  vi.spyOn(h.core, 'beginBlobUploadAuthentication').mockImplementation((token, signal) => {
    const actual = begin.call(h.core, token, signal);
    return { get result(): BlobUploadAuthOperation['result'] { throw cause; }, get settled() { captures++; entered.resolve(); return actual.settled.then(() => gate.promise); } };
  });
  h.h.setSend(async (input, signal) => { await input.authorizeUpload!(signal); return { kind: 'accepted' }; });
  const operation = h.start(), settled = outcome(operation.settled); let physical = false; void settled.then(() => { physical = true; });
  try {
    await entered.promise; expect(await operation.result).toMatchObject({ kind: 'refused' }); await turn();
    expect(captures).toBe(1); expect(physical).toBe(false); expect(h.release).not.toHaveBeenCalled();
  } finally { gate.resolve(); }
  expect(await settled).toEqual({ error: cause }); expect(h.errors[0]).toBe(cause); expect(h.release).not.toHaveBeenCalled();
  const next = h.start(); expect(await next.result).toMatchObject({ kind: 'refused', reason: 'busy' }); await next.settled;
});

it('accepts only one actual authentication callback and never supplies a private token to the transport', async () => {
  const h = await harness(), begin = vi.spyOn(h.core, 'beginBlobUploadAuthentication');
  h.h.setSend(async (input, signal) => {
    expect(Reflect.ownKeys(input).sort()).toEqual(['authorizeUpload', 'endpoint', 'payload']);
    const values = await Promise.all([input.authorizeUpload!(signal), input.authorizeUpload!(signal)]);
    expect(values.map(value => value.kind)).toEqual(['signed', 'unavailable']); return { kind: 'accepted' };
  });
  const operation = h.start(); expect((await operation.result).kind).toBe('finished'); await operation.settled;
  expect(begin).toHaveBeenCalledOnce(); expect(h.release).toHaveBeenCalledOnce();
});

it('adopts a reentrant actual AUTH return before running native abort callbacks', async () => {
  const h = await harness(), begin = h.core.beginBlobUploadAuthentication, fields: string[] = [], abortedAfter: string[][] = [];
  let operation!: ReturnType<typeof h.start>;
  vi.spyOn(h.core, 'beginBlobUploadAuthentication').mockImplementation((token, signal) => {
    const actual = begin.call(h.core, token, signal);
    signal!.addEventListener('abort', () => { abortedAfter.push([...fields]); }, { once: true });
    operation.cancel();
    return Object.defineProperties({}, {
      result: { get() { fields.push('result'); return actual.result; } },
      settled: { get() { fields.push('settled'); return actual.settled; } },
    }) as BlobUploadAuthOperation;
  });
  h.h.setSend(async (input, signal) => { await input.authorizeUpload!(signal); return { kind: 'accepted' }; });
  operation = h.start();
  try {
    expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await turn();
    expect(fields).toEqual(['result', 'settled']); expect(abortedAfter).toEqual([['result', 'settled']]);
  } finally { operation.cancel(); await operation.settled; }
  expect(h.release).toHaveBeenCalledOnce(); expect(h.errors).toEqual([]);
});

it('fences receipt completion after an outcome getter cancels the actual operation', async () => {
  const h = await harness(), port = h.core.outbox(), complete = vi.spyOn(port, 'complete'); let operation!: ReturnType<typeof h.start>;
  h.h.setSend(async () => ({ get kind() { operation.cancel(); return 'accepted' as const; } }));
  operation = h.start(); expect(await operation.result).toMatchObject({ kind: 'refused', reason: 'cancelled' }); await operation.settled;
  expect(complete).not.toHaveBeenCalled(); expect(h.release).toHaveBeenCalledOnce();
});
