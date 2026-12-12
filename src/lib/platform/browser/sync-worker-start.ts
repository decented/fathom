import type { SyncWorkerEndpoint } from './sync-worker-host';
import { RelayPhysicalWork } from '../../core/sync/relay-physical';
import { SYNC_WORKER_CSP } from './sync-worker-policy';
import { SyncWorkerRetirementError } from './sync-worker-retirement';

export type SyncNativeWorker = Pick<Worker, 'postMessage' | 'addEventListener' | 'removeEventListener' | 'terminate'>;
export interface SyncWorkerStartPorts {
  pageUrl(): string;
  fetch(input: string, init: RequestInit): Promise<Response>;
  createWorker(url: string, options: WorkerOptions): SyncNativeWorker;
}
/** Actual cleanup-call bodies only; never native thread or network-pool retirement. */
export interface OwnedSyncWorkerEndpoint extends SyncWorkerEndpoint { readonly cleanupSettled: Promise<void> }
export interface OwnedSyncWorkerStartup {
  readonly result: Promise<OwnedSyncWorkerEndpoint>;
  readonly settled: Promise<void>;
}
export interface SyncWorkerStarter {
  (entryUrl: string, signal: AbortSignal): Promise<SyncWorkerEndpoint>;
  beginOwned(entryUrl: string, signal: AbortSignal): OwnedSyncWorkerStartup;
}
const JAVASCRIPT_MIME = /^(?:text|application)\/javascript(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const isWeb = (url: URL): boolean => url.protocol === 'https:' || url.protocol === 'http:';
/** The desktop target only (the shell serves the embedded app from `fathom://localhost` on Linux and macOS; on Windows it is `https://fathom.localhost`, which is a web page and takes the
 * ordinary rule): a page of a non-web scheme may start an entry of the very same scheme and host (`host` includes any port). A URL of a non-special scheme has the opaque origin "null",
 * so `origin` cannot be compared there; protocol and host are. The web and Android builds never take this branch (the comparison is against the pinned build constant, so it folds away). */
const sameDesktopScheme = (page: URL, entry: URL): boolean => import.meta.env.VITE_FATHOM_TARGET === 'desktop'
  && !isWeb(page) && page.host !== '' && entry.protocol === page.protocol && entry.host === page.host;
const sameOriginAsset = (page: URL, entry: URL): boolean => (isWeb(page) && isWeb(entry) && entry.origin === page.origin) || sameDesktopScheme(page, entry);
const cancelled = (): DOMException => new DOMException('Worker startup cancelled', 'AbortError');

/** The caller supplies its fixed imported Vite worker asset, never user-provided input.
 * Header preflight is a deployment check, not attestation of the subsequent Worker fetch.
 */
export function createSyncWorkerStarter(ports: SyncWorkerStartPorts): SyncWorkerStarter {
  function beginOwned(entryUrl: string, signal: AbortSignal): OwnedSyncWorkerStartup {
    const startup = new RelayPhysicalWork(), cleanup = new RelayPhysicalWork();
    // Publish reservations before any page, fetch, signal or constructor callbacks.
    const releaseStartup = startup.reserve(), releaseConstruction = cleanup.reserve();
    let worker: SyncNativeWorker | null = null;
    let disposed = false, disposing = false, terminationAttempted = false, terminationFailed = false, abortHook = false;
    const removals = new Set<() => void>();
    const bestEffort = (fn: () => void): void => { try { fn(); } catch { /* uncertainty already retained; continue cleanup */ } };
    function removeAbortHook(): void {
      abortHook = false;
      void cleanup.observe(() => signal.removeEventListener('abort', abort), true);
    }
    function dispose(): void {
      if (disposing) return;
      if (disposed && (!worker || terminationAttempted) && removals.size === 0 && !abortHook) {
        if (terminationFailed) throw new SyncWorkerRetirementError();
        return;
      }
      const release = cleanup.reserve();
      disposed = true; disposing = true;
      try {
        if (abortHook) {
          bestEffort(removeAbortHook);
        }
        for (const remove of [...removals]) bestEffort(remove);
        removals.clear();
        // An entered constructor may return its exact handle after reentrant abort.
        if (worker && !terminationAttempted) {
          terminationAttempted = true;
          try {
            const actual = cleanup.observe(() => worker!.terminate(), true);
            void actual.catch(() => { terminationFailed = true; });
          } catch { terminationFailed = true; }
        }
      } finally { disposing = false; cleanup.finish(); release(); }
      if (terminationFailed) throw new SyncWorkerRetirementError();
    }
    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    void aborted.catch(() => {});
    function abort(): void {
      try { dispose(); rejectAbort(cancelled()); }
      catch { rejectAbort(new SyncWorkerRetirementError()); }
    }
    function check(): void { if (signal.aborted || disposed) throw cancelled(); }
    function listen(types: readonly string[], listener: EventListener): () => void {
      if (disposed) return () => {};
      const release = cleanup.reserve();
      let revoked = false;
      const added: { type: string; returned: boolean; removed: boolean }[] = [];
      const removeOne = (row: typeof added[number], again = false): void => {
        if (!row.returned || (row.removed && !again)) return;
        row.removed = true;
        void cleanup.observe(() => worker!.removeEventListener(row.type, listener), true);
      };
      const remove = (): void => {
        if (revoked) return;
        revoked = true; removals.delete(remove);
        for (const row of added) bestEffort(() => removeOne(row));
      };
      removals.add(remove);
      try {
        for (const type of types) {
          if (disposed || revoked) break;
          const row = { type, returned: false, removed: false };
          // Lookup can revoke authority too. Reserve before lookup; do not invoke
          // the returned method after revocation.
          const method = cleanup.call(() => worker!.addEventListener);
          if (disposed || revoked) break;
          added.push(row);
          let returned: unknown;
          try {
            void cleanup.observe(() => {
              returned = method.call(worker, type, listener);
              return Promise.resolve(returned).then(() => {
                // Unexpected asynchronous registration owns its actual body too.
                if (returned !== undefined && revoked) removeOne(row, true);
              });
            }, true);
          } finally {
            row.returned = true;
            if (disposed || revoked) bestEffort(() => removeOne(row));
          }
        }
        return remove;
      } catch (reason) { remove(); throw reason; }
      finally { release(); }
    }
    const result = (async (): Promise<OwnedSyncWorkerEndpoint> => {
      let transferred = false;
      try {
        check();
        const page = new URL(ports.pageUrl()), entry = new URL(entryUrl, page);
        if (!sameOriginAsset(page, entry) || entry.username || entry.password || entry.hash) {
          throw new Error('Sync worker must be a fixed same-origin HTTP asset');
        }
        check();
        // Install before fetch; a callback-bearing registration may itself abort.
        const addAbort = cleanup.call(() => signal.addEventListener);
        check();
        abortHook = true;
        const registration = cleanup.observe(() => {
          const returned = addAbort.call(signal, 'abort', abort, { once: true });
          if (disposed) { abortHook = true; removeAbortHook(); }
          return Promise.resolve(returned).then(() => {
            if (returned !== undefined && disposed) { abortHook = true; removeAbortHook(); }
          });
        }, true);
        void startup.observe(() => registration, true);
        check();
        const url = entry.href;
        const fetch = startup.call(() => ports.fetch);
        check();
        let raw: Promise<Response>;
        try { raw = fetch.call(ports, url, { method: 'GET', credentials: 'omit', cache: 'no-cache', redirect: 'error', mode: 'same-origin', signal }); }
        catch (reason) { startup.fail(reason); throw reason; }
        const actual = startup.observe(() => Promise.resolve(raw).then(response => {
          // Adopt every actual Response, including an abort-resistant late result.
          // Body cancellation has independent ownership; it need not delay result.
          try { void startup.observe(() => response.body?.cancel(), true); }
          catch { /* exact cleanup uncertainty is retained in startup.settled */ }
          return response;
        }));
        const response = await Promise.race([actual, aborted]);
        check();
        // Exact comparison rejects duplicate, combined and expanded enforced policy.
        if (response.status !== 200 || response.redirected || response.url !== url
          || response.type === 'opaque' || response.type === 'opaqueredirect'
          || !JAVASCRIPT_MIME.test(response.headers.get('content-type') ?? '')
          || response.headers.get('content-security-policy')?.trim() !== SYNC_WORKER_CSP) {
          throw new Error('Sync worker deployment headers are invalid');
        }
        check();
        const createWorker = cleanup.call(() => ports.createWorker);
        check();
        try { worker = cleanup.call(() => createWorker.call(ports, url, { type: 'module', credentials: 'omit', name: 'fathom-sync' })); }
        catch (reason) { startup.fail(reason); throw reason; }
        check();
        const endpoint: OwnedSyncWorkerEndpoint = {
          cleanupSettled: cleanup.settled,
          post(message, transfer) {
            if (disposed || signal.aborted) throw new Error('Sync worker is terminated');
            const release = cleanup.reserve();
            try {
              const post = cleanup.call(() => worker!.postMessage);
              const actualTransfer = transfer ? [...transfer] : undefined;
              if (disposed || signal.aborted) throw new Error('Sync worker is terminated');
              void cleanup.observe(() => Reflect.apply(post, worker, actualTransfer ? [message, actualTransfer] : [message]), true);
            } finally { release(); }
          },
          onMessage(fn) { return listen(['message'], (event: Event) => { if (!disposed) fn((event as MessageEvent<unknown>).data); }); },
          onFailure(fn) { return listen(['error', 'messageerror'], () => { if (!disposed) fn(); }); },
          terminate: dispose,
        };
        transferred = true;
        return endpoint;
      } catch (reason) {
        dispose(); // fixed public retirement failure takes precedence over logical failure
        throw reason;
      } finally {
        if (!transferred) {
          // A failed/late constructor cannot transfer cleanup to an endpoint caller.
          void startup.observe(() => cleanup.settled, true);
        }
        releaseConstruction(); startup.finish(); releaseStartup();
      }
    })();
    void result.catch(() => {});
    return { result, settled: startup.settled };
  }
  return Object.assign((entryUrl: string, signal: AbortSignal) => beginOwned(entryUrl, signal).result, { beginOwned });
}

export function startSyncWorker(entryUrl: string, signal: AbortSignal): Promise<SyncWorkerEndpoint> {
  return createSyncWorkerStarter({
    pageUrl: () => location.href,
    fetch: (input, init) => fetch(input, init),
    createWorker: (url, options) => new Worker(url, options),
  })(entryUrl, signal);
}
