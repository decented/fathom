import type { CalendarFetch } from '../../app/stamp';
import endpoints from '../../app/proof-endpoints.json' with { type: 'json' };

// The page's one way to an OpenTimestamps calendar (M7 finish, D6 and "Endpoints"). The stamping service (app/stamp.ts) builds every URL from a pinned
// origin and hex it made; this checks it again, so nothing outside proof-endpoints.json and its two paths can be asked, and applies the request rules:
// no credentials, no redirects, no referrer, no cache, a 20 s timeout and a capped reply. A POST body is raw bytes with no Content-Type, and the only
// header is `Accept`, so the request stays CORS-simple (no calendar answers a preflight). Any failure rejects; the service treats every one as "not yet".

const ORIGINS: ReadonlySet<string> = new Set(endpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]).map((u) => new URL(u).origin));
const PATH = /^\/(?:digest|timestamp\/[0-9a-f]{2,8192})$/;

export function calendarFetch(fetcher: typeof fetch): CalendarFetch {
  return async (request, signal) => {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || !ORIGINS.has(url.origin) || url.username || url.password || url.search || url.hash || !PATH.test(url.pathname)) throw new Error('Address not allowed');
    if ((request.body !== undefined) !== (url.pathname === '/digest')) throw new Error('Address not allowed');
    signal.throwIfAborted();
    const stop = new AbortController();
    const onAbort = (): void => stop.abort();
    signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => stop.abort(), request.timeoutMs);
    try {
      const response = await fetcher(url.href, {
        method: request.body ? 'POST' : 'GET',
        body: request.body ? (request.body as Uint8Array<ArrayBuffer>) : undefined,
        headers: { Accept: request.accept },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        mode: 'cors',
        signal: stop.signal,
      });
      if (response.status !== 200 || response.redirected || !response.body) throw new Error('No answer');
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > request.maxBytes) throw new Error('Answer too large');
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > request.maxBytes) throw new Error('Answer too large');
          parts.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      const out = new Uint8Array(size);
      let at = 0;
      for (const p of parts) {
        out.set(p, at);
        at += p.length;
      }
      return out;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  };
}
