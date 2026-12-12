import { sha256 } from '@noble/hashes/sha2.js';
import { concat, fromHex, toHex } from '../../src/lib/core/bytes';
import type { CalendarFetch, CalendarRequest } from '../../src/lib/app/stamp';
import endpoints from '../../src/lib/app/proof-endpoints.json' with { type: 'json' };
import { varbytes, varuint } from './ots-build';

// Stand-in OpenTimestamps calendars for the stamping tests (M7 finish): never a live server. They answer as the real ones do (Endpoints in the M7 finish
// brief): `POST {pool}/digest` with a fragment from the posted digest ending in a pending attestation naming the pool's upgrade host, and
// `GET {upgrade host}/timestamp/{hex}` with a fragment ending in a Bitcoin attestation once the block is "mined", a failure until then.

export interface Seen {
  url: string;
  method: 'GET' | 'POST';
  body: Uint8Array | null;
  request: CalendarRequest;
}

const PENDING = fromHex('83dfe30d2ef90c8e');
const BITCOIN = fromHex('0588960d73d71901');
const utf8 = (s: string): number[] => [...new TextEncoder().encode(s)];

export interface FakeCalendars {
  fetch: CalendarFetch;
  seen: Seen[];
  /** Pools that answer nothing (a network error). */
  down: Set<string>;
  /** Once set, the upgrade hosts answer with a Bitcoin attestation in this block. */
  mined: number | null;
  /** Upgrade hosts that still answer "not yet" after mining. */
  slow: Set<string>;
  /** Overrides the pending address a pool names (default: its own first upgrade host). */
  pendingUri: Map<string, string>;
  /** A request is held until its signal aborts (to test turning off mid-flight). */
  hang: boolean;
  /** Called with each request as it arrives. */
  onRequest: ((request: CalendarRequest) => void) | null;
  /** The messages each pending attestation commits to, by upgrade host. */
  promised: Map<string, Set<string>>;
  /** Pools that answer a digest with a Bitcoin attestation in this block at once, as no real calendar does (M3 a). */
  submitBlock: Map<string, number>;
  /** Upgrade hosts that answer with a fragment costing far more replay work than a real one (Minor 8), naming the mined block. */
  heavy: Set<string>;
  /** Upgrade hosts that name this block instead of `mined`. */
  minedAt: Map<string, number>;
}

export function fakeCalendars(): FakeCalendars {
  const pools = new Map(endpoints.calendars.map((c, i) => [new URL(c.submit).origin, { upgrade: c.upgrade[0]!, tag: Uint8Array.of(0xca, 0x1e, i) }]));
  const self: FakeCalendars = {
    seen: [],
    down: new Set(),
    mined: null,
    slow: new Set(),
    pendingUri: new Map(),
    hang: false,
    onRequest: null,
    promised: new Map(),
    submitBlock: new Map(),
    heavy: new Set(),
    minedAt: new Map(),
    async fetch(request, signal) {
      const url = new URL(request.url);
      self.seen.push({ url: request.url, method: request.body ? 'POST' : 'GET', body: request.body ?? null, request });
      self.onRequest?.(request);
      if (self.hang) {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      if (signal.aborted) throw new Error('aborted');
      const pool = pools.get(url.origin);
      if (pool && url.pathname === '/digest' && request.body) {
        if (self.down.has(url.origin)) throw new TypeError('Failed to fetch');
        const block = self.submitBlock.get(url.origin);
        if (block !== undefined) return Uint8Array.from([0xf0, ...varbytes(pool.tag), 0x08, 0x00, ...BITCOIN, ...varbytes(varuint(block))]);
        const uri = self.pendingUri.get(url.origin) ?? pool.upgrade;
        // append(tag) → sha256 → pending(uri): the message at the attestation is sha256(digest ‖ tag).
        const message = sha256(concat(request.body, pool.tag));
        const promised = self.promised.get(new URL(uri).origin) ?? new Set();
        promised.add(toHex(message));
        self.promised.set(new URL(uri).origin, promised);
        return Uint8Array.from([0xf0, ...varbytes(pool.tag), 0x08, 0x00, ...PENDING, ...varbytes(varbytes(utf8(uri)))]);
      }
      const m = /^\/timestamp\/([0-9a-f]{64})$/.exec(url.pathname);
      if (m && self.promised.get(url.origin)?.has(m[1]!) && self.mined !== null && !self.slow.has(url.origin)) {
        const height = self.minedAt.get(url.origin) ?? self.mined;
        // A costly fragment: a 4,000-byte append, then prepends that each re-read the whole message (about 85 KB of work in about 4 KB).
        const costly = self.heavy.has(url.origin) ? [0xf0, ...varbytes(new Uint8Array(4000)), ...Array.from({ length: 20 }, () => [0xf1, 0x01, 0x00]).flat()] : [];
        // sha256 → bitcoin(height): the attested message is 32 bytes, a merkle root.
        return Uint8Array.from([...costly, 0x08, 0x00, ...BITCOIN, ...varbytes(varuint(height))]);
      }
      // A pending answer is a 404 without CORS, which a page sees as a network error.
      throw new TypeError('Failed to fetch');
    },
  };
  return self;
}
