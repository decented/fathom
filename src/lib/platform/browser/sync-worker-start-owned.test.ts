import { describe, expect, it, vi } from 'vitest';
import { createSyncWorkerStarter, type SyncNativeWorker, type SyncWorkerStartPorts } from './sync-worker-start';
import { SYNC_WORKER_CSP } from './sync-worker-policy';

const PAGE = 'https://fathom.example/calendar';
const ASSET = 'https://fathom.example/_app/immutable/workers/sync.worker-owned.js';
function response(): Response {
  const result = new Response('/* preflight only */', { headers: { 'Content-Type': 'text/javascript', 'Content-Security-Policy': SYNC_WORKER_CSP } });
  Object.defineProperty(result, 'url', { value: ASSET });
  return result;
}
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture() {
  const controller = new AbortController();
  const worker: SyncNativeWorker = { postMessage: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), terminate: vi.fn() };
  const ports: SyncWorkerStartPorts = { pageUrl: () => PAGE, fetch: vi.fn(async () => response()), createWorker: vi.fn(() => worker) };
  return { controller, worker, ports };
}

describe('owned actual Worker startup', () => {
  it('exposes a separate private startup observation before entering callbacks', () => {
    const f = fixture(), start = createSyncWorkerStarter(f.ports);
    expect(typeof (start as unknown as Record<string, unknown>).beginOwned).toBe('function');
  });
  it('cancels the actual late Response body after prompt logical cancellation', async () => {
    const f = fixture(); let deliver!: (value: Response) => void;
    f.ports.fetch = () => new Promise<Response>(yes => { deliver = yes; });
    const result = createSyncWorkerStarter(f.ports)(ASSET, f.controller.signal);
    f.controller.abort(); await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    const late = response(), cancel = vi.spyOn(late.body!, 'cancel');
    deliver(late); await tick();
    expect(cancel).toHaveBeenCalledOnce(); expect(f.ports.createWorker).not.toHaveBeenCalled();
  });
  it('does not invoke a constructor returned by a getter that revoked startup', async () => {
    const f = fixture(), create = vi.fn(() => f.worker);
    Object.defineProperty(f.ports, 'createWorker', { get() { f.controller.abort(); return create; } });
    await expect(createSyncWorkerStarter(f.ports)(ASSET, f.controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(create).not.toHaveBeenCalled(); expect(f.worker.terminate).not.toHaveBeenCalled();
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function observation(promise: Promise<void>) {
  const state: { phase: string; reason?: unknown } = { phase: 'pending' };
  void promise.then(() => { state.phase = 'settled'; }, reason => { state.phase = 'failed'; state.reason = reason; });
  return state;
}
function owned(f: ReturnType<typeof fixture>) { return createSyncWorkerStarter(f.ports).beginOwned(ASSET, f.controller.signal); }

describe('actual startup and endpoint cleanup are independent', () => {
  it('keeps actual fetch and then actual late body cancellation owned after logical abort', async () => {
    const f = fixture(), fetch = deferred<Response>(), body = deferred<void>();
    f.ports.fetch = () => fetch.promise;
    const start = owned(f), state = observation(start.settled);
    f.controller.abort(); await expect(start.result).rejects.toMatchObject({ name: 'AbortError' });
    await tick(); expect(state.phase).toBe('pending');
    const late = response(); vi.spyOn(late.body!, 'cancel').mockImplementation(() => body.promise);
    fetch.resolve(late); await tick(); expect(state.phase).toBe('pending');
    body.resolve(); await start.settled; expect(f.ports.createWorker).not.toHaveBeenCalled();
  });
  it('transfers successful endpoint ownership without confusing it with startup or native thread termination', async () => {
    const f = fixture(), body = deferred<void>(), value = response();
    vi.spyOn(value.body!, 'cancel').mockImplementation(() => body.promise); f.ports.fetch = async () => value;
    const start = owned(f), state = observation(start.settled), endpoint = await start.result, cleanup = observation(endpoint.cleanupSettled);
    await tick(); expect(state.phase).toBe('pending'); expect(cleanup.phase).toBe('pending');
    body.resolve(); await start.settled; await tick(); expect(cleanup.phase).toBe('pending');
    endpoint.terminate(); await endpoint.cleanupSettled; expect(f.worker.terminate).toHaveBeenCalledOnce();
  });
  it('waits for an actual asynchronous termination return independently of prompt terminate()', async () => {
    const f = fixture(), stop = deferred<void>(); vi.mocked(f.worker.terminate).mockImplementation(() => stop.promise);
    const start = owned(f), endpoint = await start.result; await start.settled;
    const state = observation(endpoint.cleanupSettled); endpoint.terminate(); endpoint.terminate();
    await tick(); expect(state.phase).toBe('pending'); expect(f.worker.terminate).toHaveBeenCalledOnce();
    stop.resolve(); await endpoint.cleanupSettled;
  });
  it('joins a late constructor handle and its actual termination body after constructor reentry', async () => {
    const f = fixture(), stop = deferred<void>(); vi.mocked(f.worker.terminate).mockImplementation(() => stop.promise);
    f.ports.createWorker = vi.fn(() => { f.controller.abort(); return f.worker; });
    const start = owned(f), state = observation(start.settled);
    await expect(start.result).rejects.toMatchObject({ name: 'AbortError' });
    await tick(); expect(state.phase).toBe('pending'); expect(f.worker.terminate).toHaveBeenCalledOnce();
    stop.resolve(); await start.settled;
  });
  it('joins asynchronous listener-removal and post-call bodies after immediate revocation', async () => {
    const f = fixture(), remove = deferred<void>(), post = deferred<void>();
    vi.mocked(f.worker.removeEventListener).mockImplementation(() => remove.promise);
    vi.mocked(f.worker.postMessage).mockImplementation(() => post.promise);
    const start = owned(f), endpoint = await start.result; await start.settled;
    endpoint.onMessage(() => {}); endpoint.onFailure(() => {});
    endpoint.post({ type: 'shutdown', scope: { protocol: 5, instance: 'a'.repeat(32), revision: 'r', build: 'b' } });
    const state = observation(endpoint.cleanupSettled); endpoint.terminate();
    await tick(); expect(state.phase).toBe('pending'); expect(f.worker.removeEventListener).toHaveBeenCalledTimes(3);
    remove.resolve(); await tick(); expect(state.phase).toBe('pending');
    post.resolve(); await endpoint.cleanupSettled;
  });
  it('owns asynchronous abort-hook removal as part of endpoint cleanup', async () => {
    const f = fixture(), removed = deferred<void>();
    vi.spyOn(f.controller.signal, 'removeEventListener').mockImplementation(() => removed.promise);
    const start = owned(f), endpoint = await start.result; const state = observation(endpoint.cleanupSettled);
    endpoint.terminate(); await tick(); expect(state.phase).toBe('pending');
    removed.resolve(); await endpoint.cleanupSettled;
  });
  it('treats an actual fetch rejection as an ended startup operation', async () => {
    const f = fixture(), fetch = deferred<Response>(); f.ports.fetch = () => fetch.promise;
    const start = owned(f), failure = Error('network ended'); fetch.reject(failure);
    await expect(start.result).rejects.toBe(failure); await start.settled;
    expect(f.worker.terminate).not.toHaveBeenCalled();
  });
  it('does not invent a cleanup failure when a fetch getter revokes admission before returning', async () => {
    const f = fixture(), fetch = vi.fn(async () => response());
    Object.defineProperty(f.ports, 'fetch', { get() { f.controller.abort(); return fetch; } });
    const start = owned(f); await expect(start.result).rejects.toMatchObject({ name: 'AbortError' }); await start.settled;
    expect(fetch).not.toHaveBeenCalled(); expect(f.ports.createWorker).not.toHaveBeenCalled();
  });
  it('does not invent native post uncertainty when its getter revokes authority', async () => {
    const f = fixture(), post = vi.fn();
    Object.defineProperty(f.worker, 'postMessage', { get() { f.controller.abort(); return post; } });
    const start = owned(f), endpoint = await start.result;
    expect(() => endpoint.post({ type: 'shutdown', scope: { protocol: 5, instance: 'a'.repeat(32), revision: 'r', build: 'b' } })).toThrow('terminated');
    await endpoint.cleanupSettled; expect(post).not.toHaveBeenCalled();
  });
  it('removes a listener registered after reentrant cancellation inside registration', async () => {
    const f = fixture(), target = new EventTarget(), listener = vi.fn();
    vi.mocked(f.worker.addEventListener).mockImplementation((type, fn) => { f.controller.abort(); target.addEventListener(type, fn); });
    vi.mocked(f.worker.removeEventListener).mockImplementation((type, fn) => { target.removeEventListener(type, fn); });
    const start = owned(f), endpoint = await start.result; endpoint.onMessage(listener);
    await endpoint.cleanupSettled; target.dispatchEvent(new MessageEvent('message', { data: 'late' }));
    expect(listener).not.toHaveBeenCalled(); expect(f.worker.removeEventListener).toHaveBeenCalledOnce(); expect(f.worker.terminate).toHaveBeenCalledOnce();
  });
  it('joins late asynchronous registration and removes the actual late listener', async () => {
    const f = fixture(), target = new EventTarget(), added = deferred<void>(), observer = vi.fn();
    vi.mocked(f.worker.addEventListener).mockImplementation((type, fn) => added.promise.then(() => { target.addEventListener(type, fn); }));
    vi.mocked(f.worker.removeEventListener).mockImplementation((type, fn) => { target.removeEventListener(type, fn); });
    const start = owned(f), endpoint = await start.result; endpoint.onMessage(observer);
    const state = observation(endpoint.cleanupSettled); endpoint.terminate(); await tick(); expect(state.phase).toBe('pending');
    added.resolve(); await endpoint.cleanupSettled;
    target.dispatchEvent(new MessageEvent('message', { data: 'late' })); expect(observer).not.toHaveBeenCalled();
    expect(f.worker.removeEventListener).toHaveBeenCalledTimes(2);
  });
  it('does not call a native registration returned after getter revocation', async () => {
    const f = fixture(), add = vi.fn();
    Object.defineProperty(f.worker, 'addEventListener', { get() { f.controller.abort(); return add; } });
    const start = owned(f), endpoint = await start.result; endpoint.onFailure(() => {});
    await endpoint.cleanupSettled; expect(add).not.toHaveBeenCalled();
  });
  it('still owns actual body cancellation when response headers reject the deployment', async () => {
    const f = fixture(), body = deferred<void>(), value = response(); value.headers.delete('content-security-policy');
    vi.spyOn(value.body!, 'cancel').mockImplementation(() => body.promise); f.ports.fetch = async () => value;
    const start = owned(f), state = observation(start.settled);
    await expect(start.result).rejects.toThrow('deployment headers'); await tick(); expect(state.phase).toBe('pending');
    body.resolve(); await start.settled; expect(f.ports.createWorker).not.toHaveBeenCalled();
  });
  it.each([false, null, undefined, 0, ''])('retains exact falsy asynchronous body-cancellation uncertainty %s', async reason => {
    const f = fixture(), value = response();
    vi.spyOn(value.body!, 'cancel').mockImplementation(() => Promise.reject(reason)); f.ports.fetch = async () => value;
    const start = owned(f), endpoint = await start.result; await expect(start.settled).rejects.toBe(reason);
    endpoint.terminate(); await endpoint.cleanupSettled;
  });
  it.each([false, null])('retains exact synchronous constructor uncertainty %s independently of logical failure', async reason => {
    const f = fixture(); f.ports.createWorker = () => { throw reason; };
    const start = owned(f); await expect(start.result).rejects.toBe(reason); await expect(start.settled).rejects.toBe(reason);
    expect(f.worker.terminate).not.toHaveBeenCalled();
  });
  it.each([false, null])('retains exact actual asynchronous termination uncertainty %s', async reason => {
    const f = fixture(), stop = deferred<void>(); vi.mocked(f.worker.terminate).mockImplementation(() => stop.promise);
    const start = owned(f), endpoint = await start.result; endpoint.terminate(); stop.reject(reason);
    await expect(endpoint.cleanupSettled).rejects.toBe(reason); await tick();
    expect(() => endpoint.terminate()).toThrow('retirement could not be established'); expect(f.worker.terminate).toHaveBeenCalledOnce();
  });
  it('keeps the first unknown failure sticky while later cleanup bodies still execute', async () => {
    const f = fixture(); vi.mocked(f.worker.removeEventListener).mockImplementation(() => { throw false; });
    vi.mocked(f.worker.terminate).mockImplementation(() => { throw null; });
    const start = owned(f), endpoint = await start.result; endpoint.onFailure(() => {});
    expect(() => endpoint.terminate()).toThrow('retirement could not be established');
    await expect(endpoint.cleanupSettled).rejects.toBe(false);
    expect(f.worker.removeEventListener).toHaveBeenCalledTimes(2); expect(f.worker.terminate).toHaveBeenCalledOnce();
  });
});

describe('abort-hook adoption', () => {
  it('does not register a hook returned after signal getter cancellation', async () => {
    const f = fixture(), add = vi.fn();
    Object.defineProperty(f.controller.signal, 'addEventListener', { get() { f.controller.abort(); return add; } });
    const start = owned(f); await expect(start.result).rejects.toMatchObject({ name: 'AbortError' }); await start.settled;
    expect(add).not.toHaveBeenCalled(); expect(f.ports.fetch).not.toHaveBeenCalled();
  });
  it('removes an abort hook added after reentrant registration cancellation', async () => {
    const f = fixture(), nativeAdd = f.controller.signal.addEventListener.bind(f.controller.signal);
    const remove = vi.spyOn(f.controller.signal, 'removeEventListener');
    vi.spyOn(f.controller.signal, 'addEventListener').mockImplementation((type, listener, options) => {
      f.controller.abort(); nativeAdd(type, listener, options);
    });
    const start = owned(f); await expect(start.result).rejects.toMatchObject({ name: 'AbortError' }); await start.settled;
    expect(remove).toHaveBeenCalledTimes(1); expect(f.ports.fetch).not.toHaveBeenCalled();
  });
});

describe('remaining actual startup failures', () => {
  it('joins actual abort-hook registration without delaying logical endpoint handoff', async () => {
    const f = fixture(), added = deferred<void>();
    const nativeAdd = f.controller.signal.addEventListener.bind(f.controller.signal);
    vi.spyOn(f.controller.signal, 'addEventListener').mockImplementation((type, fn, options) => { nativeAdd(type, fn, options); return added.promise; });
    const start = owned(f), endpoint = await start.result, state = observation(start.settled);
    await tick(); expect(state.phase).toBe('pending'); added.resolve(); await start.settled;
    endpoint.terminate(); await endpoint.cleanupSettled;
  });
  it('settles only after an abort-resistant native fetch actually rejects', async () => {
    const f = fixture(), fetch = deferred<Response>(); f.ports.fetch = () => fetch.promise;
    const start = owned(f), state = observation(start.settled); f.controller.abort();
    await expect(start.result).rejects.toMatchObject({ name: 'AbortError' }); await tick(); expect(state.phase).toBe('pending');
    fetch.reject(Error('actual fetch ended')); await start.settled;
  });
  it('retains actual late body cancellation failure after logical abort', async () => {
    const f = fixture(), fetch = deferred<Response>(), value = response(); f.ports.fetch = () => fetch.promise;
    vi.spyOn(value.body!, 'cancel').mockImplementation(() => { throw false; });
    const start = owned(f); f.controller.abort(); await expect(start.result).rejects.toMatchObject({ name: 'AbortError' });
    fetch.resolve(value); await expect(start.settled).rejects.toBe(false); expect(f.ports.createWorker).not.toHaveBeenCalled();
  });
  it('retains synchronous fetch uncertainty without inventing a Worker', async () => {
    const f = fixture(); f.ports.fetch = () => { throw null; };
    const start = owned(f); await expect(start.result).rejects.toBe(null); await expect(start.settled).rejects.toBe(null);
    expect(f.ports.createWorker).not.toHaveBeenCalled();
  });
  it('retains an actual asynchronous post failure while continuing termination', async () => {
    const f = fixture(), post = deferred<void>(); vi.mocked(f.worker.postMessage).mockImplementation(() => post.promise);
    const start = owned(f), endpoint = await start.result;
    endpoint.post({ type: 'shutdown', scope: { protocol: 5, instance: 'a'.repeat(32), revision: 'r', build: 'b' } });
    endpoint.terminate(); post.reject(false); await expect(endpoint.cleanupSettled).rejects.toBe(false);
    expect(f.worker.terminate).toHaveBeenCalledOnce();
  });
});
