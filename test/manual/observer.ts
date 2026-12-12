import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';

// What the public-relays run sees on the wire (M4 task 12b): every WebSocket frame a device's page or sync Worker exchanges with a relay, and every HTTP request it makes to a media
// server, with times in milliseconds since the run began. Playwright reports the Worker's sockets on the page, so this is the browser's own view, not a proxy's.

export interface WireEvent {
  /** Milliseconds since `createObserver`. */
  t: number;
  device: string;
  /** Relay label (host and port) or media-server host. */
  host: string;
  /** Which socket of that device (a counter), so an OK is matched to the EVENT sent on the same one. */
  socket: number;
  dir: 'out' | 'in' | 'open' | 'close' | 'error' | 'http';
  /** Frame type (EVENT, OK, REQ, NEG-OPEN, EOSE, CLOSED, NOTICE, AUTH, ...), or the HTTP method. */
  type: string;
  kind?: number;
  id?: string;
  /** OK: accepted. */
  ok?: boolean;
  /** OK/CLOSED/NOTICE text, close reason, HTTP status and URL path. */
  note?: string;
  bytes?: number;
  /** REQ / NEG-OPEN filters (kinds and bounds only), CLOSED subscription id. */
  detail?: string;
}

export interface Observer {
  now(): number;
  events: WireEvent[];
  watch(page: Page, device: string): void;
  watchHttp(context: BrowserContext, device: string, hosts: string[]): void;
  /** Events at or after `since` (ms). */
  since(since: number): WireEvent[];
  save(directory: string, name: string, extra?: unknown): void;
}

const label = (url: string): string => { try { const u = new URL(url); return u.host; } catch { return url; } };

function filterDetail(filters: unknown[]): string {
  return filters.map((raw) => {
    const f = raw as Record<string, unknown>;
    const parts: string[] = [];
    if (Array.isArray(f['kinds'])) parts.push('kinds=' + f['kinds'].join(','));
    for (const key of Object.keys(f)) if (key.startsWith('#')) parts.push(`${key}[${(f[key] as unknown[]).length}]`);
    if (Array.isArray(f['authors'])) parts.push(`authors[${f['authors'].length}]`);
    if (Array.isArray(f['ids'])) parts.push(`ids[${f['ids'].length}]`);
    for (const key of ['since', 'until', 'limit']) if (typeof f[key] === 'number') parts.push(`${key}=${f[key]}`);
    return parts.join(' ');
  }).join(' | ');
}

export function createObserver(): Observer {
  const start = Date.now();
  const events: WireEvent[] = [];
  let sockets = 0;
  const now = (): number => Date.now() - start;
  return {
    now, events,
    watch(page, device) {
      page.on('websocket', (ws) => {
        const host = label(ws.url()), socket = ++sockets;
        const push = (e: Omit<WireEvent, 't' | 'device' | 'host' | 'socket'>): void => { events.push({ t: now(), device, host, socket, ...e }); };
        push({ dir: 'open', type: 'open', note: ws.url() });
        const frame = (dir: 'out' | 'in') => ({ payload }: { payload: string | Buffer }): void => {
          const text = typeof payload === 'string' ? payload : payload.toString('utf8');
          const bytes = Buffer.byteLength(text);
          let parsed: unknown[];
          try { parsed = JSON.parse(text) as unknown[]; } catch { push({ dir, type: '?', bytes }); return; }
          const type = String(parsed[0]);
          if (type === 'EVENT') {
            const event = (dir === 'out' ? parsed[1] : parsed[2]) as { id: string; kind: number };
            push({ dir, type, kind: event.kind, id: event.id, bytes, detail: dir === 'in' ? String(parsed[1]) : undefined });
          } else if (type === 'OK') push({ dir, type, id: String(parsed[1]), ok: parsed[2] === true, note: String(parsed[3] ?? ''), bytes });
          else if (type === 'REQ') push({ dir, type, detail: `${String(parsed[1])}: ${filterDetail(parsed.slice(2))}`, bytes });
          else if (type === 'NEG-OPEN') push({ dir, type, detail: `${String(parsed[1])}: ${filterDetail([parsed[2]])}`, bytes });
          else if (type === 'CLOSED' || type === 'NEG-ERR' || type === 'NOTICE') push({ dir, type, note: parsed.slice(1).map(String).join(' '), bytes });
          else if (type === 'AUTH') push({ dir, type, note: dir === 'in' ? 'challenge' : 'answer', bytes });
          else push({ dir, type, bytes, detail: type === 'EOSE' || type === 'CLOSE' ? String(parsed[1]) : undefined });
        };
        ws.on('framesent', frame('out'));
        ws.on('framereceived', frame('in'));
        ws.on('socketerror', (error) => push({ dir: 'error', type: 'error', note: String(error) }));
        ws.on('close', () => push({ dir: 'close', type: 'close' }));
      });
    },
    watchHttp(context, device, hosts) {
      const pending = new Map<unknown, number>();
      const mine = (url: string): boolean => hosts.includes(label(url));
      context.on('request', (request) => { if (mine(request.url())) pending.set(request, now()); });
      context.on('requestfinished', async (request) => {
        if (!mine(request.url())) return;
        const response = await request.response().catch(() => null);
        const started = pending.get(request) ?? now();
        // An upload's answer names the stored blob (its sha256), which the report keeps so the throwaway blobs can be found afterwards.
        const stored = request.method() === 'PUT' ? /"sha256"\s*:\s*"([0-9a-f]{64})"/.exec(await response?.text().catch(() => '') ?? '')?.[1] : undefined;
        events.push({ t: started, device, host: label(request.url()), socket: 0, dir: 'http', type: request.method(), note: `${response?.status() ?? '?'} ${new URL(request.url()).pathname}${stored ? ' sha256 ' + stored : ''} ${now() - started} ms`, bytes: Number((await response?.headerValue('content-length').catch(() => null)) ?? 0) });
      });
      context.on('requestfailed', (request) => {
        if (!mine(request.url())) return;
        events.push({ t: pending.get(request) ?? now(), device, host: label(request.url()), socket: 0, dir: 'http', type: request.method(), note: `FAILED ${request.failure()?.errorText ?? ''}` });
      });
    },
    since: (since) => events.filter((e) => e.t >= since),
    save(directory, name, extra) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${name}.json`), JSON.stringify({ events, extra }, null, 1));
    },
  };
}

export interface RelaySummary {
  host: string;
  connections: number;
  closes: number;
  errors: number;
  eventsSent: number;
  oks: { accepted: number; refused: number; refusals: string[]; latencyMs: number[] };
  eventsReceived: number;
  closed: string[];
  notices: string[];
  auth: string[];
  negOpen: number;
  negErr: string[];
  reqs: number;
}

/** Per relay: connections, OK latencies and refusals, frames received, CLOSED/NOTICE/AUTH/NEG-ERR texts. */
export function summarise(events: readonly WireEvent[]): RelaySummary[] {
  const hosts = [...new Set(events.filter((e) => e.dir !== 'http').map((e) => e.host))];
  return hosts.map((host) => {
    const mine = events.filter((e) => e.host === host);
    const sent = new Map<string, number>();
    const summary: RelaySummary = { host, connections: 0, closes: 0, errors: 0, eventsSent: 0, oks: { accepted: 0, refused: 0, refusals: [], latencyMs: [] }, eventsReceived: 0, closed: [], notices: [], auth: [], negOpen: 0, negErr: [], reqs: 0 };
    for (const e of mine) {
      const key = `${e.device}/${e.socket}/${e.id}`;
      if (e.dir === 'open') summary.connections++;
      else if (e.dir === 'close') summary.closes++;
      else if (e.dir === 'error') summary.errors++;
      else if (e.dir === 'out' && e.type === 'EVENT') { summary.eventsSent++; sent.set(key, e.t); }
      else if (e.dir === 'out' && e.type === 'REQ') summary.reqs++;
      else if (e.dir === 'out' && e.type === 'NEG-OPEN') summary.negOpen++;
      else if (e.dir === 'in' && e.type === 'OK') {
        const at = sent.get(key);
        if (e.ok) summary.oks.accepted++; else { summary.oks.refused++; summary.oks.refusals.push(`${e.note} (${e.id?.slice(0, 8)})`); }
        if (at !== undefined) summary.oks.latencyMs.push(e.t - at);
      } else if (e.dir === 'in' && e.type === 'EVENT') summary.eventsReceived++;
      else if (e.dir === 'in' && e.type === 'CLOSED') summary.closed.push(e.note ?? '');
      else if (e.dir === 'in' && e.type === 'NOTICE') summary.notices.push(e.note ?? '');
      else if (e.dir === 'in' && e.type === 'AUTH') summary.auth.push(e.note ?? '');
      else if (e.dir === 'in' && e.type === 'NEG-ERR') summary.negErr.push(e.note ?? '');
    }
    return summary;
  });
}

const median = (xs: number[]): number | null => { if (xs.length === 0) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
export const latencyStats = (xs: number[]): string => xs.length === 0 ? 'none' : `n=${xs.length} median ${median(xs)} ms, max ${Math.max(...xs)} ms`;

/** For one window: per relay, when (ms after `from`) the first kind-4460 or 1059 EVENT reached `device`, so "who delivered first" reads off directly. */
export function firstDelivery(events: readonly WireEvent[], device: string, from: number, kinds: number[] = [4460]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const e of events) {
    if (e.device !== device || e.dir !== 'in' || e.type !== 'EVENT' || e.t < from || !kinds.includes(e.kind ?? -1)) continue;
    if (out[e.host] === undefined) out[e.host] = e.t - from;
  }
  return out;
}
