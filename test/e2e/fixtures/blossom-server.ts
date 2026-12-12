import { createHash } from 'node:crypto';
import { createServer } from 'node:https';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { verifyEvent } from 'nostr-tools/pure';
import type { TlsMaterial } from './tls';

/** A small in-memory Blossom server (BUD-01 retrieval and authorisation, BUD-02 upload, descriptor and delete) for end-to-end tests. Unlike `upload-server.ts`, which
 * scripts one expected upload and checks its evidence, this one is a store: any validly authorised PUT is kept by hash and can be fetched, probed and deleted by its owner. */
export interface BlossomOptions {
  tls: TlsMaterial;
  /** Origins allowed by CORS. Default `*`. */
  allowOrigin?: string;
  /** Require a kind 24242 `t=get` credential for GET and HEAD too. Default false (BUD-01: optional). */
  authForGet?: boolean;
  /** Maximum body size in bytes. Default 4 MiB. */
  maxBytes?: number;
  /** The server's clock in milliseconds, for judging authorization times. Default `Date.now`; a test whose page clock is moved forward gives it the same offset. */
  now?: () => number;
}
interface Blob { bytes: Buffer; type: string; uploaded: number; owner: string }

function credential(header: string | undefined, verb: string, hash: string | null, nowMs: number): { ok: true; pubkey: string } | { ok: false; reason: string } {
  if (!header?.startsWith('Nostr ')) return { ok: false, reason: 'Missing Nostr authorization' };
  try {
    const event = JSON.parse(Buffer.from(header.slice(6), 'base64').toString('utf8')) as Parameters<typeof verifyEvent>[0];
    if (!verifyEvent(event) || event.kind !== 24242) return { ok: false, reason: 'Invalid authorization event' };
    const now = Math.floor(nowMs / 1000);
    const expiration = Number(event.tags.find(tag => tag[0] === 'expiration')?.[1]);
    if (event.created_at > now || !Number.isSafeInteger(expiration) || expiration <= now) return { ok: false, reason: 'Authorization expired or from the future' };
    if (event.tags.find(tag => tag[0] === 't')?.[1] !== verb) return { ok: false, reason: `Authorization is not for ${verb}` };
    if (hash && !event.tags.some(tag => tag[0] === 'x' && tag[1] === hash)) return { ok: false, reason: 'Authorization does not name this blob' };
    return { ok: true, pubkey: event.pubkey };
  } catch { return { ok: false, reason: 'Unreadable authorization' }; }
}

export async function createBlossomServer(options: BlossomOptions) {
  const blobs = new Map<string, Blob>();
  const requests: string[] = [];
  let online = true;
  const sockets = new Set<import('node:stream').Duplex>();
  const max = options.maxBytes ?? 4_194_304;
  const clock = options.now ?? Date.now;
  const cors = { 'access-control-allow-origin': options.allowOrigin ?? '*', 'access-control-allow-methods': 'GET, HEAD, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-sha-256', 'access-control-expose-headers': 'content-length, content-type' };
  const reply = (response: ServerResponse, status: number, headers: Record<string, string | number> = {}, body?: string | Buffer): void => {
    response.writeHead(status, { ...cors, ...headers }).end(body);
  };
  const fail = (response: ServerResponse, status: number, reason: string): void => reply(response, status, { 'x-reason': reason });

  const server = createServer(options.tls, (request, response) => {
    requests.push(`${request.method ?? ''} ${request.url ?? ''}`);
    if (!online) { request.socket.destroy(); return; }
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    const method = request.method ?? '';
    if (method === 'OPTIONS') { reply(response, 204); return; }
    if (method === 'PUT' && path === '/upload') {
      const chunks: Buffer[] = []; let size = 0, refused = false;
      request.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > max) { refused = true; request.destroy(); return; }
        chunks.push(chunk);
      });
      request.on('error', () => { if (!response.destroyed) response.destroy(); });
      request.on('end', () => {
        if (refused) return;
        const bytes = Buffer.concat(chunks), hash = createHash('sha256').update(bytes).digest('hex');
        const declared = request.headers['x-sha-256'];
        if (declared !== undefined && declared !== hash) { fail(response, 400, 'X-SHA-256 does not match the body'); return; }
        const auth = credential(request.headers.authorization, 'upload', hash, clock());
        if (!auth.ok) { fail(response, 401, auth.reason); return; }
        const existing = blobs.get(hash);
        if (!existing) blobs.set(hash, { bytes, type: request.headers['content-type'] ?? 'application/octet-stream', uploaded: Math.floor(Date.now() / 1000), owner: auth.pubkey });
        const blob = blobs.get(hash)!;
        const body = JSON.stringify({ url: `${origin}/${hash}`, sha256: hash, size: blob.bytes.byteLength, type: blob.type, uploaded: blob.uploaded });
        reply(response, existing ? 200 : 201, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, body);
      });
      return;
    }
    // BUD-01: /<sha256> with an optional extension.
    const match = /^\/([0-9a-f]{64})(?:\.[A-Za-z0-9]+)?$/.exec(path);
    if (!match || !['GET', 'HEAD', 'DELETE'].includes(method)) { fail(response, match ? 405 : 404, 'Not a blob route'); return; }
    const hash = match[1]!, blob = blobs.get(hash);
    if (method === 'DELETE') {
      const auth = credential(request.headers.authorization, 'delete', hash, clock());
      if (!auth.ok) { fail(response, 401, auth.reason); return; }
      if (!blob) { fail(response, 404, 'No such blob'); return; }
      if (blob.owner !== auth.pubkey) { fail(response, 403, 'Only the uploader may delete a blob'); return; }
      blobs.delete(hash); reply(response, 200); return;
    }
    if (options.authForGet) {
      const auth = credential(request.headers.authorization, 'get', hash, clock());
      if (!auth.ok) { fail(response, 401, auth.reason); return; }
    }
    if (!blob) { fail(response, 404, 'No such blob'); return; }
    const headers = { 'content-type': blob.type, 'content-length': blob.bytes.byteLength };
    if (method === 'HEAD') reply(response, 200, headers); else reply(response, 200, headers, blob.bytes);
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  // `localhost`, not 127.0.0.1: the app's media endpoint codec refuses numeric IPv4 hosts (browserEndpointCodec.mediaAuthHost). The certificate covers it.
  const origin = `https://localhost:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    /** The upload URL a client PUTs to. */
    uploadUrl: `${origin}/upload`,
    /** `METHOD /path` for every request received, oldest first. */
    requests,
    /** Stored blobs by hash, with their owner. */
    blobs(): { sha256: string; size: number; type: string; owner: string }[] { return [...blobs].map(([sha256, blob]) => ({ sha256, size: blob.bytes.byteLength, type: blob.type, owner: blob.owner })); },
    bytes(hash: string): Uint8Array | undefined { const blob = blobs.get(hash); return blob && new Uint8Array(blob.bytes); },
    /** Store a blob as if it had been uploaded by `owner`. */
    inject(bytes: Uint8Array, owner: string, type = 'application/octet-stream'): string {
      const hash = createHash('sha256').update(bytes).digest('hex');
      blobs.set(hash, { bytes: Buffer.from(bytes), type, uploaded: Math.floor(Date.now() / 1000), owner });
      return hash;
    },
    /** Reset every connection without answering, until `goOnline`. Stored blobs are kept. */
    goOffline(): void { online = false; for (const socket of sockets) socket.destroy(); },
    goOnline(): void { online = true; },
    async close(): Promise<void> { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); },
  };
}
export type BlossomFixture = Awaited<ReturnType<typeof createBlossomServer>>;
