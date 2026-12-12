import { mkdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page, type WebSocketRoute } from '@playwright/test';
import { tempDir } from './exports';

// What a browser reaches, recorded at its boundary (spec 14 §10, 16 §27 "Contacts"). Nothing here reaches a public host: the browser is started with a proxy that is this file's, a resolver that refuses every name but
// localhost, and a net-log. Three records, kept apart so each can be checked against the others:
//   proxy      every connection the page or its Workers make to a name that is not localhost arrives at `ContactProxy` as a CONNECT (https and wss) or an absolute-URI request (http). The proxy records host and port, then
//              either carries the connection to a local fixture the test registered for that name, or refuses it. A relay name from the shipped list is recorded as attempted and answered by a fixture; it is never contacted.
//   route      the signer relays are answered in the page by Playwright (`emulateSigner`, no socket leaves the browser). `instrument` wraps the context's `routeWebSocket` so each such attempt is recorded too, and so a
//              failure path can drop it.
//   net-log    Chromium's own log of every URL request and host lookup of the whole browser process, read after it closes. It is the witness: a name it shows that neither of the others recorded is a contact that went
//              around them (a prefetch, a beacon, a socket from somewhere the wrapper does not reach), and the spec fails on it.
// The app's own origin and the fixtures are on localhost and bypass the proxy; the app origin keeps its own request log (app-origin.ts).

export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export interface Contact {
  /** Which record saw it. */
  via: 'proxy' | 'route';
  /** `host:port` for the proxy, `host:port` of the URL for a route. */
  host: string;
  /** `CONNECT`, `http`, `ws`. */
  kind: string;
  /** What the recorder did with it. */
  outcome: 'routed' | 'refused' | 'dropped' | 'answered';
  /** Milliseconds since the recorder was made. */
  at: number;
}

/** What the proxy does with a name. `refuse`: answers 502. `drop`: accepts the connection and closes it. `routed`: carries it to the fixture on this local port. */
export type Disposition = { to: number } | 'refuse' | 'drop';

export interface ContactProxy {
  port: number;
  contacts: Contact[];
  /** Carries connections for `host` (the name with no port; the port a page asked for is recorded, not used) to the fixture listening on `port`. */
  route(host: string, port: number): void;
  /** Changes what happens to `host` from now on (a relay that refuses, one that drops). */
  set(host: string, disposition: Disposition): void;
  /** Every name refused (no network at all) or restored. */
  setNetworkDown(down: boolean): void;
  /** The recorder's clock, for phases. */
  now(): number;
  close(): Promise<void>;
}

const hostOnly = (hostPort: string): string => hostPort.replace(/:\d+$/, '').toLowerCase();

export async function createContactProxy(): Promise<ContactProxy> {
  const started = Date.now();
  const contacts: Contact[] = [];
  const routes = new Map<string, Disposition>();
  const sockets = new Set<Socket>();
  let down = false;
  const server: Server = createServer((request: IncomingMessage, response) => {
    // A plain http:// request through the proxy is a contact too, and there is nothing to carry it to.
    let host = request.headers.host ?? '';
    try { host = new URL(request.url ?? '').host; } catch { /* origin-form: use the Host header */ }
    contacts.push({ via: 'proxy', host, kind: 'http', outcome: 'refused', at: Date.now() - started });
    response.writeHead(502).end();
  });
  server.on('connect', (request: IncomingMessage, client: Socket, head: Buffer) => {
    sockets.add(client); client.on('close', () => sockets.delete(client)); client.on('error', () => {});
    const target = request.url ?? '';
    const name = hostOnly(target);
    const disposition = down ? 'refuse' : routes.get(name) ?? 'refuse';
    const record = (outcome: Contact['outcome']): void => { contacts.push({ via: 'proxy', host: target.toLowerCase(), kind: 'CONNECT', outcome, at: Date.now() - started }); };
    if (disposition === 'refuse') { record('refused'); client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; }
    if (disposition === 'drop') { record('dropped'); client.destroy(); return; }
    record('routed');
    const upstream = connect(disposition.to, '127.0.0.1');
    sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream)); upstream.on('error', () => client.destroy());
    upstream.on('connect', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length > 0) upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
    client.on('close', () => upstream.destroy());
  });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return {
    port: (server.address() as AddressInfo).port,
    contacts,
    route(host, port) { routes.set(host.toLowerCase(), { to: port }); },
    set(host, disposition) { routes.set(host.toLowerCase(), disposition); },
    setNetworkDown(value) { down = value; },
    now: () => Date.now() - started,
    async close() { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); },
  };
}

export interface RecordedBrowser {
  browser: Browser;
  proxy: ContactProxy;
  /** Contacts the signer routes saw (see `instrument`). */
  routed: Contact[];
  /** The browser's own record, read once it is closed. */
  closeAndReadNetLog(): Promise<NetLogHosts>;
  /** What Playwright saw the pages, Workers and service worker of its contexts request or open (a fourth record, from the automation layer: loopback and non-loopback alike). Filled by `instrument`. */
  seen: Seen[];
  /** The net-log's reading, kept once `closeAndReadNetLog` has run. */
  netLog?: NetLogHosts;
  /** Every non-local host this run contacted, from the proxy and the routes together. */
  hosts(since?: number): Set<string>;
}

/** Chromium's net-log, reduced to the non-local `host:port`s it shows: every URL requested and every host looked up. */
export interface NetLogHosts {
  requested: Set<string>;
  resolved: Set<string>;
  /**
   * Host lookups the browser made for itself. The resolver rule turns every non-local name into `~notfound` before the lookup, so a lookup has no name in the log; it is counted instead (one per request in the log). Every
   * non-local name goes to the proxy as a name and is never looked up, so a lookup is a connection that went around the proxy (a direct socket or a QUIC job, for one). The browser's own network quality estimator
   * looks the first host up too, with the same rewritten name, and is not counted.
   */
  lookups: number;
}

/** A request or socket Playwright reported, with its destination as `host:port` and whether that is this machine. */
export interface Seen { host: string; kind: string; loopback: boolean; via: 'request' | 'websocket' }

export interface LaunchOptions {
  /** Names the browser reaches directly instead of through the proxy. Only a positive control sets it: it makes a lookup around the proxy that the witness must see. */
  bypass?: string[];
  /** Leaves WebRTC's IP handling at the browser's default. Only the WebRTC control sets it, to show what the policy stops. */
  openWebrtc?: boolean;
}

export async function launchRecorded(name: string, options: LaunchOptions = {}): Promise<RecordedBrowser> {
  const proxy = await createContactProxy();
  const dir = tempDir(`contacts-${name}`); mkdirSync(dir, { recursive: true });
  const log = join(dir, 'net.json');
  const browser = await chromium.launch({
    channel: 'chromium-headless-shell',
    args: [
      '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--proxy-server=http://127.0.0.1:${proxy.port}`,
      ...(options.bypass && options.bypass.length > 0 ? [`--proxy-bypass-list=${options.bypass.join(';')}`] : []),
      // WebRTC would send STUN and ICE over UDP, which no proxy carries: only proxied UDP may be used, and there is none, so no peer connection can reach a name or an address outside this machine.
      ...(options.openWebrtc ? [] : ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']),
      // Nothing but this machine resolves: a name looked up around the proxy fails here, and the net-log shows the attempt.
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      `--log-net-log=${log}`, '--net-log-capture-mode=Default',
    ],
  });
  const routed: Contact[] = [];
  const recorded: RecordedBrowser = {
    browser, proxy, routed, seen: [],
    async closeAndReadNetLog() { const port = proxy.port; await browser.close(); await proxy.close(); recorded.netLog = readNetLog(log, port); return recorded.netLog; },
    hosts(since = 0) { return new Set([...proxy.contacts, ...routed].filter((c) => c.at >= since).map((c) => c.host)); },
  };
  return recorded;
}

/** The hosts a net-log file names. Local ones (localhost and 127.0.0.1) are dropped, and so is the proxy itself. */
export function readNetLog(file: string, proxyPort?: number): NetLogHosts {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { events: NetLogEvent[]; constants?: { logSourceType?: Record<string, number> } };
  return netLogHostsOf(parsed.events, proxyPort, parsed.constants?.logSourceType?.NETWORK_QUALITY_ESTIMATOR);
}

export interface NetLogEvent { source?: { id?: number; type?: number }; params?: { url?: string; host?: string } }

/**
 * @param internalSourceType the log's number for the browser's network quality estimator, which resolves the first host a page asks for, on its own account: that lookup is the browser's, not a connection of the page's
 *   (the first request of a run to any non-local name makes it, with the name already rewritten), so it is not counted.
 */
export function netLogHostsOf(events: readonly NetLogEvent[], proxyPort?: number, internalSourceType?: number): NetLogHosts {
  const requested = new Set<string>(), resolved = new Set<string>(), lookupSources = new Set<number | string>();
  const local = (host: string): boolean => LOCAL_HOSTS.has(host.replace(/:\d+$/, '').toLowerCase());
  for (const { params, source } of events) {
    if (typeof params?.url === 'string') {
      try {
        const url = new URL(params.url);
        const port = url.port || ({ 'https:': '443', 'wss:': '443', 'http:': '80', 'ws:': '80' } as Record<string, string>)[url.protocol] || '';
        if (!local(url.hostname) && url.hostname !== '' && !(proxyPort !== undefined && url.port === String(proxyPort))) requested.add(`${url.hostname.toLowerCase()}${port ? `:${port}` : ''}`);
      } catch { /* not a URL */ }
    }
    if (typeof params?.host === 'string' && params.host !== '' && !local(params.host)) {
      if (/~notfound/i.test(params.host)) { if (internalSourceType === undefined || source?.type !== internalSourceType) lookupSources.add(source?.id ?? `${lookupSources.size}`); }
      else if (!/[~/]/.test(params.host)) resolved.add(params.host.toLowerCase());
    }
  }
  return { requested, resolved, lookups: lookupSources.size };
}

/**
 * Records the attempts a context makes at the sockets Playwright answers itself (the signer relays, `emulateSigner`), and lets a failure path drop them. Call it on a context before the signer stand-in is attached; every
 * `routeWebSocket` made on the context afterwards is wrapped. With `down` set, the attempt is recorded and the socket is closed: the network is not there.
 */
export function instrument(context: BrowserContext, recorded: RecordedBrowser, state: { down: boolean }): void {
  watchSeen(context, recorded);
  const original = context.routeWebSocket.bind(context);
  context.routeWebSocket = ((url: Parameters<BrowserContext['routeWebSocket']>[0], handler: (route: WebSocketRoute) => void | Promise<void>) =>
    original(url, async (ws) => {
      const parsed = new URL(ws.url());
      const host = `${parsed.hostname}:${parsed.port || '443'}`.toLowerCase();
      if (state.down) { recorded.routed.push({ via: 'route', host, kind: 'ws', outcome: 'refused', at: recorded.proxy.now() }); void ws.close(); return; }
      recorded.routed.push({ via: 'route', host, kind: 'ws', outcome: 'answered', at: recorded.proxy.now() });
      await handler(ws);
    })) as BrowserContext['routeWebSocket'];
}

/** The `host:port` of a URL as the records spell it. */
export function hostPortOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || ({ 'https:': '443', 'wss:': '443', 'http:': '80', 'ws:': '80' } as Record<string, string>)[parsed.protocol]}`.toLowerCase();
}

/** The contacts not in the allowed set, as `host:port`. Empty when the run kept to what it may contact. */
export function unexpectedContacts(hosts: Iterable<string>, allowed: ReadonlySet<string>): string[] {
  return [...hosts].filter((host) => !allowed.has(host)).sort();
}

/** The `host:port` of a request or socket URL, or null for a URL that is not a network address (data:, blob:, about:). */
function networkDestination(url: string): { host: string; loopback: boolean } | null {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return null;
    return { host: hostPortOf(url), loopback: LOCAL_HOSTS.has(parsed.hostname.toLowerCase()) || LOCAL_HOSTS.has(`[${parsed.hostname.toLowerCase()}]`) };
  } catch { return null; }
}

/** Every request of the context (its pages, their Workers and its service workers) and every WebSocket of its pages, as Playwright reports them. */
function watchSeen(context: BrowserContext, recorded: RecordedBrowser): void {
  context.on('request', (request) => {
    const destination = networkDestination(request.url());
    if (!destination) return;
    let kind = request.resourceType();
    try { if (request.serviceWorker()) kind = `service-worker:${kind}`; } catch { /* a request with no service worker */ }
    recorded.seen.push({ ...destination, kind, via: 'request' });
  });
  const watchPage = (page: Page): void => {
    page.on('websocket', (socket) => { const destination = networkDestination(socket.url()); if (destination) recorded.seen.push({ ...destination, kind: 'websocket', via: 'websocket' }); });
    page.on('worker', (worker) => { const destination = networkDestination(worker.url()); if (destination) recorded.seen.push({ ...destination, kind: 'worker-script', via: 'request' }); });
  };
  context.pages().forEach(watchPage);
  context.on('page', watchPage);
}
