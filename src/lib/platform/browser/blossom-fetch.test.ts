import { describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { toHex } from '../../core/bytes';
import { startBlossomFetch } from './blossom-fetch';
import type { BlossomFetchInput, BlossomFetchPorts } from './blossom-fetch-types';
import { BLOSSOM_NETWORK_TIMEOUT_MS } from './blossom-policy';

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
  it('ends with a timeout after the network ceiling', async () => {
    const f = fixture(new Uint8Array([1, 2, 3]), (url) => reply(new ReadableStream<Uint8Array>({ start() { /* never delivers */ } }), url)), op = f.start();
    await flush(); await f.clock.advance(BLOSSOM_NETWORK_TIMEOUT_MS);
    expect(await op.result).toEqual({ kind: 'error', code: 'timeout' }); await op.settled;
  });
});
