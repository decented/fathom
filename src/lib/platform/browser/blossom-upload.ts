import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, toBase64, toHex, utf8 } from '../../core/bytes';
import { verifySignedEvent } from '../../core/events/event';
import { parseWire, wireJson } from '../../core/events/wire';
import type { AttemptOutcome } from '../../core/sync/outbox';
import { MIN_UPLOAD_CIPHERTEXT_BYTES, MAX_UPLOAD_CIPHERTEXT_BYTES } from '../../core/sync/upload-limits';
import { cancelBody, cancelReader } from './broken-body';
import { browserEndpointCodec } from './sync-endpoint';
import {
  BLOSSOM_AUTH_MARGIN_MS, BLOSSOM_AUTH_TIMEOUT_MS, BLOSSOM_DESCRIPTOR_MAX_BYTES, BLOSSOM_HASH_CHUNK_BYTES,
  BLOSSOM_HASH_TIMEOUT_MS, BLOSSOM_NETWORK_TIMEOUT_MS, BLOSSOM_READ_YIELD_EVERY,
} from './blossom-policy';
import type { BlossomUploadAuthReply, BlossomUploadInput, BlossomUploadPorts, UploadOperation } from './blossom-upload-types';

class Stopped extends Error {}
class Failure extends Error { constructor(readonly outcome: AttemptOutcome) { super('Upload failed'); } }
function protocol(): never { throw new Failure({ kind: 'error', code: 'protocol' }); }
function invalidResponse(): never { throw new Failure({ kind: 'error', code: 'upload-response-invalid' }); }
function noAuthorization(): never { throw new Failure({ kind: 'unavailable', reason: 'authorization-unavailable' }); }
const tokenChar = (c: string): boolean => /^[!#$%&'*+.^_`|~0-9A-Za-z-]$/.test(c);

/** One bounded ASCII media type, not a comma-combined field. Parameters never choose the JSON decoder. */
function jsonMime(value: string | null): boolean {
  if (value === null || value.length > 1024 || /[^\x09\x20-\x7e]/.test(value)) return false;
  let at = 0;
  const whitespace = (): void => { while (value[at] === ' ' || value[at] === '\t') at++; };
  const token = (): string => { const start = at; while (at < value.length && tokenChar(value[at]!)) at++; return value.slice(start, at); };
  whitespace(); if (token().toLowerCase() !== 'application' || value[at++] !== '/' || token().toLowerCase() !== 'json') return false;
  whitespace(); let charset: string | undefined;
  while (at < value.length) {
    if (value[at++] !== ';') return false;
    whitespace(); const name = token().toLowerCase(); if (!name || value[at++] !== '=') return false;
    let parameter = '';
    if (value[at] === '"') {
      at++; let ended = false;
      while (at < value.length) {
        let c = value[at++]!;
        if (c === '"') { ended = true; break; }
        if (c === '\\') { if (at >= value.length) return false; c = value[at++]!; }
        parameter += c;
      }
      if (!ended) return false;
    } else { parameter = token(); if (!parameter) return false; }
    if (name === 'charset') { if (charset !== undefined && charset !== parameter.toLowerCase()) return false; charset = parameter.toLowerCase(); }
    whitespace();
  }
  return true;
}
function descriptorUrl(value: unknown, hash: string): boolean {
  if (typeof value !== 'string' || !value.length || value.length > 4096 || /[\s\x00-\x1f\x7f-\x9f\\#]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !/^https:\/\//i.test(value) || url.href.length > 4096 || url.username || url.password
      || /^https:\/\/[^/?#]*@/i.test(value)) return false;
    const segment = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    return segment === hash || segment.startsWith(hash + '.') && /^[A-Za-z0-9]{1,16}$/.test(segment.slice(hash.length + 1));
  } catch { return false; }
}
function descriptor(bytes: Uint8Array, hash: string, size: number): boolean {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    if (!['url', 'sha256', 'size', 'type', 'uploaded'].every((key) => Object.hasOwn(object, key))) return false;
    return object.sha256 === hash && Number.isSafeInteger(object.size) && object.size === size
      && typeof object.type === 'string' && /^[a-z/-]+$/i.test(object.type) && object.type.toLowerCase() === 'application/octet-stream'
      && typeof object.uploaded === 'number' && Number.isSafeInteger(object.uploaded) && object.uploaded >= 0 && descriptorUrl(object.url, hash);
  } catch { return false; }
}
function authorization(reply: BlossomUploadAuthReply, hash: string, server: string, wallNowMs: number): { header: string; budget: number; expiryMs: number; createdMs: number } {
  if (!reply || typeof reply !== 'object') protocol();
  if (reply.kind === 'unavailable' && Object.keys(reply).length === 1) noAuthorization();
  if (reply.kind !== 'signed' || Object.keys(reply).length !== 4 || !['kind', 'eventId', 'eventWire', 'expiresAt'].every((key) => Object.hasOwn(reply, key))) protocol();
  if (typeof reply.eventWire !== 'string' || reply.eventWire.length > 16384 || typeof reply.eventId !== 'string' || !HEX64.test(reply.eventId)) protocol();
  const bytes = utf8(reply.eventWire);
  try {
    if (!bytes.length || bytes.length > 16384) protocol();
    const event = verifySignedEvent(parseWire(reply.eventWire));
    if (!event || event.id !== reply.eventId || wireJson(event) !== reply.eventWire || event.kind !== 24242 || event.content !== 'Upload encrypted blob'
      || !Number.isSafeInteger(event.created_at) || event.created_at < 0 || !Number.isSafeInteger(reply.expiresAt)
      || reply.expiresAt - event.created_at !== 901
      || JSON.stringify(event.tags) !== JSON.stringify([['t', 'upload'], ['x', hash], ['server', server], ['expiration', String(reply.expiresAt)]])) protocol();
    const expiryMs = reply.expiresAt * 1000, createdMs = event.created_at * 1000;
    if (!Number.isSafeInteger(wallNowMs) || wallNowMs < 0 || !Number.isSafeInteger(expiryMs) || !Number.isSafeInteger(createdMs)
      || createdMs >= wallNowMs || expiryMs - wallNowMs <= BLOSSOM_AUTH_MARGIN_MS) noAuthorization();
    return { header: 'Nostr ' + toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
      budget: Math.min(BLOSSOM_NETWORK_TIMEOUT_MS, expiryMs - wallNowMs - BLOSSOM_AUTH_MARGIN_MS), expiryMs, createdMs };
  } finally { bytes.fill(0); }
}
function statusOutcome(status: number): AttemptOutcome | null {
  if (status === 200 || status === 201) return null;
  if ([400, 401, 402, 403, 404, 405, 409, 411, 413, 415].includes(status)) return { kind: 'refused', note: `Upload refused (HTTP ${status})` };
  if (status === 408 || status === 429 || status >= 500 && status <= 599) return { kind: 'error', code: 'connection' };
  return { kind: 'error', code: 'upload-response-invalid' };
}

/** Starts after returning its handle, so the service reserves the physical lane before any injected callback runs.
 * Result is logical authority; settled additionally observes every raw operation and its cleanup.
 */
export function startBlossomUpload(input: BlossomUploadInput, ports: BlossomUploadPorts, signal: AbortSignal): UploadOperation {
  let endpoint = '', hash = '', size = 0, body: ArrayBuffer | null = null, captureFailed = false;
  try { endpoint = input.endpoint; hash = input.sha256; size = input.declaredSize; body = input.body; } catch { captureFailed = true; }
  let resultResolve!: (value: AttemptOutcome) => void, settledResolve!: () => void;
  const result = new Promise<AttemptOutcome>((resolve) => { resultResolve = resolve; });
  const settled = new Promise<void>((resolve) => { settledResolve = resolve; });
  const cancellation = new AbortController();
  let outcome: AttemptOutcome | null = null, runnerDone = false, pending = 0, blocked = false, retired = false;
  let phase = 0, phaseDeadline = Infinity, cancelTimer: (() => void) | null = null, detachSignal: (() => void) | null = null;
  let previousMono = -Infinity;
  let response: Response | null = null, reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let activeReads = 0, bodyCancelStarted = false, readerCancelStarted = false, readerCancelSettled = false, responseDone = false;
  const cleanup = (fn: () => void): void => { try { fn(); } catch { blocked = true; } };
  function maybeSettled(): void {
    if (!retired && outcome && runnerDone && pending === 0 && activeReads === 0 && !response && !reader && !blocked) {
      retired = true; body = null; settledResolve();
    }
  }
  function releaseReader(): void {
    if (!reader || activeReads || !responseDone && !readerCancelSettled) return;
    const old = reader; reader = null; response = null; cleanup(() => old.releaseLock()); maybeSettled();
  }
  /** Acquisition callbacks run while their raw record is still counted, before any possible settlement gap. */
  function raw<T>(start: () => T | PromiseLike<T>, acquired?: (value: T) => void): Promise<T> {
    pending++;
    let started: Promise<T>;
    try { started = Promise.resolve(start()); } catch (error) { started = Promise.reject(error); }
    const observed = started.then((value) => { acquired?.(value); return value; }).finally(() => { pending--; maybeSettled(); });
    void observed.catch(() => {}); return observed;
  }
  function cleanResponse(): void {
    if (reader) {
      if (readerCancelStarted) return;
      readerCancelStarted = true;
      void raw(() => cancelReader(reader!)).then((ended) => { if (!ended) blocked = true; readerCancelSettled = true; releaseReader(); }, () => { blocked = true; readerCancelSettled = true; releaseReader(); });
    } else if (response) {
      if (bodyCancelStarted) return;
      bodyCancelStarted = true;
      const current = response;
      void raw(() => cancelBody(current.body)).then((ended) => { if (!ended) blocked = true; if (!reader) response = null; maybeSettled(); }, () => { blocked = true; if (!reader) response = null; maybeSettled(); });
    }
  }
  function clearPhase(): void {
    phase++; const remove = cancelTimer; cancelTimer = null; if (remove) cleanup(remove);
  }
  function finish(value: AttemptOutcome): void {
    if (outcome) return;
    outcome = value; clearPhase();
    const detach = detachSignal; detachSignal = null; if (detach) cleanup(detach);
    resultResolve(value);
    // Fetch abort errors an unread response stream. Request its cancellation while it is still readable.
    cleanResponse();
    cleanup(() => cancellation.abort());
    maybeSettled();
  }
  function monotonic(): number {
    const value = ports.monotonicNowMs();
    if (!Number.isFinite(value) || value < 0 || value < previousMono || value > Number.MAX_SAFE_INTEGER - BLOSSOM_HASH_TIMEOUT_MS - BLOSSOM_NETWORK_TIMEOUT_MS) protocol();
    previousMono = value; return value;
  }
  function check(): void {
    if (outcome) throw new Stopped();
    const now = monotonic();
    if (outcome) throw new Stopped();
    if (now >= phaseDeadline) { finish({ kind: 'error', code: 'timeout' }); throw new Stopped(); }
  }
  function beginPhase(milliseconds: number, latestDeadline = Infinity): void {
    check(); clearPhase(); const expected = phase;
    phaseDeadline = Math.min(latestDeadline, monotonic() + milliseconds);
    const remove = ports.timers.schedule(Math.max(0, phaseDeadline - monotonic()), () => { if (!outcome && expected === phase) finish({ kind: 'error', code: 'timeout' }); });
    if (outcome || expected !== phase) cleanup(remove); else cancelTimer = remove;
    check();
  }
  function wait<T>(start: () => T | PromiseLike<T>, acquired?: (value: T) => void): Promise<T> {
    check();
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => reject(new Stopped());
      cancellation.signal.addEventListener('abort', abort, { once: true });
      const observed = raw(start, acquired);
      observed.then((value) => { cancellation.signal.removeEventListener('abort', abort); if (outcome) reject(new Stopped()); else resolve(value); },
        (error: unknown) => { cancellation.signal.removeEventListener('abort', abort); reject(outcome ? new Stopped() : error); });
      if (outcome) abort();
    });
  }
  async function run(): Promise<void> {
    try {
      if (outcome) return;
      const abort = (): void => finish({ kind: 'unavailable', reason: 'cancelled' });
      detachSignal = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      if (captureFailed || typeof endpoint !== 'string' || endpoint.length > 4096 || typeof hash !== 'string' || !HEX64.test(hash)
        || !Number.isSafeInteger(size) || size < MIN_UPLOAD_CIPHERTEXT_BYTES || size > MAX_UPLOAD_CIPHERTEXT_BYTES
        || !(body instanceof ArrayBuffer) || (body as ArrayBuffer & { resizable?: boolean }).resizable === true || body.byteLength !== size) protocol();
      const normalized = browserEndpointCodec.normalize({ mode: 2, relays: [], media: [endpoint] });
      const server = browserEndpointCodec.mediaAuthHost?.(endpoint);
      if (normalized.invalid.length || normalized.media.length !== 1 || normalized.media[0]!.id !== endpoint || !server) noAuthorization();
      beginPhase(BLOSSOM_HASH_TIMEOUT_MS);
      const bytes = new Uint8Array(body), hashing = sha256.create(); let actualHash = '';
      try {
        for (let at = 0; at < bytes.length; at += BLOSSOM_HASH_CHUNK_BYTES) {
          check(); hashing.update(bytes.subarray(at, at + BLOSSOM_HASH_CHUNK_BYTES));
          if (at + BLOSSOM_HASH_CHUNK_BYTES < bytes.length) { await wait(() => ports.yieldTask(cancellation.signal)); check(); }
        }
        const digest = hashing.digest(); try { actualHash = toHex(digest); } finally { digest.fill(0); }
      } finally { hashing.destroy(); }
      check(); if (actualHash !== hash) protocol();
      beginPhase(BLOSSOM_AUTH_TIMEOUT_MS);
      let reply: BlossomUploadAuthReply;
      try { reply = await wait(() => ports.authorize(cancellation.signal)); } catch (error) { if (error instanceof Stopped) throw error; noAuthorization(); }
      check();
      const beforeValidation = previousMono;
      const auth = authorization(reply, hash, server, ports.wallNowMs()); check();
      // A progressing monotonic clock can cross the integer wall clock's next
      // millisecond during validation/dispatch. Reserve that tick BEFORE arming;
      // the final sample must still fit the actual already-armed deadline.
      const reserve = previousMono > beforeValidation ? 1 : 0, networkBudget = auth.budget - reserve;
      if (networkBudget <= 0) noAuthorization();
      beginPhase(networkBudget);
      let received: Response;
      try {
        received = await wait(() => {
          // Recheck the wall-clock margin at the native request boundary, after timer/clock callbacks.
          const wall = ports.wallNowMs();
          if (!Number.isSafeInteger(wall) || wall < 0 || auth.expiryMs - wall <= BLOSSOM_AUTH_MARGIN_MS) noAuthorization();
          const remaining = Math.min(networkBudget, auth.expiryMs - wall - BLOSSOM_AUTH_MARGIN_MS - reserve);
          if (remaining <= 0) noAuthorization();
          if (remaining < networkBudget) beginPhase(remaining, phaseDeadline);
          check();
          // No external bookkeeping after this final sample: its callback may itself change time or cancel.
          const finalWall = ports.wallNowMs();
          if (!Number.isSafeInteger(finalWall) || finalWall < 0 || auth.createdMs >= finalWall
            || auth.expiryMs - finalWall <= BLOSSOM_AUTH_MARGIN_MS
            || phaseDeadline - previousMono > auth.expiryMs - finalWall - BLOSSOM_AUTH_MARGIN_MS) noAuthorization();
          if (outcome) throw new Stopped();
          return ports.fetch(endpoint + '/upload', { method: 'PUT', mode: 'cors', credentials: 'omit', redirect: 'error',
          referrerPolicy: 'no-referrer', cache: 'no-store', keepalive: false, signal: cancellation.signal,
          headers: { 'Content-Type': 'application/octet-stream', 'X-SHA-256': hash, Authorization: auth.header }, body });
        }, (value) => { response = value; if (outcome) cleanResponse(); });
      } catch (error) { if (error instanceof Stopped || error instanceof Failure) throw error; throw new Failure({ kind: 'error', code: 'connection' }); }
      check();
      if (received.redirected || received.url !== endpoint + '/upload' || !['basic', 'cors', 'default'].includes(received.type)) invalidResponse();
      const status = statusOutcome(received.status); if (status) throw new Failure(status);
      if (!jsonMime(received.headers.get('content-type')) || !received.body) invalidResponse();
      reader = received.body.getReader(); if (outcome) { cleanResponse(); throw new Stopped(); }
      const accumulator = new Uint8Array(BLOSSOM_DESCRIPTOR_MAX_BYTES); let used = 0, reads = 0;
      while (true) {
        check();
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await wait(() => {
            activeReads++;
            let read: Promise<ReadableStreamReadResult<Uint8Array>>;
            try { read = reader!.read(); } catch (error) { activeReads--; throw error; }
            return read.finally(() => { activeReads--; releaseReader(); maybeSettled(); });
          });
        } catch (error) { if (error instanceof Stopped || error instanceof Failure) throw error; throw new Failure({ kind: 'error', code: 'connection' }); }
        check();
        if (chunk.done) { responseDone = true; releaseReader(); break; }
        if (!(chunk.value instanceof Uint8Array) || chunk.value.length > accumulator.length - used) invalidResponse();
        accumulator.set(chunk.value, used); used += chunk.value.length;
        if (++reads % BLOSSOM_READ_YIELD_EVERY === 0) { await wait(() => ports.yieldTask(cancellation.signal)); check(); }
      }
      if (!descriptor(accumulator.subarray(0, used), hash, size)) invalidResponse();
      check(); finish({ kind: 'accepted' });
    } catch (error) {
      if (!outcome) finish(error instanceof Failure ? error.outcome : { kind: 'error', code: 'protocol' });
    } finally {
      runnerDone = true; if (outcome) cleanResponse(); maybeSettled();
    }
  }
  void Promise.resolve().then(run).catch(() => { finish({ kind: 'error', code: 'protocol' }); runnerDone = true; maybeSettled(); });
  return { result, settled, cancel(reason = 'cancelled') { finish({ kind: 'unavailable', reason }); } };
}
