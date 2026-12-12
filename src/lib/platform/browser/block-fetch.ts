import endpoints from '../../app/proof-endpoints.json' with { type: 'json' };
import { type BlockAnswer, isHeight, readBlock, readHash } from '../../core/proof/block-check';

// The online block check's requests (spec 10 §5, 14 §10; docs/m7-timestamps.md "The online check"). Loaded by the verify screen with `import()` only when the person presses "Check online with {host}",
// so it is not in the first page. It runs in the page, under the page's own policy (`connect-src` names these explorers and no other host: scripts/csp.mjs).
//
// Each distinct block height gets two requests to the explorer the person chose, from the shipped list in src/lib/app/proof-endpoints.json and nowhere else:
//   GET {api}/block-height/{height}      a bare block hash, 64 hex
//   GET {api}/block/{hash}/header        the 80-byte header, 160 hex
// The evidence file is hostile input. Only a height that passed `isHeight` and a hash this module read back from the explorer and validated as 64 lowercase hex ever enter a URL. A request
// carries no cookies and no referrer, follows no redirect, is never cached, takes at most 15 s (the body included) and an answer is at most 1 KiB, counted as it streams in.

export interface Explorer {
  host: string;
  api: string;
}

/** The explorers the person can choose between, in the shipped order. */
export const EXPLORERS: readonly Explorer[] = endpoints.explorers;

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_REPLY_BYTES = 1024;
/** How many heights are asked about at once. */
export const CONCURRENCY = 4;

/** What one height came to (core/proof/block-check.ts): the block the explorer described, or nothing usable. Whether it is the block a proof meant is the caller's to decide (`rootsMatch`). */
export type HeightResult = BlockAnswer;

/** The browser's own pieces, passed in so a test can stand in for them. */
export interface BlockFetchPorts {
  fetch: typeof fetch;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
}

const browserPorts = (): BlockFetchPorts => ({
  fetch: (input, init) => fetch(input, init),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
});

/** One GET, with the rules above. The reply's text, or null on any failure: a refusal, a redirect, a status other than 200, a timeout, too much, text that is not UTF-8, or an abort. */
async function get(url: string, ports: BlockFetchPorts, outer: AbortSignal): Promise<string | null> {
  if (outer.aborted) return null;
  const own = new AbortController();
  const stop = (): void => own.abort();
  outer.addEventListener('abort', stop, { once: true });
  const timer = ports.setTimeout(stop, REQUEST_TIMEOUT_MS);
  try {
    const res = await ports.fetch(url, { method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: own.signal });
    if (res.status !== 200 || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_REPLY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(all);
  } catch {
    return null;
  } finally {
    ports.clearTimeout(timer);
    outer.removeEventListener('abort', stop);
  }
}

/** One height: the block hash, then the header of that block, then whether the two agree. */
async function checkOne(explorer: Explorer, height: number, ports: BlockFetchPorts, signal: AbortSignal): Promise<HeightResult> {
  if (!isHeight(height)) return { kind: 'failed' };
  const hash = readHash(await get(`${explorer.api}/block-height/${height}`, ports, signal));
  if (hash === null) return { kind: 'failed' };
  // `hash` is 64 lowercase hex the explorer returned, validated: nothing else is put into the path.
  const header = await get(`${explorer.api}/block/${hash}/header`, ports, signal);
  const block = readBlock(hash, header);
  if (!block.ok) return { kind: 'failed' };
  return { kind: 'block', block: block.block };
}

/**
 * Ask the chosen explorer about each height (the distinct, valid heights of one press: `heightsToCheck`). The explorer is named by its host and must be one of the shipped list.
 * Results arrive for every height asked; a height the run was stopped before is `failed`. A stopped run (the signal) is not an answer: the caller drops it.
 */
export async function checkHeights(host: string, heights: readonly number[], signal: AbortSignal, ports: BlockFetchPorts = browserPorts()): Promise<Map<number, HeightResult>> {
  const explorer = EXPLORERS.find((e) => e.host === host);
  const queue = [...heights];
  const out = new Map<number, HeightResult>();
  if (!explorer) {
    for (const h of queue) out.set(h, { kind: 'failed' });
    return out;
  }
  const worker = async (): Promise<void> => {
    for (let height = queue.shift(); height !== undefined; height = queue.shift()) {
      out.set(height, signal.aborted ? { kind: 'failed' } : await checkOne(explorer, height, ports, signal));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return out;
}
