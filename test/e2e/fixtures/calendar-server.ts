import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import endpoints from '../../../src/lib/app/proof-endpoints.json' with { type: 'json' };
import type { TlsMaterial } from './tls';

// A stand-in for the OpenTimestamps calendars (src/lib/app/proof-endpoints.json names the real ones), for the end-to-end test that they are contacted only as the timestamp setting says. One server on this machine
// serves every calendar name the proxy routes to it, and tells them apart by the Host of each request. Nothing here reaches a real calendar.

const PENDING = [0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e];
const varbytes = (b: number[]): number[] => [b.length, ...b];

export interface CalendarRequest { method: string; path: string; host: string }

export interface CalendarFixture {
  /** The port on this machine, for a proxy route. */
  port: number;
  /** Every request asked of it, in order: the method, the path and the Host the browser named. */
  requests: CalendarRequest[];
  close(): Promise<void>;
}

/** The reply of a pool to a digest: a pending promise whose address is that pool's own first upgrade host (the app accepts a reply only from the pool's pinned upgrade host). */
function pendingReply(poolHost: string): Buffer | undefined {
  const pool = endpoints.calendars.find((c) => new URL(c.submit).host === poolHost);
  if (!pool) return undefined;
  const uri = [...new TextEncoder().encode(pool.upgrade[0]!)];
  return Buffer.from([0xf0, ...varbytes([0xca, 0x1e]), 0x08, 0x00, ...PENDING, ...varbytes(varbytes(uri))]);
}

/** An https server answering `POST /digest` of a pool with a pending promise from that pool's upgrade host, with the CORS header the real calendars send; everything else is a 404. */
export async function createCalendarServer(options: { tls: TlsMaterial }): Promise<CalendarFixture> {
  const requests: CalendarRequest[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer(options.tls, (request, response) => {
    const host = (request.headers.host ?? '').toLowerCase();
    const method = request.method ?? 'GET';
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    requests.push({ method, path, host });
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const reply = method === 'POST' && path === '/digest' && body.length === 32 ? pendingReply(host) : undefined;
      if (reply) return void response.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'application/octet-stream' }).end(reply);
      response.writeHead(404, { 'access-control-allow-origin': '*', 'content-type': 'text/plain' }).end('Not found');
    });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}
