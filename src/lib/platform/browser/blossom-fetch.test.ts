import { describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { toHex } from '../../core/bytes';
import { startBlossomFetch } from './blossom-fetch';
import type { BlossomFetchInput, BlossomFetchPorts } from './blossom-fetch-types';
import { BLOSSOM_NETWORK_TIMEOUT_MS, BLOSSOM_STALL_TIMEOUT_MS } from './blossom-policy';

const ENDPOINT = 'https://media.fixture.example';
const flush = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };
function reply(body: BodyInit | ReadableStream<Uint8Array> | null, url: string, init: ResponseInit = {}): Response {
  const value = new Response(body, { status: 200, ...init });
  Object.defineProperty(value, 'url', { value: url });
  return value;
}
function fixture(bytes = new Uint8Array([1, 2, 3, 4, 5]), serve?: (url: string) => Response) {
  const hash = toHex(sha256(bytes)), input: BlossomFetchInput = { endpoint: ENDPOINT, sha256: hash, declaredSize: bytes.byteLength };
  const clock = fakeClock(1_800_000_000_000), controller = new AbortController();
  const ports: BlossomFetchPorts = {
    fetch: vi.fn(async (url: string) => (serve ?? ((u) => reply(bytes.slice(), u)))(url)),
    monotonicNowMs: () => 0, timers: clock, yieldTask: vi.fn(async () => {}),
  };
  return { bytes, hash, input, ports, clock, controller, start: () => startBlossomFetch(input, ports, controller.signal) };
}

describe('Blossom retrieval (spec 05 §6, BUD-01)', () => {
  it('reads GET /<sha256> with no credential and returns exactly the checked bytes', async () => {
    const f = fixture(), op = f.start();
    expect(f.ports.fetch).not.toHaveBeenCalled();
    const outcome = await op.result; await op.settled;
    expect(outcome.kind).toBe('fetched');
    if (outcome.kind === 'fetched') expect(new Uint8Array(outcome.body)).toEqual(f.bytes);
    const [url, init] = vi.mocked(f.ports.fetch).mock.calls[0]!;
    expect(url).toBe(`${ENDPOINT}/${f.hash}`);
    expect(init).toMatchObject({ method: 'GET', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', keepalive: false });
    expect(init.headers).toBeUndefined();
  });
  it('refuses a body that does not match the hash the entry names', async () => {
    const f = fixture(new Uint8Array([1, 2, 3]), (url) => reply(new Uint8Array([9, 9, 9]), url)), op = f.start();
    expect(await op.result).toEqual({ kind: 'refused', note: 'Does not match its hash' }); await op.settled;
  });
  it('refuses a body longer or shorter than its reference says, without keeping it', async () => {
    const long = fixture(new Uint8Array([1, 2, 3]), (url) => reply(new Uint8Array([1, 2, 3, 4]), url)), a = long.start();
    expect(await a.result).toEqual({ kind: 'refused', note: 'Larger than its reference says' }); await a.settled;
    const short = fixture(new Uint8Array([1, 2, 3]), (url) => reply(new Uint8Array([1, 2]), url)), b = short.start();
    expect(await b.result).toEqual({ kind: 'refused', note: 'Shorter than its reference says' }); await b.settled;
  });
  it.each([[404, 'refused'], [403, 'refused'], [500, 'error'], [429, 'error'], [206, 'error'], [301, 'error']] as const)('maps HTTP %i to %s', async (status, kind) => {
    const f = fixture(undefined, (url) => reply('x', url, { status })), op = f.start();
    expect((await op.result).kind).toBe(kind); await op.settled;
  });
  /** Whether the operation has given its place back. */
  const slotBack = async (op: { settled: Promise<void> }) => { let back = false; void op.settled.then(() => { back = true; }); await flush(); return back; };
  /** A body that sends one piece and then breaks off, as when the network drops. */
  const interrupted = (after = 1) => { let sent = 0; return new ReadableStream<Uint8Array>({ pull(controller) { if (sent++ < after) controller.enqueue(new Uint8Array([1])); else controller.error(new TypeError('network error')); } }, { highWaterMark: 0 }); };
  it('settles after a body that breaks off, which leaves nothing to cancel', async () => {
    const f = fixture(undefined, (url) => reply(interrupted(), url)), op = f.start();
    expect(await op.result).toEqual({ kind: 'error', code: 'connection' }); await flush();
    expect(await slotBack(op)).toBe(true);
  });
  it('settles when the body had broken off before anything read or cancelled it', async () => {
    const f = fixture(undefined, (url) => reply(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new TypeError('network error')); } }), url, { status: 404 })), op = f.start();
    expect((await op.result).kind).toBe('refused'); await flush();
    expect(await slotBack(op)).toBe(true);
  });
  it.each(['unread', 'reading'] as const)('holds the slot when a sound body cannot be cancelled (%s)', async (when) => {
    const f = fixture(undefined, (url) => reply(new ReadableStream<Uint8Array>({ cancel() { throw new Error('still running'); } }), url, { status: when === 'unread' ? 404 : 200 })), op = f.start();
    await flush(); if (when === 'reading') op.cancel();
    await op.result; await flush();
    expect(await slotBack(op)).toBe(false);
  });
  it('settles a missing response whose unread body errors on fetch abort', async () => {
    const f = fixture(), cancel = vi.fn();
    vi.mocked(f.ports.fetch).mockImplementationOnce(async (url, { signal }) => reply(new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener('abort', () => controller.error(new DOMException('Fetch aborted', 'AbortError')), { once: true });
      },
      cancel,
    }), url, { status: 404 }));
    const missing = f.start();
    expect(await missing.result).toEqual({ kind: 'refused', note: 'Not served (HTTP 404)' });
    const settled = vi.fn();
    void missing.settled.then(settled);
    await flush();
    expect(settled).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('refuses a redirect, a foreign URL and a request that throws', async () => {
    const moved = fixture(undefined, () => reply('x', 'https://elsewhere.example/x')), a = moved.start();
    expect(await a.result).toEqual({ kind: 'error', code: 'protocol' }); await a.settled;
    const down = fixture(); vi.mocked(down.ports.fetch).mockRejectedValue(new TypeError('network')); const b = down.start();
    expect(await b.result).toEqual({ kind: 'error', code: 'connection' }); await b.settled;
  });
  it.each(['hash', 'zero', 'oversize', 'insecure', 'noncanonical'] as const)('rejects %s before any request', async (kind) => {
    const f = fixture();
    if (kind === 'hash') f.input.sha256 = 'ff'.repeat(31);
    if (kind === 'zero') f.input.declaredSize = 0;
    if (kind === 'oversize') f.input.declaredSize = 209_715_229;
    if (kind === 'insecure') f.input.endpoint = 'http://media.fixture.example';
    if (kind === 'noncanonical') f.input.endpoint += '/';
    const op = f.start(); expect((await op.result).kind).not.toBe('fetched'); await op.settled;
    expect(f.ports.fetch).not.toHaveBeenCalled();
  });
  it('cancels before start without work, and mid-stream releases the response before it settles', async () => {
    const f = fixture(), op = f.start(); op.cancel();
    expect(await op.result).toEqual({ kind: 'unavailable', reason: 'cancelled' }); await op.settled; expect(f.ports.fetch).not.toHaveBeenCalled();
    let cancelled = false;
    const stalled = fixture(new Uint8Array([1, 2, 3]), (url) => reply(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); }, cancel() { cancelled = true; } }), url));
    const run = stalled.start(); await flush(); run.cancel('closed');
    expect(await run.result).toEqual({ kind: 'unavailable', reason: 'closed' }); await run.settled; expect(cancelled).toBe(true);
  });
  /** A response whose body the test feeds by hand. */
  function fed(bytes: Uint8Array<ArrayBuffer>) {
    const cancelled = vi.fn();
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const f = fixture(bytes, (url) => reply(new ReadableStream<Uint8Array>({ start(controller) { feed = controller; }, cancel: cancelled }), url)), op = f.start(), done = vi.fn();
    void op.result.then(done);
    return { f, op, done, cancelled, async send(from: number, to: number) { feed.enqueue(bytes.slice(from, to)); await flush(); }, async end() { feed.close(); await flush(); } };
  }
  it('ends with a timeout when the server takes the request and sends no response within 30 s', async () => {
    const f = fixture(), done = vi.fn();
    vi.mocked(f.ports.fetch).mockImplementationOnce((_url, { signal }) => new Promise((_yes, no) => { signal!.addEventListener('abort', () => no(new DOMException('Aborted', 'AbortError')), { once: true }); }));
    const op = f.start(); void op.result.then(done);
    await flush(); await f.clock.advance(BLOSSOM_STALL_TIMEOUT_MS - 1); expect(done).not.toHaveBeenCalled();
    await f.clock.advance(1);
    expect(done).toHaveBeenCalledWith({ kind: 'error', code: 'timeout' }); await op.settled;
  });
  it('ends with a timeout when the body stops for 30 s, however far it got, and releases the response', async () => {
    const d = fed(new Uint8Array([1, 2, 3]));
    await flush(); await d.f.clock.advance(20_000); await d.send(0, 1);
    // The limit is for the gap: it starts again with every chunk.
    await d.f.clock.advance(20_000); await d.send(1, 2);
    await d.f.clock.advance(BLOSSOM_STALL_TIMEOUT_MS - 1); expect(d.done).not.toHaveBeenCalled();
    await d.f.clock.advance(1);
    expect(d.done).toHaveBeenCalledWith({ kind: 'error', code: 'timeout' }); await d.op.settled;
    expect(d.cancelled).toHaveBeenCalledOnce();
  });
  it('fetches a large clip from a slow but steady server, well past 30 s in all', async () => {
    const chunk = 256 * 1024, clip = new Uint8Array(28 * chunk).map((_, at) => at % 251), d = fed(clip);
    await flush();
    for (let at = 0; at < 28; at++) { await d.f.clock.advance(29_000); await d.send(at * chunk, (at + 1) * chunk); }
    await d.end();
    const outcome = await d.op.result; await d.op.settled;
    expect(outcome.kind).toBe('fetched');
    if (outcome.kind === 'fetched') expect(toHex(sha256(new Uint8Array(outcome.body)))).toBe(d.f.hash);
    // Nothing is left on the clock: a later stall limit cannot fire into a finished retrieval.
    await d.f.clock.advance(BLOSSOM_NETWORK_TIMEOUT_MS); expect(d.done).toHaveBeenCalledOnce();
  });
  it('ends with a timeout at the network ceiling, even while the body still arrives', async () => {
    const d = fed(new Uint8Array(64));
    await flush();
    let at = 0;
    for (let ms = 0; ms + 28_000 < BLOSSOM_NETWORK_TIMEOUT_MS; ms += 28_000) { await d.f.clock.advance(28_000); await d.send(at, ++at); }
    expect(d.done).not.toHaveBeenCalled();
    await d.f.clock.advance(28_000);
    expect(d.done).toHaveBeenCalledWith({ kind: 'error', code: 'timeout' }); await d.op.settled;
  });
});
