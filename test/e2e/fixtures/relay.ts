import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { verifyEvent } from 'nostr-tools/pure';
import { WebSocket, WebSocketServer } from 'ws';
import type { SignedEvent } from '../../../src/lib/core/ports';
import { fromHex, toHex } from '../../../src/lib/core/bytes';
import { createNegentropyResponder, type NegentropyResponder } from './negentropy-responder';
import type { TlsMaterial } from './tls';

/** An in-memory store-and-forward relay for end-to-end tests: NIP-01 (EVENT, REQ, CLOSE), NIP-09 deletion, NIP-42 AUTH and NIP-77 Negentropy over WSS with a self-signed certificate.
 * It is a fixture, not a relay: no replaceable-event semantics, no NIP-45, no `a`-tag deletion, no id-prefix matching, and every event is kept until the instance closes. */
export interface RelayFilter {
  ids?: string[]; authors?: string[]; kinds?: number[]; since?: number; until?: number; limit?: number;
  [tag: `#${string}`]: string[] | undefined;
}
export interface RelayAuthOptions {
  /** EVENT kinds that need AUTH first. Omitted: every kind. */
  kinds?: number[];
  /** Which EVENTs need AUTH first, decided per event (for example only gift wraps addressed to a device key); overrides `kinds` for EVENTs. */
  events?: (event: SignedEvent) => boolean;
  /** REQ and NEG-OPEN need AUTH. `true` for every filter set, or a predicate over the filters and the pubkeys authenticated on the connection (for example only `#v` queries). Default false. */
  req?: boolean | ((filters: RelayFilter[], authenticated: ReadonlySet<string>) => boolean);
  /** Common relay behaviour for NIP-59 gift wraps: a REQ or NEG-OPEN naming kind 1059 must carry `#p` and every value must be a pubkey authenticated on that connection.
   * Default true whenever `kinds` is omitted or includes 1059; set false to serve wraps to anyone. Only filters that list kind 1059 explicitly are checked. */
  giftWrapRecipients?: boolean;
}
/** `flap`: accept the connection and terminate it at once (the client sees an open then a close). `reject`: refuse the WebSocket handshake with HTTP 503. `closed`: stop listening, so connecting
 * fails with ECONNREFUSED; the same port is bound again on `goOnline`. Existing connections are always dropped. */
export type RelayOfflineMode = 'flap' | 'reject' | 'closed';
export interface RelayOptions {
  tls: TlsMaterial;
  /** Listen on this port (default: a free one). The desktop device set-up spec needs the signer relay at the one address its build was made with (VITE_FATHOM_SIGNER_RELAYS). */
  port?: number;
  /** Send a NIP-42 challenge on connect and enforce these rules. Omitted: the relay never asks for AUTH. */
  auth?: RelayAuthOptions;
  /** Path (and query) of the endpoint URL, so tests can check endpoints are used verbatim. Default none (the bare origin, which is the app's canonical root spelling). */
  path?: string;
  /** Largest Negentropy response frame. Default 32 KiB, the production client's ceiling. */
  negentropyFrameBytes?: number;
  /** false: a relay without NIP-77, refusing every NEG-OPEN with `NEG-ERR blocked:`. `'silent'`: one that ignores NEG-OPEN with a NOTICE and no NEG reply (as
   * nostr-rs-relay does). `'disabled'`: one that answers NEG-OPEN with the NOTICE relay.primal.net sends (`ERROR: bad msg: negentropy disabled`) and no NEG reply. Default true. */
  negentropy?: boolean | 'silent' | 'disabled';
  /** Largest websocket message (bytes) the relay reads: a bigger one closes the connection with no OK, as strfry's 64 KB or 128 KB payload limit does. */
  maxMessageBytes?: number;
  /** The relay serves at most this many events a REQ, whatever `limit` asks (relays commonly cap it). */
  maxLimit?: number;
  /** A slow relay that works: each NEG-MSG reply is sent this long after the frame it answers (keep it below the client's 15 s first-reply deadline). */
  negentropyDelayMs?: number;
  /** A slow relay that works: a REQ's stored events and EOSE are sent this long after the REQ when `slowReq` (default: every REQ) picks it; events that
   * arrive meanwhile still go to its subscription at once. */
  reqDelayMs?: number;
  slowReq?: (filters: RelayFilter[]) => boolean;
  /** Keep every frame in both directions in `frames`, with its connection (signer-wire.ts reads them). Off by default: `received` is enough for every other test, and a recorder is memory. */
  recordFrames?: boolean;
  /** The address clients know this relay by when it is reached under another name (a test that carries a relay's name to this machine, test/e2e/fixtures/contacts.ts): AUTH answers naming it are accepted as the relay's own. */
  knownAs?: string;
  /** A slow relay that works: how long after it stores an EVENT it answers OK (0 or omitted: at once). The event is on the relay and reaches subscribers at once; only the sender is kept waiting. */
  okDelayMs?: (event: SignedEvent) => number;
}
/** One frame on a relay's socket. `in`: from the client. `out`: from the relay. `connection` is the `RelayConnection` id, or a stand-in's own socket number. */
export interface RecordedFrame { connection: number; direction: 'in' | 'out'; frame: unknown[] }
/** `events`: the id of every well-formed EVENT received on this connection (accepted or not), in order. `reads`: the filters of every REQ and NEG-OPEN on it, in order. */
export interface RelayConnection { id: number; authenticated: Set<string>; subscriptions: string[]; open: boolean; events: string[]; reads: { kind: 'REQ' | 'NEG-OPEN'; filters: RelayFilter[] }[] }

const SIGNED = /^[0-9a-f]{64}$/;
const MAX_NEG_ITEMS = 16384;
const FILTER_KEYS = new Set(['ids', 'authors', 'kinds', 'since', 'until', 'limit']);
const isTagKey = (key: string): boolean => /^#[A-Za-z]$/.test(key);

function validFilter(raw: unknown): raw is RelayFilter {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  for (const [key, value] of Object.entries(raw)) {
    if (isTagKey(key) || key === 'ids' || key === 'authors') { if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return false; }
    else if (key === 'kinds') { if (!Array.isArray(value) || value.some(item => !Number.isSafeInteger(item))) return false; }
    else if (FILTER_KEYS.has(key)) { if (!Number.isSafeInteger(value) || (value as number) < 0) return false; }
    else return false;
  }
  return true;
}
function validEvent(raw: unknown): raw is SignedEvent {
  const event = raw as SignedEvent;
  return !!event && typeof event === 'object' && SIGNED.test(event.id) && /^[0-9a-f]{64}$/.test(event.pubkey) && Number.isSafeInteger(event.created_at) && Number.isSafeInteger(event.kind)
    && typeof event.content === 'string' && Array.isArray(event.tags) && event.tags.every(tag => Array.isArray(tag) && tag.every(item => typeof item === 'string')) && typeof event.sig === 'string';
}
export function matchesFilter(event: SignedEvent, filter: RelayFilter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (!isTagKey(key)) continue;
    if (!event.tags.some(tag => tag[0] === key.slice(1) && values!.includes(tag[1] ?? ''))) return false;
  }
  return true;
}

export async function createRelay(options: RelayOptions) {
  const store = new Map<string, SignedEvent>();
  /** NIP-09: ids the author deleted. A later copy from the same author is refused. */
  const deleted = new Map<string, string>();
  const received: string[] = [], oversized: number[] = [];
  const frames: RecordedFrame[] = [];
  const connections: RelayConnection[] = [];
  let online = true, serial = 0, offlineMode: RelayOfflineMode = 'flap', listening = false, port = 0;
  type Socket = WebSocket & { meta: RelayConnection; subs: Map<string, RelayFilter[]>; negotiations: Map<string, NegentropyResponder>; challenge: string };
  const sockets = new Set<Socket>();

  const server: Server = createServer(options.tls, (_request, response) => response.writeHead(404).end());
  // `ws` throws on an unhandled 'error' event, and a test's abrupt client close must never take the fixture down.
  const wss = new WebSocketServer({ server, verifyClient: (_info, done) => { if (!online && offlineMode === 'reject') done(false, 503, 'relay offline'); else done(true); } });
  wss.on('error', () => {}); server.on('error', () => {}); server.on('tlsClientError', () => {});
  const listen = (wanted: number): Promise<void> => new Promise<void>((done, fail) => {
    const failed = (error: Error): void => fail(error);
    server.once('error', failed);
    server.listen(wanted, '127.0.0.1', () => { server.off('error', failed); listening = true; port = (server.address() as AddressInfo).port; done(); });
  });
  await listen(options.port ?? 0);
  // Without a path, the endpoint is spelled the way the app canonicalises a root relay (no trailing slash), so it round-trips through the Worker's endpoint check unchanged.
  const endpoint = `wss://127.0.0.1:${port}${options.path ?? ''}`;
  const sameEndpoint = (value: string): boolean => { try { return new URL(value).href === new URL(endpoint).href || (options.knownAs !== undefined && new URL(value).href === new URL(options.knownAs).href); } catch { return false; } };

  /** Replies held back by `negentropyDelayMs` or `reqDelayMs` and not yet sent. */
  let delayed = 0;
  const later = (fn: () => void, ms: number): void => { delayed++; setTimeout(() => { delayed--; fn(); }, ms); };
  const send = (socket: WebSocket, ...frame: unknown[]): void => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (options.recordFrames) frames.push({ connection: (socket as Socket).meta.id, direction: 'out', frame });
    socket.send(JSON.stringify(frame));
  };
  const needsEventAuth = (event: SignedEvent): boolean => !!options.auth
    && (options.auth.events ? options.auth.events(event) : !options.auth.kinds || options.auth.kinds.includes(event.kind));
  const isAuthenticated = (socket: Socket): boolean => socket.meta.authenticated.size > 0;
  const protectsGiftWraps = !!options.auth && options.auth.giftWrapRecipients !== false && (!options.auth.kinds || options.auth.kinds.includes(1059));
  /** Why a read (REQ or NEG-OPEN) is refused on this connection, or null. */
  function readRefusal(socket: Socket, filters: RelayFilter[]): string | null {
    const rule = options.auth?.req, authenticated = socket.meta.authenticated;
    if ((typeof rule === 'function' ? rule(filters, authenticated) : rule === true) && !isAuthenticated(socket)) return 'auth-required: authenticate first';
    if (!protectsGiftWraps) return null;
    for (const filter of filters) {
      if (!filter.kinds?.includes(1059)) continue;
      if (!isAuthenticated(socket)) return 'auth-required: authenticate to read gift wraps';
      if (!filter['#p']?.length || filter['#p'].some(pubkey => !authenticated.has(pubkey))) return 'restricted: gift wraps can only be requested for your own pubkey';
    }
    return null;
  }
  /** Newest first, ties by id, each filter limited on its own, union without duplicates (NIP-01). */
  function query(filters: RelayFilter[]): SignedEvent[] {
    const sorted = [...store.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    const chosen = new Map<string, SignedEvent>();
    for (const filter of filters) {
      let matched = sorted.filter(event => matchesFilter(event, filter));
      const cap = Math.min(filter.limit ?? Infinity, options.maxLimit ?? Infinity);
      if (cap !== Infinity) matched = matched.slice(0, cap);
      for (const event of matched) chosen.set(event.id, event);
    }
    return [...chosen.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
  }
  function deliver(event: SignedEvent): void {
    for (const socket of sockets) for (const [id, filters] of socket.subs) {
      // Live delivery ignores `limit`: it bounds the stored backlog only.
      if (filters.some(filter => matchesFilter(event, filter))) send(socket, 'EVENT', id, event);
    }
  }
  /** Store an event that already passed validation. Returns the OK reason. */
  function accept(event: SignedEvent): { ok: boolean; message: string } {
    if (store.has(event.id)) return { ok: true, message: 'duplicate: already have this event' };
    if (deleted.get(event.id) === event.pubkey) return { ok: false, message: 'blocked: event was deleted by its author' };
    // Ephemeral kinds are delivered but never kept.
    if (event.kind < 20000 || event.kind >= 30000) store.set(event.id, event);
    if (event.kind === 5) {
      for (const tag of event.tags) {
        if (tag[0] !== 'e' || !tag[1]) continue;
        const target = store.get(tag[1]);
        // Only the author may delete; an unknown target is remembered so a late copy is refused.
        if (target && (target.pubkey !== event.pubkey || target.kind === 5)) continue;
        deleted.set(tag[1], event.pubkey); store.delete(tag[1]);
      }
    }
    deliver(event);
    return { ok: true, message: '' };
  }

  function handleAuth(socket: Socket, event: unknown): void {
    const signed = event as SignedEvent;
    const reject = (message: string): void => send(socket, 'OK', validEvent(event) ? signed.id : '', false, message);
    if (!validEvent(event) || !verifyEvent({ ...signed })) return reject('invalid: bad AUTH event');
    const relay = signed.tags.find(tag => tag[0] === 'relay')?.[1], challenge = signed.tags.find(tag => tag[0] === 'challenge')?.[1];
    if (signed.kind !== 22242 || challenge !== socket.challenge || !relay || !sameEndpoint(relay)) return reject('invalid: AUTH challenge or relay does not match');
    if (Math.abs(signed.created_at - Math.floor(Date.now() / 1000)) > 600) return reject('invalid: AUTH is too old');
    socket.meta.authenticated.add(signed.pubkey);
    send(socket, 'OK', signed.id, true, '');
  }
  function handleEvent(socket: Socket, raw: unknown): void {
    if (!validEvent(raw)) { send(socket, 'OK', (raw as { id?: string } | null)?.id ?? '', false, 'invalid: malformed event'); return; }
    if (!verifyEvent({ ...raw })) { send(socket, 'OK', raw.id, false, 'invalid: bad id or signature'); return; }
    socket.meta.events.push(raw.id);
    if (needsEventAuth(raw) && !isAuthenticated(socket)) { send(socket, 'OK', raw.id, false, 'auth-required: authenticate first'); return; }
    const result = accept(raw), okDelay = options.okDelayMs?.(raw) ?? 0;
    if (okDelay > 0) later(() => send(socket, 'OK', raw.id, result.ok, result.message), okDelay);
    else send(socket, 'OK', raw.id, result.ok, result.message);
  }
  function handleReq(socket: Socket, frame: unknown[]): void {
    const id = frame[1], filters = frame.slice(2);
    if (typeof id !== 'string' || !id || id.length > 64 || !filters.length || !filters.every(validFilter)) { send(socket, 'CLOSED', typeof id === 'string' ? id : '', 'invalid: malformed REQ'); return; }
    socket.meta.reads.push({ kind: 'REQ', filters: filters as RelayFilter[] });
    const refusal = readRefusal(socket, filters as RelayFilter[]);
    if (refusal) { send(socket, 'CLOSED', id, refusal); return; }
    // A repeated subscription id replaces the earlier one (NIP-01).
    socket.subs.set(id, filters as RelayFilter[]); if (!socket.meta.subscriptions.includes(id)) socket.meta.subscriptions.push(id);
    const stored = (): void => {
      if (socket.subs.get(id) !== filters) return; // closed or replaced meanwhile
      for (const event of query(filters)) send(socket, 'EVENT', id, event);
      send(socket, 'EOSE', id);
    };
    if (options.reqDelayMs && (options.slowReq?.(filters as RelayFilter[]) ?? true)) later(stored, options.reqDelayMs);
    else stored();
  }
  function handleNegOpen(socket: Socket, frame: unknown[]): void {
    const id = frame[1];
    if (typeof id !== 'string' || !id || frame.length !== 4 || !validFilter(frame[2]) || typeof frame[3] !== 'string') { send(socket, 'NEG-ERR', typeof id === 'string' ? id : '', 'invalid: malformed NEG-OPEN'); return; }
    socket.meta.reads.push({ kind: 'NEG-OPEN', filters: [frame[2]] });
    if (options.negentropy === false) { send(socket, 'NEG-ERR', id, 'blocked: negentropy is not supported here'); return; }
    if (options.negentropy === 'silent') { send(socket, 'NOTICE', 'could not parse command'); return; }
    if (options.negentropy === 'disabled') { send(socket, 'NOTICE', 'ERROR: bad msg: negentropy disabled'); return; }
    const refusal = readRefusal(socket, [frame[2]]);
    if (refusal) { send(socket, 'NEG-ERR', id, refusal); return; }
    const { limit: _limit, ...filter } = frame[2];
    const inventory = [...store.values()].filter(event => matchesFilter(event, filter));
    if (inventory.length > MAX_NEG_ITEMS) { send(socket, 'NEG-ERR', id, 'blocked: too many results'); return; }
    socket.negotiations.set(id, createNegentropyResponder(inventory.map(event => ({ createdAt: event.created_at, id: event.id })), options.negentropyFrameBytes));
    negReply(socket, id, frame[3]);
  }
  function negReply(socket: Socket, id: string, hex: string): void {
    const responder = socket.negotiations.get(id);
    if (!responder) { send(socket, 'NEG-ERR', id, 'closed: unknown negentropy subscription'); return; }
    let reply: string;
    try { reply = toHex(responder.respond(fromHex(hex))); }
    catch { socket.negotiations.delete(id); send(socket, 'NEG-ERR', id, 'invalid: bad negentropy message'); return; }
    if (options.negentropyDelayMs) later(() => { if (socket.negotiations.get(id) === responder) send(socket, 'NEG-MSG', id, reply); }, options.negentropyDelayMs);
    else send(socket, 'NEG-MSG', id, reply);
  }

  wss.on('connection', (raw) => {
    const socket = raw as Socket;
    if (!online) { socket.terminate(); return; }
    socket.meta = { id: ++serial, authenticated: new Set(), subscriptions: [], open: true, events: [], reads: [] };
    socket.subs = new Map(); socket.negotiations = new Map(); socket.challenge = `relay-fixture-${socket.meta.id}`;
    sockets.add(socket); connections.push(socket.meta);
    socket.on('error', () => {});
    socket.on('close', () => { socket.meta.open = false; sockets.delete(socket); });
    if (options.auth) send(socket, 'AUTH', socket.challenge);
    socket.on('message', (data: Buffer) => {
      // An oversize message closes the connection without an OK (strfry's websocket payload limit).
      if (options.maxMessageBytes !== undefined && data.byteLength > options.maxMessageBytes) { oversized.push(data.byteLength); socket.terminate(); return; }
      const text = data.toString(); received.push(text);
      let frame: unknown;
      try { frame = JSON.parse(text); } catch { send(socket, 'NOTICE', 'invalid: not JSON'); return; }
      if (!Array.isArray(frame) || typeof frame[0] !== 'string') { send(socket, 'NOTICE', 'invalid: not a command'); return; }
      if (options.recordFrames) frames.push({ connection: socket.meta.id, direction: 'in', frame });
      switch (frame[0]) {
        case 'AUTH': handleAuth(socket, frame[1]); break;
        case 'EVENT': handleEvent(socket, frame[1]); break;
        case 'REQ': handleReq(socket, frame); break;
        case 'CLOSE': if (typeof frame[1] === 'string') socket.subs.delete(frame[1]); break;
        case 'NEG-OPEN': handleNegOpen(socket, frame); break;
        case 'NEG-MSG': if (typeof frame[1] === 'string' && typeof frame[2] === 'string') negReply(socket, frame[1], frame[2]); break;
        case 'NEG-CLOSE': if (typeof frame[1] === 'string') socket.negotiations.delete(frame[1]); break;
        default: send(socket, 'NOTICE', `unsupported: ${frame[0]}`);
      }
    });
  });

  return {
    /** The URL a client connects to. It stays the same across offline/online. */
    endpoint,
    /** Every raw frame received from clients, oldest first (an oversize one is only counted in `oversized`, by its size). */
    received, connections, oversized,
    /** With `recordFrames`: every well-formed frame, both directions, oldest first. */
    frames,
    /** Stored events, oldest first. Deleted and ephemeral events are not included. */
    events(): SignedEvent[] { return [...store.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)); },
    /** Put an event on the relay as if another client had published it: stored and delivered live to matching subscriptions, without signature checks or AUTH. */
    inject(event: SignedEvent): void { const result = accept(event); if (!result.ok) throw new Error(`inject refused: ${result.message}`); },
    /** Drop every connection and refuse new ones until `goOnline`, in the given mode (default `flap`, see `RelayOfflineMode`). Stored events are kept. */
    async goOffline(mode: RelayOfflineMode = 'flap'): Promise<void> {
      online = false; offlineMode = mode;
      for (const socket of sockets) socket.terminate();
      if (mode === 'closed' && listening) { listening = false; server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
    },
    async goOnline(): Promise<void> { online = true; if (!listening) await listen(port); },
    get isOnline(): boolean { return online; },
    /** How many replies `negentropyDelayMs` or `reqDelayMs` holds back right now (a comparison or page read is waiting on this relay). */
    get delayed(): number { return delayed; },
    get openConnections(): number { return sockets.size; },
    async close(): Promise<void> {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((done) => wss.close(() => done()));
      if (listening) { listening = false; server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
    },
  };
}
export type RelayFixture = Awaited<ReturnType<typeof createRelay>>;
