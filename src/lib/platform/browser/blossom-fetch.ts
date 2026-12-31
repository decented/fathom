import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, toHex } from '../../core/bytes';
import { MAX_UPLOAD_CIPHERTEXT_BYTES, MIN_UPLOAD_CIPHERTEXT_BYTES } from '../../core/sync/upload-limits';
import { BLOSSOM_NETWORK_TIMEOUT_MS, BLOSSOM_READ_YIELD_EVERY, BLOSSOM_STALL_TIMEOUT_MS } from './blossom-policy';
import type { BlobFetchOutcome, BlossomFetchInput, BlossomFetchPorts, FetchOperation } from './blossom-fetch-types';
import { cancelBody, cancelReader } from './broken-body';
import { browserEndpointCodec } from './sync-endpoint';

// Spec 05 §6 (M4 task 8): a blob a received entry names is read from the family's media servers with `GET /<sha256>` (BUD-01) and checked against the hash the entry gives.
// One request, no credential. The body is read as a bounded stream into a buffer of the declared size and hashed as it arrives, so a server cannot make it hold more.

class Stopped extends Error {}
class Failure extends Error { constructor(readonly outcome: BlobFetchOutcome) { super('Fetch failed'); } }
const refuse = (note: string): never => { throw new Failure({ kind: 'refused', note }); };
const protocol = (): never => { throw new Failure({ kind: 'error', code: 'protocol' }); };

function statusOutcome(status: number): BlobFetchOutcome | null {
  if (status === 200) return null;
  if (status === 408 || status === 429 || status >= 500 && status <= 599) return { kind: 'error', code: 'connection' };
  if (status >= 400 && status <= 499) return { kind: 'refused', note: `Not served (HTTP ${status})` };
  return { kind: 'error', code: 'protocol' };
}

/** Starts after returning its handle, so the service reserves its slot before any injected callback runs. `settled` also observes every raw operation. */
export function startBlossomFetch(input: BlossomFetchInput, ports: BlossomFetchPorts, signal: AbortSignal): FetchOperation {
  let endpoint = '', hash = '', size = 0, captureFailed = false;
  try { endpoint = input.endpoint; hash = input.sha256; size = input.declaredSize; } catch { captureFailed = true; }
  let resultResolve!: (value: BlobFetchOutcome) => void, settledResolve!: () => void;
  const result = new Promise<BlobFetchOutcome>((resolve) => { resultResolve = resolve; });
  const settled = new Promise<void>((resolve) => { settledResolve = resolve; });
  const cancellation = new AbortController();
  let outcome: BlobFetchOutcome | null = null, runnerDone = false, pending = 0, blocked = false, retired = false;
  let cancelTimer: (() => void) | null = null, stallTimer: (() => void) | null = null, detachSignal: (() => void) | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null, response: Response | null = null, cleaning = false;
  const cleanup = (fn: () => void): void => { try { fn(); } catch { blocked = true; } };
  function maybeSettled(): void {
    if (!retired && outcome && runnerDone && pending === 0 && !reader && !response && !blocked) { retired = true; settledResolve(); }
  }
  function raw<T>(start: () => T | PromiseLike<T>): Promise<T> {
    pending++;
    let started: Promise<T>;
    try { started = Promise.resolve(start()); } catch (error) { started = Promise.reject(error); }
    const observed = started.finally(() => { pending--; maybeSettled(); });
    void observed.catch(() => {}); return observed;
  }
  function cleanResponse(): void {
    if (cleaning) return;
    if (reader) {
      cleaning = true;
      const current = reader;
      void raw(() => cancelReader(current)).then((ended) => { if (!ended) blocked = true; }, () => { blocked = true; }).finally(() => { cleanup(() => current.releaseLock()); reader = null; response = null; maybeSettled(); });
    } else if (response) {
      cleaning = true;
      const current = response;
      void raw(() => cancelBody(current.body)).then((ended) => { if (!ended) blocked = true; }, () => { blocked = true; }).finally(() => { response = null; maybeSettled(); });
    }
  }
  function clearStall(): void { const remove = stallTimer; stallTimer = null; if (remove) cleanup(remove); }
  function finish(value: BlobFetchOutcome): void {
    if (outcome) return;
    outcome = value;
    const remove = cancelTimer; cancelTimer = null; if (remove) cleanup(remove);
    clearStall();
    const detach = detachSignal; detachSignal = null; if (detach) cleanup(detach);
    resultResolve(value);
    // Fetch abort errors an unread response stream. Request its cancellation while it is still readable.
    cleanResponse();
    cleanup(() => cancellation.abort());
    maybeSettled();
  }
  function check(): void { if (outcome) throw new Stopped(); }
  function wait<T>(start: () => T | PromiseLike<T>): Promise<T> {
    check();
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => reject(new Stopped());
      cancellation.signal.addEventListener('abort', abort, { once: true });
      const observed = raw(start);
      observed.then((value) => { cancellation.signal.removeEventListener('abort', abort); if (outcome) reject(new Stopped()); else resolve(value); },
        (error: unknown) => { cancellation.signal.removeEventListener('abort', abort); reject(outcome ? new Stopped() : error); });
      if (outcome) abort();
    });
  }
  /** `wait` for something the server owes (its response, the next piece of the body): a server silent for this long has stalled, however much of the ceiling is left. */
  async function fromServer<T>(start: () => T | PromiseLike<T>): Promise<T> {
    const remove = ports.timers.schedule(BLOSSOM_STALL_TIMEOUT_MS, () => finish({ kind: 'error', code: 'timeout' }));
    if (outcome) { cleanup(remove); throw new Stopped(); }
    stallTimer = remove;
    try { return await wait(start); } finally { clearStall(); }
  }
  async function run(): Promise<void> {
    try {
      if (outcome) return;
      const abort = (): void => finish({ kind: 'unavailable', reason: 'cancelled' });
      detachSignal = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      if (captureFailed || typeof endpoint !== 'string' || endpoint.length > 4096 || typeof hash !== 'string' || !HEX64.test(hash)
        || !Number.isSafeInteger(size) || size < MIN_UPLOAD_CIPHERTEXT_BYTES || size > MAX_UPLOAD_CIPHERTEXT_BYTES) protocol();
      const normalized = browserEndpointCodec.normalize({ mode: 2, relays: [], media: [endpoint] });
      if (normalized.invalid.length || normalized.media.length !== 1 || normalized.media[0]!.id !== endpoint) protocol();
      // One deadline for the whole retrieval, the same network ceiling an upload has.
      cancelTimer = ports.timers.schedule(BLOSSOM_NETWORK_TIMEOUT_MS, () => finish({ kind: 'error', code: 'timeout' }));
      if (outcome) { const remove = cancelTimer; cancelTimer = null; cleanup(remove); throw new Stopped(); }
      const url = endpoint + '/' + hash;
      const received = await fromServer(() => ports.fetch(url, { method: 'GET', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        cache: 'no-store', keepalive: false, signal: cancellation.signal }));
      response = received; if (outcome) cleanResponse();
      check();
      if (received.redirected || received.url !== url || !['basic', 'cors', 'default'].includes(received.type)) protocol();
      const status = statusOutcome(received.status); if (status) throw new Failure(status);
      if (!received.body) protocol();
      const body = new ArrayBuffer(size), bytes = new Uint8Array(body), hashing = sha256.create();
      let used = 0, reads = 0, actual = '';
      try {
        reader = received.body!.getReader(); if (outcome) { cleanResponse(); throw new Stopped(); }
        while (true) {
          check();
          const chunk: ReadableStreamReadResult<Uint8Array> = await fromServer(() => reader!.read());
          check();
          if (chunk.done) break;
          if (!(chunk.value instanceof Uint8Array)) protocol();
          // A server that sends more than the reference says is refused, not truncated.
          if (chunk.value.length > size - used) refuse('Larger than its reference says');
          bytes.set(chunk.value, used); hashing.update(chunk.value); used += chunk.value.length;
          if (++reads % BLOSSOM_READ_YIELD_EVERY === 0) { await wait(() => ports.yieldTask(cancellation.signal)); check(); }
        }
        if (used !== size) refuse('Shorter than its reference says');
        const digest = hashing.digest(); try { actual = toHex(digest); } finally { digest.fill(0); }
      } finally { hashing.destroy(); }
      check();
      if (actual !== hash) refuse('Does not match its hash');
      // Only a buffer that is exactly the checked bytes leaves; the response is released first.
      const done = body;
      finish({ kind: 'fetched', body: done });
    } catch (error) {
      if (!outcome) finish(error instanceof Failure ? error.outcome : error instanceof Stopped ? { kind: 'unavailable', reason: 'cancelled' } : { kind: 'error', code: 'connection' });
    } finally {
      runnerDone = true; if (outcome) cleanResponse(); maybeSettled();
    }
  }
  void Promise.resolve().then(run).catch(() => { finish({ kind: 'error', code: 'protocol' }); runnerDone = true; maybeSettled(); });
  return { result, settled, cancel(reason = 'cancelled') { finish({ kind: 'unavailable', reason }); } };
}
