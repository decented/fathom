import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, toHex } from '../../core/bytes';
import { BLOCK_358391 as B } from '../../../../test/fixtures/bitcoin-blocks';
import { checkHeights, CONCURRENCY, EXPLORERS, MAX_REPLY_BYTES, REQUEST_TIMEOUT_MS, type BlockFetchPorts } from './block-fetch';

// The request layer against fake explorers: nothing here touches a network. The explorers named are the shipped ones (src/lib/app/proof-endpoints.json), read through the module.

const explorer = EXPLORERS[0]!;
const text = (body: string, status = 200): Response => new Response(body, { status });

interface Call {
  url: string;
  init: RequestInit;
}

/** Ports whose fetch answers from a function of the URL; records every call and every timer. */
function ports(answer: (url: string, init: RequestInit) => Response | Promise<Response>): { ports: BlockFetchPorts; calls: Call[]; timers: { fn: () => void; ms: number; cleared: boolean }[] } {
  const calls: Call[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    calls,
    timers,
    ports: {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init: init ?? {} });
        return answer(String(input), init ?? {});
      }) as typeof fetch,
      setTimeout: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (id) => {
        (id as { cleared: boolean }).cleared = true;
      },
    },
  };
}

const real = (url: string): Response => {
  if (url === `${explorer.api}/block-height/${B.height}`) return text(B.hash);
  if (url === `${explorer.api}/block/${B.hash}/header`) return text(B.header);
  return text('', 404);
};
const heights = [B.height];
const run = (host: string, h: readonly number[], p: BlockFetchPorts, signal = new AbortController().signal) => checkHeights(host, h, signal, p);

describe('the shipped explorers', () => {
  it('are those of proof-endpoints.json, at least two, each an https address of its own host ending /api (the list itself is checked in test/proof-endpoints-shape.test.ts)', () => {
    expect(EXPLORERS.length).toBeGreaterThanOrEqual(2);
    for (const e of EXPLORERS) expect(e.api).toBe(`https://${e.host}/api`);
  });
});

describe('a block the explorer describes', () => {
  it('asks the height, then the header of the hash it was given, and reports the block\'s merkle root and time', async () => {
    const t = ports((url) => real(url));
    const r = await run(explorer.host, heights, t.ports);
    expect(r.get(B.height)).toEqual({ kind: 'block', block: { root: B.root, time: B.time } });
    expect(t.calls.map((c) => c.url)).toEqual([`${explorer.api}/block-height/${B.height}`, `${explorer.api}/block/${B.hash}/header`]);
  });

  it('sends every request with no cookies, no referrer, no redirects, no cache and a signal, and nothing else that could make it a preflighted request', async () => {
    const t = ports((url) => real(url));
    await run(explorer.host, heights, t.ports);
    for (const c of t.calls) {
      expect(c.init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
      expect(c.init.signal).toBeInstanceOf(AbortSignal);
      expect(Object.keys(c.init).sort()).toEqual(['cache', 'credentials', 'method', 'redirect', 'referrerPolicy', 'signal']);
    }
  });

  it('sets a 15 second timeout per request and clears it when the request ends', async () => {
    const t = ports((url) => real(url));
    await run(explorer.host, heights, t.ports);
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(t.timers.map((x) => x.ms)).toEqual([15_000, 15_000]);
    expect(t.timers.every((x) => x.cleared)).toBe(true);
  });

  it('uses the second explorer\'s own address when it is chosen', async () => {
    const other = EXPLORERS[1]!;
    const t = ports((url) => (url.startsWith(other.api) ? real(url.replace(other.api, explorer.api)) : text('', 500)));
    const r = await run(other.host, heights, t.ports);
    expect(r.get(B.height)).toMatchObject({ kind: 'block' });
    expect(t.calls.every((c) => c.url.startsWith(`${other.api}/`))).toBe(true);
  });
});

describe('another block\'s header', () => {
  it('a self-consistent header (its own hash, another merkle root) is a block, whose root the caller then compares: not a failure', async () => {
    const header = fromHex(B.header, 80);
    header[50] = header[50]! ^ 1;
    const hash = toHex(sha256(sha256(header)).reverse());
    const t = ports((url) => (url.endsWith('/header') ? text(toHex(header)) : text(hash)));
    const r = (await run(explorer.host, heights, t.ports)).get(B.height);
    expect(r).toMatchObject({ kind: 'block' });
    expect(r?.kind === 'block' && r.block.root).not.toBe(B.root);
  });
});

describe('a check that cannot be made', () => {
  const failed = { kind: 'failed' };
  it('fails when the network does', async () => {
    const t = ports(() => Promise.reject(new TypeError('Failed to fetch')));
    expect((await run(explorer.host, heights, t.ports)).get(B.height)).toEqual(failed);
    expect(t.timers.every((x) => x.cleared)).toBe(true);
  });

  it('fails on any status but 200, including a redirect or an empty body', async () => {
    for (const status of [201, 204, 301, 404, 429, 500, 503]) {
      const t = ports(() => text(B.hash, status));
      expect((await run(explorer.host, heights, t.ports)).get(B.height), String(status)).toEqual(failed);
    }
  });

  it('fails when the hash answer is not a hash, and never asks for a header', async () => {
    for (const bad of ['', 'not a hash', B.hash.toUpperCase(), `${B.hash}00`, '../../etc/passwd', `${B.hash}/../x`, '{"error":"x"}']) {
      const t = ports(() => text(bad));
      expect((await run(explorer.host, heights, t.ports)).get(B.height), bad).toEqual(failed);
      expect(t.calls).toHaveLength(1);
    }
  });

  it('puts only the validated 64-hex hash into the header address, whatever else the first answer said', async () => {
    const t = ports((url) => (url.includes('/block-height/') ? text(`${B.hash}\n`) : text(B.header)));
    await run(explorer.host, heights, t.ports);
    expect(t.calls[1]!.url).toBe(`${explorer.api}/block/${B.hash}/header`);
  });

  it('fails when the header does not hash to the hash given, or is malformed', async () => {
    for (const header of [B.header.replace(/.$/, '0'), B.header.slice(2), '', 'zz', B.header.toUpperCase(), B.header + B.header]) {
      const t = ports((url) => (url.endsWith('/header') ? text(header) : text(B.hash)));
      expect((await run(explorer.host, heights, t.ports)).get(B.height), header.slice(0, 12)).toEqual(failed);
    }
  });

  it('fails when an answer is over 1 KiB, counted as it arrives, and stops reading it', async () => {
    let cancelled = false;
    let sent = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(400).fill(0x61));
        sent += 400;
      },
      cancel() {
        cancelled = true;
      },
    });
    const t = ports(() => new Response(big, { status: 200 }));
    expect((await run(explorer.host, heights, t.ports)).get(B.height)).toEqual(failed);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(MAX_REPLY_BYTES + 3 * 400);
    // The cap is 1,024 bytes: exactly that is read, one byte more is not.
    const exact = ports((url) => (url.includes('block-height') ? text(`${B.hash}${' '.repeat(MAX_REPLY_BYTES - 64)}`) : text(B.header)));
    expect((await run(explorer.host, heights, exact.ports)).get(B.height)).toMatchObject({ kind: 'block' });
    const over = ports((url) => (url.includes('block-height') ? text(`${B.hash}${' '.repeat(MAX_REPLY_BYTES - 63)}`) : text(B.header)));
    expect((await run(explorer.host, heights, over.ports)).get(B.height)).toEqual(failed);
  });

  it('fails when the answer is not UTF-8', async () => {
    const t = ports(() => new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200 }));
    expect((await run(explorer.host, heights, t.ports)).get(B.height)).toEqual(failed);
  });

  it('fails at the timeout, when the explorer never answers, and the request is aborted', async () => {
    let aborted = false;
    const t = ports(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const pending = run(explorer.host, heights, t.ports);
    await Promise.resolve();
    await Promise.resolve();
    t.timers[0]!.fn();
    expect((await pending).get(B.height)).toEqual(failed);
    expect(aborted).toBe(true);
  });

  it('fails at the timeout when the body stalls after the headers, so the time covers the body too', async () => {
    const t = ports((_url, init) => {
      const stall = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(B.hash.slice(0, 10)));
          // A real fetch turns an abort into an error on the body stream; the fake does the same.
          init.signal!.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(stall, { status: 200 });
    });
    const pending = run(explorer.host, heights, t.ports);
    await new Promise((r) => setTimeout(r, 20));
    t.timers[0]!.fn();
    expect((await pending).get(B.height)).toEqual({ kind: 'failed' });
  });

  it('refuses a host that is not one of the shipped explorers without any request', async () => {
    for (const host of ['evil.example', 'mempool.space.evil.example', '', 'MEMPOOL.SPACE', 'mempool.space/api']) {
      const t = ports((url) => real(url));
      expect((await run(host, heights, t.ports)).get(B.height), host).toEqual(failed);
      expect(t.calls).toHaveLength(0);
    }
  });

  it('puts no height that is not an integer into a request', async () => {
    const t = ports((url) => real(url));
    const r = await run(explorer.host, [1.5, -1, NaN, 2 ** 32], t.ports);
    expect(t.calls).toHaveLength(0);
    expect([...r.values()].every((v) => v.kind === 'failed')).toBe(true);
  });

  it('answers nothing for a stopped run, and asks for nothing once it is stopped', async () => {
    const stopped = new AbortController();
    stopped.abort();
    const t = ports((url) => real(url));
    const r = await run(explorer.host, heights, t.ports, stopped.signal);
    expect(t.calls).toHaveLength(0);
    expect(r.get(B.height)).toEqual(failed);
  });
});

describe('many heights', () => {
  it('asks about each, at most four at once, and reports each on its own', async () => {
    let live = 0;
    let most = 0;
    const many = Array.from({ length: 10 }, (_, i) => 500 + i);
    const t = ports(async (url) => {
      live++;
      most = Math.max(most, live);
      await new Promise((r) => setTimeout(r, 2));
      live--;
      const m = /\/block-height\/(\d+)$/.exec(url);
      if (m) return m[1] === '503' ? text('', 404) : real(`${explorer.api}/block-height/${B.height}`);
      return real(url);
    });
    const r = await run(explorer.host, many, t.ports);
    expect(r.size).toBe(10);
    expect(r.get(503)).toEqual({ kind: 'failed' });
    expect(r.get(504)).toMatchObject({ kind: 'block' });
    expect(most).toBeLessThanOrEqual(CONCURRENCY);
    expect(most).toBeGreaterThan(1);
  });
});
