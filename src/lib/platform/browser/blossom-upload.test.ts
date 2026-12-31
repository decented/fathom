import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import { sha256 } from '@noble/hashes/sha2.js';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { fromHex, toHex, utf8 } from '../../core/bytes';
import { wireJson } from '../../core/events/wire';
import type { AttemptOutcome } from '../../core/sync/outbox';
import { MAX_UPLOAD_CIPHERTEXT_BYTES } from '../../core/sync/upload-limits';
import { startBlossomUpload } from './blossom-upload';
import type { BlossomUploadAuthReply, BlossomUploadInput, BlossomUploadPorts } from './blossom-upload-types';
import { BLOSSOM_AUTH_TIMEOUT_MS, BLOSSOM_HASH_CHUNK_BYTES, BLOSSOM_HASH_TIMEOUT_MS, BLOSSOM_NETWORK_TIMEOUT_MS } from './blossom-policy';

const ENDPOINT = 'https://media.fixture.example', NOW = 1_800_000_000;
const flush = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function signed(hash: string, change: Partial<{ created_at: number; content: string; tags: string[][]; kind: number }> = {}): Extract<BlossomUploadAuthReply, { kind: 'signed' }> {
  const event = finalizeEvent({ kind: 24242, created_at: NOW - 1, content: 'Upload encrypted blob',
    tags: [['t', 'upload'], ['x', hash], ['server', 'media.fixture.example'], ['expiration', String(NOW + 900)]], ...change }, fromHex('01'.repeat(32), 32));
  return { kind: 'signed', eventId: event.id, eventWire: wireJson(event), expiresAt: NOW + 900 };
}
function descriptor(hash: string, size: number, change: Record<string, unknown> = {}): string {
  return JSON.stringify({ url: `https://cdn.fixture.example/files/${hash}.bin?download=1`, sha256: hash, size, type: 'application/octet-stream', uploaded: NOW, ...change });
}
function response(body: BodyInit | ReadableStream<Uint8Array> | null, init: ResponseInit = {}): Response {
  const value = new Response(body, { status: 201, headers: { 'content-type': 'application/json' }, ...init });
  Object.defineProperty(value, 'url', { value: ENDPOINT + '/upload' });
  return value;
}
function fixture(bytes = new Uint8Array([1, 2, 3])) {
  const input: BlossomUploadInput = { endpoint: ENDPOINT, sha256: toHex(sha256(bytes)), declaredSize: bytes.byteLength, body: bytes.buffer as ArrayBuffer };
  const clock = fakeClock(NOW * 1000), controller = new AbortController(), hash = input.sha256, size = input.declaredSize;
  const ports: BlossomUploadPorts = {
    fetch: vi.fn(async () => response(descriptor(hash, size))), wallNowMs: () => clock.nowMs(), monotonicNowMs: () => clock.nowMs() - NOW * 1000,
    timers: clock, yieldTask: vi.fn(async () => {}), authorize: vi.fn(async () => signed(hash)),
  };
  const start = () => startBlossomUpload(input, ports, controller.signal);
  return { input, ports, clock, controller, start };
}
async function observed<T>(promise: Promise<T>): Promise<{ value?: T; done: boolean }> { const status: { value?: T; done: boolean } = { done: false }; void promise.then((value) => { status.value = value; status.done = true; }); await flush(); return status; }

describe('bounded ciphertext upload', () => {
  it('settles a refused response whose unread body errors on fetch abort', async () => {
    const f = fixture(), cancel = vi.fn();
    vi.mocked(f.ports.fetch).mockImplementationOnce(async (_url, { signal }) => response(new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener('abort', () => controller.error(new DOMException('Fetch aborted', 'AbortError')), { once: true });
      },
      cancel,
    }), { status: 401 }));
    const refused = f.start();
    expect(await refused.result).toEqual({ kind: 'refused', note: 'Upload refused (HTTP 401)' });
    expect((await observed(refused.settled)).done).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
    const next = f.start();
    expect(await next.result).toEqual({ kind: 'accepted' });
    await next.settled;
  });

  it('returns the reservation handle before callbacks, hashes actual bytes, and sends one exact request', async () => {
    const f = fixture(), op = f.start(); expect(f.ports.authorize).not.toHaveBeenCalled(); expect(f.ports.fetch).not.toHaveBeenCalled();
    expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled;
    expect(f.ports.authorize).toHaveBeenCalledTimes(1); expect(f.ports.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(f.ports.fetch).mock.calls[0]!;
    expect(url).toBe(ENDPOINT + '/upload'); expect(init).toMatchObject({ method: 'PUT', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', keepalive: false, body: f.input.body });
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/octet-stream', 'X-SHA-256': f.input.sha256 });
    const header = (init.headers as Record<string, string>).Authorization!;
    expect(header).toMatch(/^Nostr [A-Za-z0-9_-]+$/);
    const base64 = header.slice(6).replace(/-/g, '+').replace(/_/g, '/');
    const authorization = await vi.mocked(f.ports.authorize).mock.results[0]!.value;
    if (authorization.kind !== 'signed') throw new Error('Expected signed authorization');
    expect(Buffer.from(base64, 'base64').toString()).toBe(authorization.eventWire);
  });

  it('captures input fields before the asynchronous runner and cancellation before start performs no work', async () => {
    const f = fixture(), op = f.start(); f.input.endpoint = 'https://different.example'; f.input.sha256 = 'ff'.repeat(32);
    expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled;
    expect(vi.mocked(f.ports.fetch).mock.calls[0]![0]).toBe(ENDPOINT + '/upload');
    const g = fixture(), cancelled = g.start(); cancelled.cancel(); cancelled.cancel('closed');
    expect(await cancelled.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await cancelled.settled;
    expect(g.ports.authorize).not.toHaveBeenCalled(); expect(g.ports.fetch).not.toHaveBeenCalled();
  });

  it.each(['hash', 'zero', 'oversize', 'mismatch', 'insecure', 'noncanonical', 'IP', 'shared'] as const)('rejects %s before authorization or HTTP', async (kind) => {
    const f = fixture();
    if (kind === 'hash') f.input.sha256 = 'ff'.repeat(32);
    if (kind === 'zero') { f.input.body = new ArrayBuffer(0); f.input.declaredSize = 0; }
    if (kind === 'oversize') f.input.declaredSize = MAX_UPLOAD_CIPHERTEXT_BYTES + 1;
    if (kind === 'mismatch') f.input.declaredSize++;
    if (kind === 'insecure') f.input.endpoint = 'http://media.fixture.example';
    if (kind === 'noncanonical') f.input.endpoint += '/';
    if (kind === 'IP') f.input.endpoint = 'https://127.0.0.1';
    if (kind === 'shared') f.input.body = new SharedArrayBuffer(3) as unknown as ArrayBuffer;
    const op = f.start(); expect((await op.result).kind).not.toBe('accepted'); await op.settled;
    expect(f.ports.authorize).not.toHaveBeenCalled(); expect(f.ports.fetch).not.toHaveBeenCalled();
  });

  it('accepts one opaque byte and hashes large bodies in bounded chunks before auth', async () => {
    const f = fixture(new Uint8Array(BLOSSOM_HASH_CHUNK_BYTES + 1));
    const wait = deferred<void>(); vi.mocked(f.ports.yieldTask).mockReturnValue(wait.promise);
    const op = f.start(); await flush(); expect(f.ports.yieldTask).toHaveBeenCalledTimes(1); expect(f.ports.authorize).not.toHaveBeenCalled();
    wait.resolve(); expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled;
    const one = fixture(new Uint8Array([0])); const single = one.start(); expect(await single.result).toEqual({ kind: 'accepted' }); await single.settled;
  });

  it.each(['unavailable', 'reject', 'wrong-hash', 'wrong-server', 'wrong-content', 'wrong-kind', 'wrong-order', 'notcanonical', 'signature', 'id', 'short-ttl', 'expired', 'future', 'extra'] as const)('refuses malformed or unavailable auth %s without HTTP', async (kind) => {
    const f = fixture(); let reply: BlossomUploadAuthReply = signed(f.input.sha256);
    if (kind === 'unavailable') reply = { kind: 'unavailable' };
    if (kind === 'reject') vi.mocked(f.ports.authorize).mockRejectedValue(new Error('private signer failure'));
    if (kind === 'wrong-hash') reply = signed('ff'.repeat(32));
    if (kind === 'wrong-server') reply = signed(f.input.sha256, { tags: [['t', 'upload'], ['x', f.input.sha256], ['server', 'other.example'], ['expiration', String(NOW + 900)]] });
    if (kind === 'wrong-content') reply = signed(f.input.sha256, { content: 'Upload something else' });
    if (kind === 'wrong-kind') reply = signed(f.input.sha256, { kind: 22242 });
    if (kind === 'wrong-order') reply = signed(f.input.sha256, { tags: [['x', f.input.sha256], ['t', 'upload'], ['server', 'media.fixture.example'], ['expiration', String(NOW + 900)]] });
    if (reply.kind === 'signed') {
      if (kind === 'notcanonical') reply.eventWire = ' ' + reply.eventWire;
      if (kind === 'signature') reply.eventWire = reply.eventWire.replace(/"sig":"[^"]+"/, '"sig":"' + '00'.repeat(64) + '"');
      if (kind === 'id') reply.eventId = 'ff'.repeat(32);
      if (kind === 'short-ttl') reply.expiresAt--;
      if (kind === 'extra') Object.assign(reply, { endpoint: ENDPOINT });
    }
    if (kind === 'expired') f.ports.wallNowMs = () => (NOW + 840) * 1000;
    if (kind === 'future') f.ports.wallNowMs = () => (NOW - 1) * 1000;
    if (kind !== 'reject') vi.mocked(f.ports.authorize).mockResolvedValue(reply);
    const op = f.start(); expect((await op.result).kind).not.toBe('accepted'); await op.settled; expect(f.ports.fetch).not.toHaveBeenCalled();
  });

  it.each([400, 401, 402, 403, 404, 405, 409, 411, 413, 415, 408, 429, 500, 599, 202, 204, 301, 418])('uses fixed HTTP %s policy without echoing response data', async (status) => {
    const f = fixture(); vi.mocked(f.ports.fetch).mockResolvedValue(response(status === 204 ? null : 'secret server error', { status }));
    const op = f.start(), actual = await op.result;
    const expected: AttemptOutcome = [400, 401, 402, 403, 404, 405, 409, 411, 413, 415].includes(status) ? { kind: 'refused', note: `Upload refused (HTTP ${status})` }
      : status === 408 || status === 429 || status >= 500 ? { kind: 'error', code: 'connection' } : { kind: 'error', code: 'upload-response-invalid' };
    expect(actual).toEqual(expected); await op.settled;
  });

  it.each(['application/json', 'Application/JSON; Charset="UTF-8"', 'application/json; extra="quoted,comma"', 'application/json; charset=utf-8; CHARSET="UTF-8"'])('accepts valid JSON MIME %s', async (mime) => {
    const f = fixture(); vi.mocked(f.ports.fetch).mockResolvedValue(response('\ufeff' + descriptor(f.input.sha256, 3), { headers: { 'content-type': mime, 'content-length': '999999999' } }));
    const op = f.start(); expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled;
  });
  it.each(['text/json', 'application/json, application/json', 'application/json;', 'application/json; x=', 'application/json; x="unterminated', 'application/json; charset=utf-8; charset=ascii', 'application/json; x=a garbage'])('rejects malformed MIME %s', async (mime) => {
    const f = fixture(); vi.mocked(f.ports.fetch).mockResolvedValue(response(descriptor(f.input.sha256, 3), { headers: { 'content-type': mime } }));
    const op = f.start(); expect(await op.result).toEqual({ kind: 'error', code: 'upload-response-invalid' }); await op.settled;
  });

  it.each(['hash', 'size', 'type', 'uploaded', 'missing', 'array', 'bad-utf8', 'oversize', 'trailing', 'fragment', 'userinfo', 'empty-userinfo', 'http', 'escaped-hash', 'long-extension', 'slash', 'backslash', 'nbsp', 'line-separator', 'c1'])('rejects malformed descriptor %s', async (kind) => {
    const f = fixture(), hash = f.input.sha256; let data: BodyInit = descriptor(hash, 3);
    const changes: Record<string, unknown> = {};
    if (kind === 'hash') changes.sha256 = 'ff'.repeat(32);
    if (kind === 'size') changes.size = 4;
    if (kind === 'type') changes.type = 'application/octet-stream; charset=utf-8';
    if (kind === 'uploaded') changes.uploaded = 0.5;
    if (kind === 'fragment') changes.url = `https://cdn.example/${hash}#`;
    if (kind === 'userinfo') changes.url = `https://user@cdn.example/${hash}`;
    if (kind === 'empty-userinfo') changes.url = `https://@cdn.example/${hash}`;
    if (kind === 'http') changes.url = `http://cdn.example/${hash}`;
    if (kind === 'escaped-hash') changes.url = `https://cdn.example/%${hash.slice(0, 2)}${hash.slice(2)}`;
    if (kind === 'long-extension') changes.url = `https://cdn.example/${hash}.${'a'.repeat(17)}`;
    if (kind === 'slash') changes.url = `https://cdn.example/${hash}/`;
    if (kind === 'nbsp') changes.url = `https://cdn.example/${hash}?q=\u00a0`;
    if (kind === 'line-separator') changes.url = `https://cdn.example/${hash}?q=\u2028`;
    if (kind === 'c1') changes.url = `https://cdn.example/${hash}?q=\u0085`;
    if (kind === 'backslash') changes.url = `https://cdn.example\\${hash}`;
    data = descriptor(hash, 3, changes);
    if (kind === 'missing') data = JSON.stringify({ sha256: hash, size: 3, type: 'application/octet-stream', uploaded: NOW });
    if (kind === 'array') data = '[]';
    if (kind === 'bad-utf8') data = new Uint8Array([0xff, 0xff]);
    if (kind === 'oversize') data = descriptor(hash, 3, { extra: ' '.repeat(65536) });
    if (kind === 'trailing') data += '{}';
    vi.mocked(f.ports.fetch).mockResolvedValue(response(data, { headers: { 'content-type': 'application/json', 'content-length': '1' } }));
    const op = f.start(); expect(await op.result).toEqual({ kind: 'error', code: 'upload-response-invalid' }); await op.settled;
  });

  it('allows bare-hash CDN URLs and ignored extras without fetching a descriptor URL', async () => {
    const f = fixture(); vi.mocked(f.ports.fetch).mockResolvedValue(response(descriptor(f.input.sha256, 3, { url: `https://cdn.example/${f.input.sha256}?signed=opaque`, type: 'APPLICATION/OCTET-STREAM', extra: { ignored: true } })));
    const op = f.start(); expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled; expect(f.ports.fetch).toHaveBeenCalledTimes(1);
  });

  it('requires EOF and yields after sixteen reads including empty chunks', async () => {
    const f = fixture(), gate = deferred<void>(), data = utf8(descriptor(f.input.sha256, 3)); let index = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { if (index++ < 16) controller.enqueue(new Uint8Array(0)); else { controller.enqueue(data); controller.close(); } } });
    vi.mocked(f.ports.fetch).mockResolvedValue(response(stream)); vi.mocked(f.ports.yieldTask).mockReturnValue(gate.promise);
    const op = f.start(); await flush(); expect(f.ports.yieldTask).toHaveBeenCalledTimes(1); expect((await observed(op.result)).done).toBe(false);
    gate.resolve(); expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled;
  });
});

describe('logical termination and physical upload retirement', () => {
  it.each(['auth', 'yield', 'fetch'] as const)('keeps ignored-abort raw %s work held until actual settlement', async (kind) => {
    const f = fixture(kind === 'yield' ? new Uint8Array(BLOSSOM_HASH_CHUNK_BYTES + 1) : undefined), gate = deferred<unknown>();
    if (kind === 'auth') vi.mocked(f.ports.authorize).mockReturnValue(gate.promise as Promise<BlossomUploadAuthReply>);
    if (kind === 'yield') vi.mocked(f.ports.yieldTask).mockReturnValue(gate.promise as Promise<void>);
    if (kind === 'fetch') vi.mocked(f.ports.fetch).mockReturnValue(gate.promise as Promise<Response>);
    const op = f.start(); await flush(); const settled = await observed(op.settled); f.controller.abort();
    expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await flush(); expect(settled.done).toBe(false);
    if (kind === 'auth') gate.resolve(signed(f.input.sha256));
    if (kind === 'yield') gate.resolve(undefined);
    if (kind === 'fetch') gate.resolve(response(descriptor(f.input.sha256, f.input.declaredSize)));
    await op.settled; expect(kind === 'fetch' ? f.ports.fetch : f.ports.authorize).toHaveBeenCalledTimes(kind === 'yield' ? 0 : 1);
  });

  it('tracks a late fetched body cancellation before reporting physical settlement', async () => {
    const f = fixture(), fetched = deferred<Response>(), cancelled = deferred<void>();
    vi.mocked(f.ports.fetch).mockReturnValue(fetched.promise);
    const stream = new ReadableStream<Uint8Array>({ cancel: () => cancelled.promise });
    const op = f.start(); await flush(); op.cancel(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' });
    const status = await observed(op.settled); fetched.resolve(response(stream)); await flush(); expect(status.done).toBe(false);
    cancelled.resolve(); await op.settled;
  });

  it('holds raw reader and cancel cleanup independently and never reads another chunk after cancellation', async () => {
    const f = fixture(), read = deferred<ReadableStreamReadResult<Uint8Array>>(), cancel = deferred<void>();
    const reader = { read: vi.fn(() => read.promise), cancel: vi.fn(() => cancel.promise), releaseLock: vi.fn() };
    const res = response(''); Object.defineProperty(res, 'body', { value: { getReader: () => reader } }); vi.mocked(f.ports.fetch).mockResolvedValue(res);
    const op = f.start(); await flush(); expect(reader.read).toHaveBeenCalledTimes(1); op.cancel(); await op.result;
    const status = await observed(op.settled); cancel.resolve(); await flush(); expect(status.done).toBe(false); expect(reader.releaseLock).not.toHaveBeenCalled();
    read.resolve({ done: false, value: utf8(descriptor(f.input.sha256, 3)) }); await op.settled;
    expect(reader.read).toHaveBeenCalledTimes(1); expect(reader.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('keeps an unproven cleanup poisoned after cancellation rejects', async () => {
    const f = fixture(), fetched = deferred<Response>(); vi.mocked(f.ports.fetch).mockReturnValue(fetched.promise);
    const op = f.start(); await flush(); op.cancel(); await op.result;
    const status = await observed(op.settled); fetched.resolve(response(new ReadableStream({ cancel() { return Promise.reject(new Error('cleanup failed')); } })));
    await flush(); expect(status.done).toBe(false);
  });

  it.each(['hash', 'auth', 'network'] as const)('emits its own %s deadline while raw work remains quarantined', async (kind) => {
    const f = fixture(kind === 'hash' ? new Uint8Array(BLOSSOM_HASH_CHUNK_BYTES + 1) : undefined), gate = deferred<unknown>();
    if (kind === 'hash') vi.mocked(f.ports.yieldTask).mockReturnValue(gate.promise as Promise<void>);
    if (kind === 'auth') vi.mocked(f.ports.authorize).mockReturnValue(gate.promise as Promise<BlossomUploadAuthReply>);
    if (kind === 'network') vi.mocked(f.ports.fetch).mockReturnValue(gate.promise as Promise<Response>);
    const op = f.start(); await flush(); const status = await observed(op.settled);
    await f.clock.advance(kind === 'hash' ? BLOSSOM_HASH_TIMEOUT_MS : kind === 'auth' ? BLOSSOM_AUTH_TIMEOUT_MS : BLOSSOM_NETWORK_TIMEOUT_MS);
    expect(await op.result).toEqual({ kind: 'error', code: 'timeout' }); expect(status.done).toBe(false);
    gate.reject(new Error('late raw rejection')); await op.settled;
  });

  it('preserves a full millisecond sixty-second margin and does not extend for wall rollback', async () => {
    const f = fixture(), gate = deferred<Response>(); vi.mocked(f.ports.fetch).mockReturnValue(gate.promise);
    f.ports.wallNowMs = () => NOW * 1000 + 839_999;
    const op = f.start(); await flush(); await f.clock.advance(1); expect(await op.result).toEqual({ kind: 'error', code: 'timeout' });
    gate.reject(new Error('settled')); await op.settled;
    const g = fixture(), wait = deferred<Response>(); vi.mocked(g.ports.fetch).mockReturnValue(wait.promise);
    const next = g.start(); await flush(); g.ports.wallNowMs = () => NOW * 1000 - 100000; await g.clock.advance(BLOSSOM_NETWORK_TIMEOUT_MS);
    expect(await next.result).toEqual({ kind: 'error', code: 'timeout' }); wait.reject(new Error('settled')); await next.settled;
  });
});

describe('native request and descriptor boundary checks', () => {
  it('rechecks expiry immediately before fetch after timer callbacks and preserves the sixty-second margin', async () => {
    const f = fixture(); let reads = 0;
    f.ports.wallNowMs = () => NOW * 1000 + (++reads === 1 ? 839_999 : 840_000);
    const op = f.start(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); await op.settled;
    expect(f.ports.fetch).not.toHaveBeenCalled(); expect(reads).toBe(2);
  });

  it('shrinks a changed wall budget without extending the original monotonic deadline', async () => {
    const f = fixture(), gate = deferred<Response>(); let wallReads = 0, mono = 0;
    f.ports.monotonicNowMs = () => mono;
    f.ports.wallNowMs = () => { if (++wallReads === 2) { mono = 5000; return NOW * 1000 + 1; } return NOW * 1000; };
    vi.mocked(f.ports.fetch).mockReturnValue(gate.promise);
    const op = f.start(); await flush(); await f.clock.advance(835000);
    expect(await op.result).toEqual({ kind: 'error', code: 'timeout' }); gate.reject(new Error('late fetch settled')); await op.settled;
  });

  it.each(['wrong-url', 'redirected', 'opaque', 'empty-body', 'fetch-reject', 'read-reject'] as const)('refuses %s without deriving acceptance from headers', async (kind) => {
    const f = fixture(); let res: Response;
    if (kind === 'wrong-url') {
      res = new Response(descriptor(f.input.sha256, 3), { status: 200, headers: { 'content-type': 'application/json' } }); Object.defineProperty(res, 'url', { value: 'https://other.example/upload' });
    } else res = response(kind === 'empty-body' ? null : descriptor(f.input.sha256, 3));
    if (kind === 'redirected') Object.defineProperty(res, 'redirected', { value: true });
    if (kind === 'opaque') Object.defineProperty(res, 'type', { value: 'opaque' });
    if (kind === 'read-reject') {
      const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('body failure')); } });
      res = response(stream);
    }
    if (kind === 'fetch-reject') vi.mocked(f.ports.fetch).mockRejectedValue(new Error('CORS/network/redirect rejected'));
    else vi.mocked(f.ports.fetch).mockResolvedValue(res);
    const op = f.start(); expect(await op.result).toEqual({ kind: 'error', code: kind === 'fetch-reject' || kind === 'read-reject' ? 'connection' : 'upload-response-invalid' });
    await flush(); expect((await observed(op.settled)).done).toBe(true);
  });

  it.each(['unread', 'reading'] as const)('holds the lane when a sound response body cannot be cancelled (%s)', async (when) => {
    const f = fixture(), stream = new ReadableStream<Uint8Array>({ cancel() { throw new Error('still running'); } });
    vi.mocked(f.ports.fetch).mockResolvedValue(response(stream, when === 'unread' ? { status: 401 } : {}));
    const op = f.start(); await flush(); if (when === 'reading') op.cancel();
    await op.result; await flush(); expect((await observed(op.settled)).done).toBe(false);
  });

  it('does not accept complete JSON before EOF, and never reads again after cancellation', async () => {
    const f = fixture(), eof = deferred<ReadableStreamReadResult<Uint8Array>>();
    const reader = { read: vi.fn().mockResolvedValueOnce({ done: false, value: utf8(descriptor(f.input.sha256, 3)) }).mockImplementation(() => eof.promise), cancel: vi.fn(async () => {}), releaseLock: vi.fn() };
    const res = response(''); Object.defineProperty(res, 'body', { value: { getReader: () => reader } }); vi.mocked(f.ports.fetch).mockResolvedValue(res);
    const op = f.start(); await flush(); expect(reader.read).toHaveBeenCalledTimes(2); expect((await observed(op.result)).done).toBe(false);
    op.cancel(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); const state = await observed(op.settled); expect(state.done).toBe(false);
    eof.resolve({ done: true, value: undefined }); await op.settled; expect(reader.read).toHaveBeenCalledTimes(2);
  });

  it('accepts exactly65536 decoded bytes, ignores Content-Length and rejects the next actual byte', async () => {
    const f = fixture(), base = descriptor(f.input.sha256, 3, { padding: '' }), padding = 'x'.repeat(65536 - utf8(base).length);
    const exact = descriptor(f.input.sha256, 3, { padding }); expect(utf8(exact)).toHaveLength(65536);
    vi.mocked(f.ports.fetch).mockResolvedValue(response(exact, { headers: { 'content-type': 'application/json', 'content-length': '0' } }));
    const op = f.start(); expect(await op.result).toEqual({ kind: 'accepted' }); await op.settled;
    const g = fixture(); vi.mocked(g.ports.fetch).mockResolvedValue(response(exact + ' ', { headers: { 'content-type': 'application/json', 'content-length': '1' } }));
    const next = g.start(); expect(await next.result).toEqual({ kind: 'error', code: 'upload-response-invalid' }); await next.settled;
  });

  it('checks cancellation after a real-task yield and stops an infinite already-ready empty stream', async () => {
    const f = fixture(); let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) { pulls++; controller.enqueue(new Uint8Array(0)); } });
    vi.mocked(f.ports.fetch).mockResolvedValue(response(stream)); vi.mocked(f.ports.yieldTask).mockImplementation(async () => { f.controller.abort(); });
    const op = f.start(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await op.settled;
    expect(f.ports.yieldTask).toHaveBeenCalledTimes(1); expect(pulls).toBeLessThanOrEqual(17);
  });
});

describe('callback-free final authorization dispatch guard', () => {
  it('refuses when the last monotonic callback expires a credential after the prior wall sample', async () => {
    const f = fixture(); let reads = 0, expireOnMonotonic = false, wall = NOW * 1000;
    f.ports.wallNowMs = () => { if (++reads === 2) expireOnMonotonic = true; return wall; };
    f.ports.monotonicNowMs = () => { if (expireOnMonotonic) wall = (NOW + 900) * 1000; return 0; };
    const op = f.start(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); await op.settled;
    expect(reads).toBe(3); expect(f.ports.fetch).not.toHaveBeenCalled();
  });

  it('refuses a pre-dispatch rollback that makes credential creation no longer strictly past', async () => {
    const f = fixture(); let reads = 0;
    f.ports.wallNowMs = () => ++reads === 3 ? (NOW - 1) * 1000 : NOW * 1000;
    const op = f.start(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); await op.settled;
    expect(f.ports.fetch).not.toHaveBeenCalled();
  });

  it('refuses another shortened wall budget instead of recursively rearming after its final sample', async () => {
    const f = fixture(); let reads = 0;
    f.ports.wallNowMs = () => NOW * 1000 + (++reads === 3 ? 1 : 0);
    const op = f.start(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); await op.settled;
    expect(reads).toBe(3); expect(f.ports.fetch).not.toHaveBeenCalled();
  });

  it('checks owned cancellation after the final wall callback without another external callback', async () => {
    const f = fixture(); let reads = 0, finalSample = false, callbacksAfterFinal = 0;
    f.ports.wallNowMs = () => { if (++reads === 3) { f.controller.abort(); finalSample = true; } return NOW * 1000; };
    f.ports.monotonicNowMs = () => { if (finalSample) callbacksAfterFinal++; return 0; };
    const op = f.start(); expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await op.settled;
    expect(callbacksAfterFinal).toBe(0); expect(f.ports.fetch).not.toHaveBeenCalled();
  });
});

// A millisecond wall clock can cross a tick during a fractional monotonic step.
// The deadline must already fit that sampled wall allowance before native dispatch.
it('admits a real advancing monotonic clock across a quantized final wall tick', async () => {
  const f = fixture(); let reads = 0, mono = 0, finalSample = false, dispatched = false, callbacksAfterFinal = 0; const armed: number[] = [];
  f.ports.wallNowMs = () => { if (++reads === 3) finalSample = true; return NOW * 1000 + (reads === 3 ? 1 : 0); };
  f.ports.monotonicNowMs = () => { if (finalSample && !dispatched) callbacksAfterFinal++; mono += 0.01; return mono; };
  f.ports.timers = { schedule(ms, fn) { if (finalSample && !dispatched) callbacksAfterFinal++; armed.push(ms); return f.clock.schedule(ms, fn); } };
  vi.mocked(f.ports.fetch).mockImplementation(async () => { dispatched = true; return response(descriptor(f.input.sha256, f.input.declaredSize)); });
  const op = f.start(); await expect(op.result).resolves.toEqual({ kind: 'accepted' }); await op.settled;
  expect(reads).toBe(3); expect(f.ports.fetch).toHaveBeenCalledTimes(1); expect(callbacksAfterFinal).toBe(0); expect(armed.at(-1)).toBeLessThanOrEqual(BLOSSOM_NETWORK_TIMEOUT_MS - 1);
});

it('keeps a shortened network timer inside a second quantized wall sample without final callbacks', async () => {
  const f = fixture(), armed: number[] = []; let reads = 0, mono = 0;
  f.ports.wallNowMs = () => NOW * 1000 + (++reads === 1 ? 0 : reads === 2 ? 2 : 3);
  f.ports.monotonicNowMs = () => { mono += 0.01; return mono; };
  f.ports.timers = { schedule(ms, fn) { armed.push(ms); return f.clock.schedule(ms, fn); } };
  const op = f.start(); await expect(op.result).resolves.toEqual({ kind: 'accepted' }); await op.settled;
  expect(reads).toBe(3); expect(f.ports.fetch).toHaveBeenCalledTimes(1); expect(armed.at(-1)).toBeLessThanOrEqual(BLOSSOM_NETWORK_TIMEOUT_MS - 3);
});
it('still refuses an unbudgeted final wall advance with an advancing monotonic clock', async () => {
  const f = fixture(); let reads = 0, mono = 0;
  f.ports.wallNowMs = () => NOW * 1000 + (++reads === 3 ? 2 : 0);
  f.ports.monotonicNowMs = () => { mono += 0.01; return mono; };
  const op = f.start(); await expect(op.result).resolves.toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); await op.settled;
  expect(reads).toBe(3); expect(f.ports.fetch).not.toHaveBeenCalled();
});
it('refuses when wall rounding leaves no positive armed authorization allowance', async () => {
  const f = fixture(); let mono = 0;
  f.ports.wallNowMs = () => (NOW + 840) * 1000 - 1;
  f.ports.monotonicNowMs = () => { mono += 0.01; return mono; };
  const op = f.start(); await expect(op.result).resolves.toEqual({ kind: 'unavailable', reason: 'authorization-unavailable' }); await op.settled;
  expect(f.ports.fetch).not.toHaveBeenCalled();
});
