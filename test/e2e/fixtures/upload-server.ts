import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:https';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { verifyEvent } from 'nostr-tools/pure';
import { wireJson } from '../../../src/lib/core/events/wire';

export type UploadResponseMode = 'created' | 'existing' | 'wrong-hash' | 'redirect' | 'held' | 'gzip-oversize';
interface ExpectedUpload { hash: string; bytes: Uint8Array; devicePubkey: string }
async function listen(server: Server): Promise<number> {
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return (server.address() as AddressInfo).port;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
}

/** Loopback-only HTTP evidence. Bearer wire is validated in memory and never included in diagnostics. */
export async function createUploadServer(tls: { key: Buffer; cert: Buffer }, pageOrigin: string) {
  let expected: ExpectedUpload | null = null, mode: UploadResponseMode = 'created', canaryRequests = 0, completedBodies = 0;
  const errors: string[] = [], methods: string[] = [], held = new Set<ServerResponse>();
  const canary = createServer(tls, (_request, response) => { canaryRequests++; response.writeHead(200, { 'access-control-allow-origin': pageOrigin }).end('unused'); });
  const canaryOrigin = `https://localhost:${await listen(canary)}`;
  const evidence = { preflights: 0, puts: 0, bodyExact: false, hashExact: false, deviceCredential: false, cookieOmitted: false, referrerOmitted: false };
  function descriptor(response: ServerResponse): void {
    held.delete(response); if (response.destroyed || !expected) return;
    const value = { url: `${canaryOrigin}/cdn/${expected.hash}.BIN?ticket=fixture-never-fetch`, sha256: mode === 'wrong-hash' ? '00'.repeat(32) : expected.hash,
      size: expected.bytes.byteLength, type: 'APPLICATION/OCTET-STREAM', uploaded: Math.floor(Date.now() / 1000), extra: { ignored: true },
      ...(mode === 'gzip-oversize' ? { padding: 'x'.repeat(65_536) } : {}) };
    const json = Buffer.from(JSON.stringify(value));
    const body = mode === 'gzip-oversize' ? gzipSync(json) : json;
    response.writeHead(mode === 'existing' ? 200 : 201, { 'access-control-allow-origin': pageOrigin,
      'content-type': 'Application/JSON; charset="utf-8"', 'content-length': body.byteLength,
      ...(mode === 'gzip-oversize' ? { 'content-encoding': 'gzip' } : {}) }).end(body);
  }
  const server = createServer(tls, (request, response) => {
    methods.push(`${request.method ?? ''} ${request.url ?? ''}`);
    const cors = { 'access-control-allow-origin': pageOrigin, 'access-control-allow-methods': 'PUT',
      'access-control-allow-headers': 'authorization, content-type, x-sha-256' };
    if (request.url !== '/upload') { errors.push('Unexpected upload path'); response.writeHead(404, cors).end(); return; }
    if (request.headers.origin !== pageOrigin) errors.push('Wrong upload origin');
    if (request.method === 'OPTIONS') {
      evidence.preflights++;
      if (request.headers['access-control-request-method'] !== 'PUT') errors.push('Wrong preflight method');
      const headers = String(request.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map((value) => value.trim()).sort();
      if (JSON.stringify(headers) !== JSON.stringify(['authorization', 'content-type', 'x-sha-256'])) errors.push('Wrong preflight headers');
      response.writeHead(204, cors).end(); return;
    }
    if (request.method !== 'PUT') { errors.push('Unexpected upload method'); response.writeHead(405, cors).end(); return; }
    evidence.puts++;
    const chunks: Buffer[] = []; let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > 1_048_576) { errors.push('Fixture body exceeded bound'); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('error', () => { if (!response.destroyed) response.destroy(); });
    request.on('end', () => {
      completedBodies++;
      try {
        if (!expected) throw new Error('fixture-not-ready');
        const bytes = Buffer.concat(chunks), hash = createHash('sha256').update(bytes).digest('hex');
        evidence.bodyExact = bytes.equals(Buffer.from(expected.bytes));
        evidence.hashExact = hash === expected.hash && request.headers['x-sha-256'] === expected.hash;
        evidence.cookieOmitted = request.headers.cookie === undefined;
        evidence.referrerOmitted = request.headers.referer === undefined;
        if (request.headers['content-type'] !== 'application/octet-stream') errors.push('Wrong ciphertext MIME');
        const authorization = request.headers.authorization ?? '';
        if (!authorization.startsWith('Nostr ') || !/^[A-Za-z0-9_-]+$/.test(authorization.slice(6))) throw new Error('bad-header');
        const wire = Buffer.from(authorization.slice(6), 'base64url').toString('utf8');
        const event = JSON.parse(wire) as Parameters<typeof verifyEvent>[0];
        const expiry = Number(event.tags[3]?.[1]);
        evidence.deviceCredential = verifyEvent(event) && event.pubkey === expected.devicePubkey && event.kind === 24242
          && event.content === 'Upload encrypted blob' && wireJson(event) === wire && Number.isSafeInteger(expiry)
          && event.created_at < Math.floor(Date.now() / 1000) && expiry > Date.now() / 1000 && expiry - event.created_at === 901
          && JSON.stringify(event.tags) === JSON.stringify([['t', 'upload'], ['x', expected.hash], ['server', 'localhost'], ['expiration', String(expiry)]]);
        if (!evidence.bodyExact || !evidence.hashExact || !evidence.deviceCredential || !evidence.cookieOmitted || !evidence.referrerOmitted) errors.push('Invalid upload evidence');
        if (mode === 'redirect') { response.writeHead(302, { ...cors, location: `${canaryOrigin}/redirect-target` }).end(); return; }
        if (mode === 'held') { held.add(response); return; }
        descriptor(response);
      } catch { errors.push('Invalid upload credential'); response.writeHead(400, cors).end(); }
    });
  });
  const origin = `https://localhost:${await listen(server)}`;
  return {
    origin, errors, methods, evidence, canaryOrigin,
    configure(value: ExpectedUpload) { expected = value; },
    setMode(value: UploadResponseMode) { mode = value; },
    get completedBodies() { return completedBodies; },
    get canaryRequests() { return canaryRequests; },
    release() { for (const response of [...held]) descriptor(response); },
    async close() { held.clear(); await Promise.all([close(server), close(canary)]); },
  };
}
