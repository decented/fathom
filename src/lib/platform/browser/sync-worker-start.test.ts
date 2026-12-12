import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSyncWorkerStarter, type SyncNativeWorker } from './sync-worker-start';
import { SYNC_WORKER_CSP } from './sync-worker-policy';

const PAGE = 'https://fathom.example/calendar';
const ASSET = 'https://fathom.example/_app/immutable/workers/sync.worker-abc.js';
function response(options: { status?: number; mime?: string; policy?: string | null; url?: string; redirected?: boolean } = {}): Response {
  const headers = new Headers({ 'Content-Type': options.mime ?? 'text/javascript; charset=utf-8' });
  if (options.policy !== null) headers.set('Content-Security-Policy', options.policy ?? SYNC_WORKER_CSP);
  const result = new Response('/* no executed preflight body */', { status: options.status ?? 200, headers });
  Object.defineProperty(result, 'url', { value: options.url ?? ASSET });
  Object.defineProperty(result, 'redirected', { value: options.redirected ?? false });
  return result;
}
class FakeWorker extends EventTarget {
  postMessage = vi.fn();
  terminate = vi.fn();
  listeners = new Map<string, number>();
  override addEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean): void {
    super.addEventListener(type, callback, options);
    this.listeners.set(type, (this.listeners.get(type) ?? 0) + 1);
  }
  override removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean): void {
    super.removeEventListener(type, callback, options);
    this.listeners.set(type, (this.listeners.get(type) ?? 0) - 1);
  }
}
function fixture() {
  const worker = new FakeWorker(), controller = new AbortController();
  const fetch = vi.fn(async (_input: string, _init: RequestInit) => response());
  const createWorker = vi.fn((_url: string, _options: WorkerOptions): SyncNativeWorker => worker);
  const start = createSyncWorkerStarter({ pageUrl: () => PAGE, fetch, createWorker });
  return { worker, controller, fetch, createWorker, start };
}
const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('fixed network worker startup', () => {
  it('preflights exact asset with no credentials, no cached fallback or redirect then creates only module worker', async () => {
    const f = fixture();
    const endpoint = await f.start('/_app/immutable/workers/sync.worker-abc.js', f.controller.signal);
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(ASSET, {
      method: 'GET', credentials: 'omit', cache: 'no-cache', redirect: 'error', mode: 'same-origin', signal: f.controller.signal,
    });
    expect(f.createWorker).toHaveBeenCalledExactlyOnceWith(ASSET, { type: 'module', credentials: 'omit', name: 'fathom-sync' });
    const message = vi.fn(), failure = vi.fn();
    const offMessage = endpoint.onMessage(message), offFailure = endpoint.onFailure(failure);
    f.worker.dispatchEvent(new MessageEvent('message', { data: { type: 'fixture' } }));
    f.worker.dispatchEvent(new Event('error')); f.worker.dispatchEvent(new Event('messageerror'));
    expect(message).toHaveBeenCalledExactlyOnceWith({ type: 'fixture' }); expect(failure).toHaveBeenCalledTimes(2);
    offMessage(); offMessage(); offFailure(); offFailure();
    expect([...f.worker.listeners.values()]).toEqual([0, 0, 0]);
    endpoint.terminate(); endpoint.terminate();
    expect(f.worker.terminate).toHaveBeenCalledOnce();
  });

  it.each([
    'https://other.example/worker.js', 'https://fathom.example:444/worker.js',
    'https://name:secret@fathom.example/worker.js', 'https://fathom.example/worker.js#fragment',
    'blob:https://fathom.example/id', 'data:text/javascript,postMessage(1)', 'javascript:alert(1)',
  ])('rejects nonfixed or cross-origin entry %s before any fetch', async (url) => {
    const f = fixture(); await expect(f.start(url, f.controller.signal)).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.createWorker).not.toHaveBeenCalled();
  });

  it.each([
    { policy: null }, { policy: '' }, { policy: SYNC_WORKER_CSP + ', ' + SYNC_WORKER_CSP },
    { policy: SYNC_WORKER_CSP.replace('https: wss:', '*') },
    { policy: SYNC_WORKER_CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'") },
    { policy: SYNC_WORKER_CSP + '; report-uri /csp' },
    { policy: SYNC_WORKER_CSP.replace("worker-src 'none'", "worker-src 'self'") },
    { mime: 'text/html' }, { mime: 'text/javascript, application/javascript' },
    { mime: 'application/javascript; charset=utf-8; foo=bar' },
    { status: 201 }, { status: 404 }, { redirected: true }, { url: 'https://other.example/worker.js' },
  ])('refuses missing, combined, broad or ambiguous policy and invalid response $policy $mime $status $url', async (options) => {
    const f = fixture(); f.fetch.mockResolvedValue(response(options));
    await expect(f.start(ASSET, f.controller.signal)).rejects.toThrow('deployment headers');
    expect(f.createWorker).not.toHaveBeenCalled();
  });

  it('accepts the exact policy with application/javascript UTF8 and preserves fixed query bytes', async () => {
    const f = fixture(), url = ASSET + '?worker_file&type=module';
    f.fetch.mockResolvedValue(response({ mime: 'application/javascript; charset="UTF-8"', url }));
    const endpoint = await f.start(url, f.controller.signal);
    expect(f.createWorker.mock.calls[0]![0]).toBe(url); endpoint.terminate();
  });

  it('does not substitute report-only for the required enforced policy', async () => {
    const f = fixture(), result = response({ policy: null }); result.headers.set('Content-Security-Policy-Report-Only', SYNC_WORKER_CSP);
    f.fetch.mockResolvedValue(result);
    await expect(f.start(ASSET, f.controller.signal)).rejects.toThrow(); expect(f.createWorker).not.toHaveBeenCalled();
  });

  it('does not fetch after prior cancellation and promptly rejects even an abort-resistant fetch', async () => {
    const f = fixture(); f.controller.abort();
    await expect(f.start(ASSET, f.controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.fetch).not.toHaveBeenCalled();
    const other = fixture(); let resolve!: (value: Response) => void;
    other.fetch.mockImplementation(() => new Promise<Response>((done) => { resolve = done; }));
    const startup = other.start(ASSET, other.controller.signal); other.controller.abort();
    await expect(startup).rejects.toMatchObject({ name: 'AbortError' });
    resolve(response()); await tick(); expect(other.createWorker).not.toHaveBeenCalled();
  });

  it('rejects abort after response resolution before creating a worker', async () => {
    const f = fixture(); f.fetch.mockImplementation(async () => { f.controller.abort(); return response(); });
    await expect(f.start(ASSET, f.controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.createWorker).not.toHaveBeenCalled();
  });

  it('terminates a worker returned after its constructor synchronously triggers cancellation', async () => {
    const f = fixture(); f.createWorker.mockImplementation(() => { f.controller.abort(); return f.worker; });
    await expect(f.start(ASSET, f.controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.worker.terminate).toHaveBeenCalledOnce();
  });

  it('keeps lifetime cancellation, removes every listener and makes termination idempotent', async () => {
    const f = fixture(), endpoint = await f.start(ASSET, f.controller.signal);
    const message = vi.fn(), failure = vi.fn(); endpoint.onMessage(message); endpoint.onFailure(failure);
    f.controller.abort(); endpoint.terminate();
    f.worker.dispatchEvent(new MessageEvent('message', { data: 'late' })); f.worker.dispatchEvent(new Event('error'));
    expect(message).not.toHaveBeenCalled(); expect(failure).not.toHaveBeenCalled();
    expect([...f.worker.listeners.values()]).toEqual([0, 0, 0]);
    expect(f.worker.terminate).toHaveBeenCalledOnce();
    expect(() => endpoint.post({ type: 'cancel', scope: { protocol: 5, instance: 'a'.repeat(32), revision: 'record', build: 'build' }, request: 'request-1' })).toThrow('terminated');
    endpoint.onMessage(message); endpoint.onFailure(failure); expect([...f.worker.listeners.values()]).toEqual([0, 0, 0]);
  });

  it('removes cancellation hook when fetch or construction fails', async () => {
    for (const failure of ['fetch', 'worker']) {
      const f = fixture(), remove = vi.spyOn(f.controller.signal, 'removeEventListener');
      if (failure === 'fetch') f.fetch.mockRejectedValue(new Error('fetch failed'));
      else f.createWorker.mockImplementation(() => { throw new Error('worker failed'); });
      await expect(f.start(ASSET, f.controller.signal)).rejects.toThrow('failed');
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
      f.controller.abort(); expect(f.worker.terminate).not.toHaveBeenCalled();
    }
  });
});

describe('native worker ownership barrier', () => {
  it('forwards actual ArrayBuffer transfers and detaches the exact body', async () => {
    const f = fixture(), endpoint = await f.start(ASSET, f.controller.signal);
    f.worker.postMessage.mockImplementation((message, transfer: Transferable[]) => structuredClone(message, { transfer }));
    const body = new Uint8Array([1, 2, 3]).buffer;
    endpoint.post({ type: 'upload', scope: { protocol: 5, instance: 'a'.repeat(32), revision: 'r', build: 'b' }, request: 'r-1', endpoint: 'https://media.example', sha256: 'a'.repeat(64), declaredSize: 3, body }, [body]);
    expect(body.byteLength).toBe(0); expect(f.worker.postMessage.mock.calls[0]![1]).toHaveLength(1); endpoint.terminate();
  });
  it('surfaces failed native termination after cleaning every listener and never claims success on repeat', async () => {
    const f = fixture(), endpoint = await f.start(ASSET, f.controller.signal);
    endpoint.onMessage(() => {}); endpoint.onFailure(() => {});
    f.worker.terminate.mockImplementation(() => { throw Error('secret provider error'); });
    expect(() => endpoint.terminate()).toThrow('retirement could not be established');
    expect(() => endpoint.terminate()).toThrow('retirement could not be established');
    expect(f.worker.terminate).toHaveBeenCalledOnce(); expect([...f.worker.listeners.values()]).toEqual([0, 0, 0]);
  });
  it('does not mask failed retirement of a constructor returning after cancellation as ordinary abort', async () => {
    const f = fixture(); f.worker.terminate.mockImplementation(() => { throw Error('native failure'); });
    f.createWorker.mockImplementation(() => { f.controller.abort(); return f.worker; });
    await expect(f.start(ASSET, f.controller.signal)).rejects.toMatchObject({ name: 'SyncWorkerRetirementError' });
  });
});

describe('desktop target: the shell serves the app from its own scheme', () => {
  const SHELL_PAGE = 'fathom://localhost/log', SHELL_ASSET = 'fathom://localhost/_app/immutable/workers/sync.worker-abc.js';
  const shell = () => {
    const worker = new FakeWorker(), controller = new AbortController();
    const fetch = vi.fn(async (_input: string, _init: RequestInit) => response({ url: SHELL_ASSET }));
    const createWorker = vi.fn((_url: string, _options: WorkerOptions): SyncNativeWorker => worker);
    return { controller, fetch, createWorker, start: createSyncWorkerStarter({ pageUrl: () => SHELL_PAGE, fetch, createWorker }) };
  };
  afterEach(() => vi.unstubAllEnvs());

  it('starts the entry of its own scheme and host, with every other check unchanged', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const f = shell();
    await f.start('/_app/immutable/workers/sync.worker-abc.js', f.controller.signal);
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(SHELL_ASSET, { method: 'GET', credentials: 'omit', cache: 'no-cache', redirect: 'error', mode: 'same-origin', signal: f.controller.signal });
    expect(f.createWorker).toHaveBeenCalledExactlyOnceWith(SHELL_ASSET, { type: 'module', credentials: 'omit', name: 'fathom-sync' });
  });

  it.each([
    'fathom://other/worker.js', 'fathom://localhost:81/worker.js', 'other://localhost/worker.js', 'https://localhost/worker.js', 'http://localhost/worker.js',
    'fathom://name:secret@localhost/worker.js', 'fathom://localhost/worker.js#fragment', 'blob:fathom://localhost/id', 'data:text/javascript,postMessage(1)', 'javascript:alert(1)',
  ])('still rejects %s before any fetch', async (url) => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const f = shell(); await expect(f.start(url, f.controller.signal)).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.createWorker).not.toHaveBeenCalled();
  });

  it('rejects a response whose policy header is not exact', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const f = shell(); f.fetch.mockResolvedValue(response({ url: SHELL_ASSET, policy: SYNC_WORKER_CSP + '; report-uri /csp' }));
    await expect(f.start('/_app/immutable/workers/sync.worker-abc.js', f.controller.signal)).rejects.toThrow();
    expect(f.createWorker).not.toHaveBeenCalled();
  });

  it.each(['web', 'android', ''])('target %j never takes the branch: a page of a custom scheme is refused before any fetch', async (target) => {
    vi.stubEnv('VITE_FATHOM_TARGET', target);
    const f = shell(); await expect(f.start('/_app/immutable/workers/sync.worker-abc.js', f.controller.signal)).rejects.toThrow('fixed same-origin HTTP asset');
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.createWorker).not.toHaveBeenCalled();
  });

  it('a web page cannot start an entry of another scheme in the desktop build', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const f = fixture(); await expect(f.start('fathom://localhost/worker.js', f.controller.signal)).rejects.toThrow();
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it('refuses an entry on a different host of the same scheme', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const f = shell(); await expect(f.start('fathom://elsewhere/_app/immutable/workers/sync.worker-abc.js', f.controller.signal)).rejects.toThrow('fixed same-origin HTTP asset');
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.createWorker).not.toHaveBeenCalled();
  });

  it('a web page starts its own same-origin entry as before, and the Windows origin takes the ordinary rule', async () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'desktop');
    const asset = 'https://fathom.localhost/_app/immutable/workers/sync.worker-abc.js';
    const fetch = vi.fn(async (_input: string, _init: RequestInit) => response({ url: asset }));
    const createWorker = vi.fn((_url: string, _options: WorkerOptions): SyncNativeWorker => new FakeWorker());
    const start = createSyncWorkerStarter({ pageUrl: () => 'https://fathom.localhost/log', fetch, createWorker });
    await start('/_app/immutable/workers/sync.worker-abc.js', new AbortController().signal);
    expect(createWorker).toHaveBeenCalledExactlyOnceWith(asset, { type: 'module', credentials: 'omit', name: 'fathom-sync' });
    const other = fixture(); await expect(other.start('https://elsewhere.example/worker.js', other.controller.signal)).rejects.toThrow();
    expect(other.fetch).not.toHaveBeenCalled();
  });
});
